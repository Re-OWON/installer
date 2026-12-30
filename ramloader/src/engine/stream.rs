//! The CHECK and WRITE streams. One `piece` entry serves both: a new stream opens at offset 0 (the
//! area is classified and the gate of a WRITE is checked), then each piece fills the RAM window and
//! acts on the flash a window at a time. CHECK reads and compares only; WRITE erases and programs
//! in the order of `ramloader/README.md`, "Write engine": the old validity mark first, equal units
//! skipped, each window confirmed against the CHECK pass by the low 16 bits of its running CRC, the
//! whole range read back, the new mark written last. An FPGA block is erased before its later
//! windows arrive: README, "RAM and the confirm-before-erase promise".

use super::{
    CHUNK, Checked, Device, Engine, Refuse, Shape, Stream, TRIES, WINDOW, Windows,
    commit::{BootImage, bootloader_starts},
    read_len, refuse,
    sign::{self, SIGN_PAGE},
    write_refusal,
};
use crate::app_start::{self, ORIGINAL_APP_BASE};
use crate::areas;
use crate::crc::Crc;
use crate::formats;
use crate::fpga_image::{self as image, HEADER_BYTES, HELD_AT, HELD_END, HELD_LEN};
use crate::layout::{self, Grant, Space};
use crate::protocol::{Area, Chunk, ORIGINAL, Progress, Reason, Reply, Stage, UNFREEZE};
use crate::swap;
use core::ops::Range;

/// The stack pointer and the reset vector at the start of an app.
const VECTOR_BYTES: usize = 8;
/// The original bootloader with all that the original layout holds below its app: the stream of
/// it is the unit's backup from the flash base on.
const ORIGINAL_BOOT_BYTES: u32 = ORIGINAL_APP_BASE - layout::FLASH_BASE;
/// A page of the internal flash in the window buffer; page 0 of the original bootloader waits in
/// the second one.
const PAGE: usize = layout::PAGE as usize;

/// Retry an erase up to `TRIES` times; the watchdog is kicked before each try.
pub(super) fn erase_tries<D: Device>(
    device: &mut D,
    space: Space,
    addr: u32,
) -> Result<(), Refuse> {
    for _ in 0..TRIES {
        device.kick();
        if device.erase(space, addr).is_ok() {
            return Ok(());
        }
    }
    Err(refuse(Reason::FlashFault, addr))
}

/// Retry one program (a word of the internal flash, up to a page otherwise) up to `TRIES` times.
pub(super) fn program_tries<D: Device>(
    device: &mut D,
    space: Space,
    addr: u32,
    data: &[u8],
) -> Result<(), Refuse> {
    for _ in 0..TRIES {
        device.kick();
        if device.program(space, addr, data).is_ok() {
            return Ok(());
        }
    }
    Err(refuse(Reason::FlashFault, addr))
}

/// The program page of a SPI space (the drive page, the FPGA page).
fn page_unit(space: Space) -> u32 {
    match space {
        Space::Spi0 => layout::PROGRAM_PAGE,
        _ => image::PAGE,
    }
}

fn progress(writing: bool, next: u32, stage: Stage) -> Reply<'static> {
    let p = Progress { next_offset: next, stage };
    if writing { Reply::Write(p) } else { Reply::Check(p) }
}

impl Stream {
    /// The flash address of the current window.
    pub(super) fn window_addr(&self) -> u32 {
        self.spec.start + self.start + self.window_from
    }

    /// The current window's place in the tables of `Windows`.
    fn window_index(&self) -> usize {
        ((self.start + self.window_from) / self.shape.step()) as usize
    }

    /// The piece continues this stream: the same kind, the same stream, the next offset. The codec
    /// passes no piece that ends behind the stated length (`Request` of `protocol`).
    fn takes(&self, chunk: &Chunk<'_>, writing: bool) -> Result<(), Refuse> {
        if self.writing != writing {
            return Err(refuse(Reason::WrongPhase, 0));
        }
        let same = self.area == chunk.area
            && self.original == (chunk.flags & ORIGINAL != 0)
            && (self.start, self.length, self.crc)
                == (chunk.start, chunk.total_length, chunk.total_crc);
        if !same || chunk.offset != self.consumed {
            return Err(refuse(Reason::BadOffset, self.consumed));
        }
        Ok(())
    }

    /// Where the code of the original bootloader ends in the current window, if it does: a word
    /// into a page.
    fn original_code_end(&self) -> Option<usize> {
        let end = formats::ORIGINAL_CODE_BYTES.checked_sub(self.window_from)?;
        (self.shape == Shape::OriginalBoot && end < layout::PAGE).then_some(end as usize)
    }
}

impl<'a, D: Device> Engine<'a, D> {
    /// One piece of a CHECK (`writing` false) or WRITE (`writing` true) stream.
    ///
    /// The open stream is taken out of the engine here and put back only when it goes on: a piece
    /// that does not continue it is refused with the stream as it was (the host resyncs at the
    /// offset of the `BadOffset` reply), and every error after a byte was taken (a flash fault, a
    /// window that differs from the CHECK pass) ends the stream. A continuing piece then gets
    /// `WrongPhase` and a fresh CHECK or WRITE starts clean.
    pub(super) fn piece(
        &mut self,
        chunk: Chunk<'_>,
        writing: bool,
    ) -> Result<Reply<'static>, Refuse> {
        // an accepted COMMIT writes before anything else does
        if let BootImage::Committed { .. } = self.boot {
            return Err(refuse(Reason::WrongPhase, 0));
        }
        if chunk.offset == 0 {
            self.stream = Some(self.open(&chunk, writing)?);
        }
        let Some(mut stream) = self.stream.take() else {
            return Err(refuse(Reason::WrongPhase, 0));
        };
        if let Err(refusal) = stream.takes(&chunk, writing) {
            self.stream = Some(stream);
            return Err(refusal);
        }
        self.feed(&mut stream, chunk.data)?;
        if stream.consumed == stream.length {
            return self.finish(&stream);
        }
        let reply = progress(writing, stream.consumed, Stage::More);
        self.stream = Some(stream);
        Ok(reply)
    }

    /// Open a new stream at offset 0: classify the area, check bounds and, for a WRITE, the whole
    /// gate (a passed CHECK of the same stream, the battery, the proof, the ids, a quiet bus and
    /// the area's write permission).
    fn open(&mut self, chunk: &Chunk<'_>, writing: bool) -> Result<Stream, Refuse> {
        let flash = match areas::flash_area(chunk.area) {
            Some(flash) => flash,
            // the whole internal flash is read only
            None => return Err(refuse(Reason::ReadOnly, 0)),
        };
        // a part of the original firmware is its bootloader, its app or the image of FPGA slot A
        let original = chunk.flags & ORIGINAL != 0;
        let shape = match (flash, original) {
            (layout::Area::App, false) => Shape::App,
            (layout::Area::App, true) => Shape::OriginalApp,
            (layout::Area::Drive, false) => Shape::Drive,
            (layout::Area::FpgaA, _) | (layout::Area::FpgaB, false) => Shape::Fpga,
            (layout::Area::Boot, true) => Shape::OriginalBoot,
            // our bootloader has its own two commands; every other area is read only
            (layout::Area::Boot, false) => return Err(refuse(Reason::NotReady, 0)),
            _ => return Err(refuse(Reason::ReadOnly, 0)),
        };
        let spec = areas::geometry(chunk.area);
        let start = chunk.start;
        let length = chunk.total_length;
        bounds(shape, spec.size, start, length)?;
        let grant = Grant { ours: self.ours(), unfreeze: chunk.flags & UNFREEZE != 0 };
        let (shape, equal_image) = if writing {
            let gate = self.write_gate(chunk, flash, shape, grant)?;
            // A WRITE consumes its CHECK: a second WRITE needs its own CHECK, so the README's
            // "the host checks, then writes" holds without exception (no CHECK outlives a WRITE).
            self.checked = None;
            gate
        } else {
            // CHECK writes nothing, but it precedes a WRITE: forget any earlier passed CHECK (a
            // WRITE must follow its own CHECK).
            self.forget_check();
            (shape, false)
        };
        self.boot.end_stream();
        Ok(Stream {
            writing,
            shape,
            area: chunk.area,
            spec,
            start,
            length,
            crc: chunk.total_crc,
            running: Crc::start(self.device.boot_parts().0),
            consumed: 0,
            filled: 0,
            window_from: 0,
            block_erased: false,
            equal_image,
            original,
            // an equal image passes the gate without this permission
            jump_record: writing
                && flash == layout::Area::FpgaB
                && layout::erase_ok(flash, 0, spec.size, grant),
            kept: [0; HELD_LEN],
        })
    }

    /// A WRITE is a no-op when every unit already equals the flash and the validity mark is valid
    /// for this very length and CRC: then nothing is erased or programmed and the mark stays in
    /// place. For an APP image the record must name this length and CRC under its magic (the
    /// record as `formats` reads it); for an FPGA image the held bytes are among the compared ones,
    /// so a fully-equal image is enough, as are the vectors of an app of the original layout, which
    /// has no record of ours beside it, and page 0 of the original bootloader. A drive has no mark
    /// and skips its equal sectors one by one, so it never needs this.
    fn equal_image(&mut self, shape: Shape, start: u32, length: u32, crc: u32) -> bool {
        all_equal(&self.scratch.windows, start, length, shape.step())
            && match shape {
                Shape::App => self.record_names(length, crc),
                Shape::OriginalApp => self.record()[0] != formats::APP_MAGIC,
                Shape::Fpga | Shape::OriginalBoot | Shape::OwnCopy => true,
                Shape::Drive => false,
            }
    }

    /// The app record in the flash is the mark of an image of this length and CRC.
    fn record_names(&mut self, length: u32, crc: u32) -> bool {
        self.record() == [formats::APP_MAGIC, length, crc]
    }

    fn record(&mut self) -> [u32; 3] {
        formats::record(self.device.boot_parts().0)
    }

    /// The gate of a WRITE; `Ok` names the shape, which is another one over the loader's own copy, and
    /// tells whether the image is in the flash already (`equal_image`).
    fn write_gate(
        &mut self,
        chunk: &Chunk<'_>,
        flash: layout::Area,
        shape: Shape,
        grant: Grant,
    ) -> Result<(Shape, bool), Refuse> {
        let spec = areas::geometry(chunk.area);
        let (start, length) = (chunk.start, chunk.total_length);
        // a CHECK of the same stream must have passed in this session
        match self.checked {
            Some(c)
                if c.area == chunk.area
                    && c.start == start
                    && c.length == length
                    && c.crc == chunk.total_crc
                    && c.original == (chunk.flags & ORIGINAL != 0) => {}
            _ => return Err(refuse(Reason::NotChecked, 0)),
        }
        let equal = self.equal_image(shape, start, length, chunk.total_crc);
        if !self.ends_own_copy(shape, length, chunk.total_crc) {
            self.battery_ok()?;
            if !self.proof_ok {
                return Err(refuse(Reason::NotReady, 0));
            }
        }
        // the CRC unit is free: no stream is open behind a passed CHECK
        if shape == Shape::OriginalApp && self.own_copy().is_some() {
            return self.own_copy_gate(length, chunk.total_crc).map(|()| (Shape::OwnCopy, equal));
        }
        // while page 0 starts the app itself, a cut in its write would leave nothing that starts;
        // an app that is not valid has nothing to lose, and an app of the original layout is
        // written behind a bootloader only; the original bootloader brings a page 0 of its own for
        // the time of its write. The CRC unit is free: this WRITE opens a stream, and the one it
        // replaces is not continued
        let (chip, _) = self.device.boot_parts();
        let loses_the_start = match shape {
            Shape::App => !bootloader_starts(chip) && formats::valid_app(chip).is_some(),
            // one that is there already is not written and loses nothing
            Shape::OriginalApp => !equal && !bootloader_starts(chip),
            Shape::OriginalBoot | Shape::OwnCopy | Shape::Drive | Shape::Fpga => false,
        };
        if loses_the_start {
            return Err(refuse(Reason::NotReady, 0));
        }
        self.chips_ok(&[spec.space])?;
        if shape == Shape::OriginalBoot {
            return self.original_boot_gate(equal).map(|()| (shape, equal));
        }
        // An image that is in the flash already is not written, so it needs no permission: a way
        // back that a power cut stopped is repeated from its first stream, whatever layout the cut
        // left. Else the area is writable the way asked (rule, range, unfreeze); start is 0 for
        // APP and FPGA, so their permission is the whole area / slot, as the engine writes it
        let ok = equal
            || match shape {
                Shape::App
                | Shape::OriginalApp
                | Shape::OriginalBoot
                | Shape::OwnCopy
                | Shape::Fpga => layout::erase_ok(flash, 0, spec.size, grant),
                // a partly covered last sector is erased whole and keeps its old bytes
                Shape::Drive => {
                    let sectors = length.next_multiple_of(layout::DRIVE_SECTOR);
                    layout::erase_ok(flash, start, sectors, grant)
                }
            };
        if ok { Ok((shape, equal)) } else { Err(refuse(write_refusal(spec.rule, grant), 0)) }
    }

    /// The original bootloader goes over ours and over the start of our app area, so no rule of
    /// the area table covers it: it replaces our bootloader or goes on where its own write
    /// stopped (`boot_begun`, `last_erase_cut`, or a page 0 that starts nothing), and leaves any
    /// other bootloader alone, also behind an original app that was there already. While it is
    /// written page 0 hands a reset to the original app: that app must be whole (`original_app`),
    /// no other area half written (as for COMMIT) and the loader's own image as it started.
    fn original_boot_gate(&mut self, equal: bool) -> Result<(), Refuse> {
        let replaces = equal || self.ours() || self.boot_begun() || self.last_erase_cut();
        if !replaces && swap::bootloader_starts(self.device.boot_parts().0) {
            return Err(refuse(Reason::ReadOnly, 0));
        }
        let mut others = self.unfinished;
        others.remove(Area::Boot);
        if !self.original_app || !others.is_empty() {
            return Err(refuse(Reason::NotReady, 0));
        }
        self.image_intact()
    }

    /// The power went while the start code was erased for the final page 0: all pages behind page 0
    /// hold the bytes of the stream, and page 0 holds nothing but what is left of the start code.
    fn last_erase_cut(&mut self) -> bool {
        let behind = ORIGINAL_BOOT_BYTES - layout::PAGE;
        let (chip, _) = self.device.boot_parts();
        all_equal(&self.scratch.windows, layout::PAGE, behind, layout::PAGE)
            && app_start::page_0(chip)
                .is_some_and(|start| swap::page_left_of(chip, layout::FLASH_BASE, &start))
    }

    /// Put the sign into its page before page 0 is erased (`sign`). Only while page 0
    /// is ours or starts nothing: else the gate passed by the sign or by the pages behind page 0,
    /// and a cut in this write would take that away.
    fn write_sign(&mut self, start: &[u32; app_start::WORDS]) -> Result<(), Refuse> {
        let ours = self.ours();
        let (chip, _) = self.device.boot_parts();
        if !ours && swap::bootloader_starts(chip) {
            return Ok(());
        }
        sign::put(&mut self.device, start)
    }

    /// Fill the RAM window with the bytes of a piece `takes` accepted and act on each full window
    /// and on the last one of the stream.
    fn feed(&mut self, s: &mut Stream, mut data: &[u8]) -> Result<(), Refuse> {
        let step = s.shape.step() as usize;
        while !data.is_empty() {
            let take = (step - s.filled).min(data.len());
            self.scratch.buf[s.filled..s.filled + take].copy_from_slice(&data[..take]);
            data = &data[take..];
            s.filled += take;
            s.consumed += take as u32;
            if s.filled == step || s.consumed == s.length {
                self.window(s)?;
            }
        }
        Ok(())
    }

    /// One window: CHECK records its equality and running mark; WRITE confirms the mark, then
    /// erases and programs as the shape and the equality bits require.
    fn window(&mut self, s: &mut Stream) -> Result<(), Refuse> {
        let step = s.shape.step();
        let (addr, idx, filled) = (s.window_addr(), s.window_index(), s.filled);
        // the running CRC with this window, the bytes after its last whole word included
        let (unit, _) = self.device.boot_parts();
        // only an original bootloader `formats` knows is taken, by the CRC of its code
        let code_end = s.original_code_end().unwrap_or(0);
        s.running.feed(unit, &self.scratch.buf[..code_end]);
        let code = s.running.so_far(unit);
        if code_end != 0 && !formats::ORIGINAL_CODE_CRCS.contains(&code) {
            return Err(refuse(Reason::CrcMismatch, code));
        }
        s.running.feed(unit, &self.scratch.buf[code_end..filled]);
        let mark = s.running.so_far(unit) as u16;
        // `bounds` passes no stream whose first window ends before these bytes
        if s.window_from == 0 {
            let kept = match s.shape {
                Shape::App | Shape::OriginalApp => 0..VECTOR_BYTES,
                Shape::Fpga if s.writing => HELD_AT..HELD_END,
                Shape::Fpga => 0..HEADER_BYTES,
                Shape::OriginalBoot | Shape::OwnCopy | Shape::Drive => 0..0,
            };
            s.kept[..kept.len()].copy_from_slice(&self.scratch.buf[kept]);
        }
        // the bytes of a drive sector behind the end of the stream belong to the user: they are
        // read into the window, so the sector is compared and programmed whole
        let keeps_tail = s.shape == Shape::Drive && filled < step as usize;
        let valid = if keeps_tail { step as usize } else { filled };
        if keeps_tail {
            self.device.read(
                s.spec.space,
                addr + filled as u32,
                &mut self.scratch.buf[filled..valid],
            )?;
        }
        if s.writing {
            // a window that differs from the CHECK pass is caught here, before its flash is touched
            if !self.scratch.windows.confirm(idx, mark) {
                return Err(refuse(Reason::CrcMismatch, s.window_from));
            }
            if s.window_from == 0 {
                self.pre_erase_mark(s)?;
            }
            self.write_unit(s, valid)?;
            // the final read-back covers the stream only, so the kept bytes are confirmed here
            if keeps_tail && !self.unit_equals_flash(s.spec.space, addr, valid, step)? {
                return Err(refuse(Reason::FlashFault, addr));
            }
        } else {
            let equal = self.unit_equals_flash(s.spec.space, addr, valid, step)?;
            self.scratch.windows.record(idx, mark, equal);
        }
        s.window_from += step;
        s.filled = 0;
        Ok(())
    }

    /// Erase the old validity mark before any other erase: the APP record page, FPGA block 0
    /// (block 0 is erased even when equal, as its held bytes are the mark, written last), or
    /// page 0 of the bootloader, which gets the start code of the original app in its place. The
    /// area is marked unfinished before the erase: an erase that fails must not leave a
    /// half-erased unit counting as finished (a later BOOT commit relies on the set).
    fn pre_erase_mark(&mut self, s: &mut Stream) -> Result<(), Refuse> {
        if s.equal_image {
            return Ok(());
        }
        match s.shape {
            Shape::App | Shape::OriginalApp => {
                self.unfinished.insert(s.area);
                self.original_app = false;
                erase_tries(&mut self.device, Space::Internal, layout::RECORD_PAGE)?;
            }
            Shape::OriginalBoot => {
                // the new page 0 waits in the half of the buffer a stream of pages leaves free
                self.scratch.buf.copy_within(..PAGE, PAGE);
                let (chip, _) = self.device.boot_parts();
                let start = app_start::page_0(chip).ok_or(refuse(Reason::NotReady, 0))?;
                self.unfinished.insert(s.area);
                self.write_sign(&start)?;
                // our marker goes with page 0
                self.ours = Some(false);
                swap::start_page(self.device.boot_parts().0, &start)?;
            }
            Shape::Fpga => {
                self.unfinished.insert(s.area);
                erase_tries(&mut self.device, Space::Spi1, s.spec.start)?;
                s.block_erased = true;
            }
            Shape::OwnCopy => self.begin_over_own_copy(),
            Shape::Drive => {}
        }
        Ok(())
    }

    /// Write the window `buf[..valid]` unless it equals the flash.
    fn write_unit(&mut self, s: &mut Stream, valid: usize) -> Result<(), Refuse> {
        let addr = s.window_addr();
        let equal = self.scratch.windows.equal(s.window_index());
        match s.shape {
            Shape::App | Shape::OriginalApp => {
                // the record page was erased with the old mark, unless the whole image is equal
                let is_record_page = addr == layout::RECORD_PAGE;
                // the first page of an app of the original layout waits for its vectors: the mark
                let vectors_last = s.shape == Shape::OriginalApp && s.window_from == 0;
                if s.equal_image || (equal && !is_record_page && !vectors_last) {
                    return Ok(());
                }
                if !is_record_page {
                    erase_tries(&mut self.device, Space::Internal, addr)?;
                }
                let skip = if vectors_last { VECTOR_BYTES } else { 0 };
                self.program_internal(addr, skip..valid)
            }
            Shape::OriginalBoot => {
                // page 0 is the mark, written last; the sign may stand where the CHECK found the
                // bytes of the stream
                let equal = equal && addr != SIGN_PAGE;
                if s.equal_image || equal || s.window_from == 0 {
                    return Ok(());
                }
                // each page by the guard of its area: the bootloader's as `swap` writes them, the
                // pages of our app area as an app is written
                if addr < layout::APP_BASE {
                    return self.boot_page(addr, 0);
                }
                erase_tries(&mut self.device, Space::Internal, addr)?;
                self.program_internal(addr, 0..valid)
            }
            Shape::Drive => {
                if equal {
                    return Ok(());
                }
                self.unfinished.insert(s.area);
                erase_tries(&mut self.device, Space::Spi0, addr)?;
                self.program_pages(Space::Spi0, addr, 0..valid)
            }
            Shape::OwnCopy if s.equal_image => Ok(()),
            Shape::OwnCopy => self.own_copy_window(s, valid, equal),
            Shape::Fpga => self.write_fpga_window(s, valid),
        }
    }

    /// An FPGA window: at a new 64 KB block decide its erase (any window dirty), then program this
    /// window if the block was erased. The held bytes of block 0 wait for `write_mark`; its page 0
    /// is programmed first, so the slot is without a preamble only from the erase to that program.
    fn write_fpga_window(&mut self, s: &mut Stream, valid: usize) -> Result<(), Refuse> {
        let from = s.window_from;
        if from != 0 && from.is_multiple_of(image::BLOCK) {
            s.block_erased = self.block_dirty(s, from);
            if s.block_erased {
                erase_tries(&mut self.device, Space::Spi1, s.spec.start + from)?;
            }
        }
        if !s.block_erased {
            return Ok(());
        }
        let addr = s.window_addr();
        if from != 0 {
            return self.program_pages(Space::Spi1, addr, 0..valid);
        }
        self.program_pages(Space::Spi1, addr, 0..HELD_AT)?;
        self.program_pages(Space::Spi1, addr, HELD_END..valid)
    }

    /// Any window of the 64 KB block at `block_off` that belongs to the image differs from the
    /// flash. Windows behind the image's end (a last block that does not fill 64 KB) are not
    /// compared: what lies there in an equal last block is left alone (README).
    fn block_dirty(&self, s: &Stream, block_off: u32) -> bool {
        let step = WINDOW as u32;
        let first = (block_off / step) as usize;
        let total = s.length.div_ceil(step) as usize;
        let end = ((block_off + image::BLOCK) / step) as usize;
        (first..end.min(total)).any(|i| !self.scratch.windows.equal(i))
    }

    /// Write the bootloader page at `addr` from the window buffer at `from`; `swap` leaves a page
    /// that holds its content alone and compares what it wrote.
    fn boot_page(&mut self, addr: u32, from: usize) -> Result<(), Refuse> {
        let index = (addr - layout::FLASH_BASE) / layout::PAGE;
        let content = &self.scratch.buf[from..from + PAGE];
        swap::page(self.device.boot_parts().0, index, content)
            .map_err(|_| refuse(Reason::FlashFault, addr))
    }

    /// Program `buf[bytes]` (from a word start on) into an erased internal page at `addr`, one word
    /// at a time, skipping the words that are already all ones; a last word the data does not fill
    /// is padded with ones.
    pub(super) fn program_internal(
        &mut self,
        addr: u32,
        bytes: Range<usize>,
    ) -> Result<(), Refuse> {
        let (mut at, valid) = (bytes.start, bytes.end);
        while at < valid {
            let mut word = [0xFF; 4];
            let n = (valid - at).min(4);
            word[..n].copy_from_slice(&self.scratch.buf[at..at + n]);
            if word != [0xFF; 4] {
                program_tries(&mut self.device, Space::Internal, addr + at as u32, &word)?;
            }
            at += 4;
        }
        Ok(())
    }

    /// Program `buf[bytes]` at `addr + bytes.start` into an erased SPI area, page by page.
    fn program_pages(
        &mut self,
        space: Space,
        addr: u32,
        bytes: Range<usize>,
    ) -> Result<(), Refuse> {
        let unit = page_unit(space);
        let (mut at, valid) = (bytes.start, bytes.end);
        while at < valid {
            let page_left = unit - (addr + at as u32) % unit;
            let n = ((valid - at) as u32).min(unit).min(page_left) as usize;
            program_tries(
                &mut self.device,
                space,
                addr + at as u32,
                &self.scratch.buf[at..at + n],
            )?;
            at += n;
        }
        Ok(())
    }

    /// The whole erase unit at `addr` equals what a fresh write would leave: the data bytes match
    /// and the tail of the unit is erased (all ones). The APP record is no image byte (`APP_MAX`
    /// ends below it): it is not compared here, `equal_image` judges it.
    pub(super) fn unit_equals_flash(
        &mut self,
        space: Space,
        addr: u32,
        valid: usize,
        step: u32,
    ) -> Result<bool, Refuse> {
        let mut at = 0u32;
        while at < step {
            let want = (step - at).min(CHUNK as u32) as usize;
            let read = read_len(space, want);
            self.device.read(space, addr + at, &mut self.scratch.chunk[..read])?;
            for i in 0..want {
                let pos = at as usize + i;
                if space == Space::Internal && addr + pos as u32 >= layout::RECORD {
                    break;
                }
                let expect = if pos < valid { self.scratch.buf[pos] } else { 0xFF };
                if self.scratch.chunk[i] != expect {
                    return Ok(false);
                }
            }
            at += want as u32;
        }
        Ok(true)
    }

    /// The last window is done. A CHECK passes when the whole data has the stated CRC and the form
    /// of its area. A WRITE reads its range back and writes the validity mark last; any error
    /// before that leaves the area unfinished and without a mark.
    fn finish(&mut self, s: &Stream) -> Result<Reply<'static>, Refuse> {
        let done = Progress { next_offset: s.length, stage: Stage::Done };
        if !s.writing {
            let computed = s.running.so_far(self.device.boot_parts().0);
            if computed != s.crc {
                return Err(refuse(Reason::CrcMismatch, computed));
            }
            form_check(s)?;
            self.checked = Some(Checked {
                area: s.area,
                start: s.start,
                length: s.length,
                crc: s.crc,
                original: s.original,
            });
            return Ok(Reply::Check(done));
        }
        // An equal image with a valid mark had nothing written: it is a finished area, also when
        // an earlier write of it stopped with an error (README).
        if !s.equal_image {
            let readback = self.readback_crc(s)?;
            if readback != s.crc {
                return Err(refuse(Reason::CrcMismatch, readback));
            }
            self.write_mark(s)?;
        }
        self.unfinished.remove(s.area);
        if s.shape == Shape::OriginalApp {
            self.original_app = true;
        }
        if s.shape == Shape::OwnCopy {
            self.own_copy_begun = false;
        }
        if s.jump_record {
            self.jump_record = None;
            self.jump_record = Some(self.put_jump_record()?);
        }
        Ok(Reply::Write(done))
    }

    /// CRC-32 of the written range read back from the flash; the bytes that wait for the mark
    /// (the held bytes of an FPGA image and the vectors of an app of the original layout,
    /// still erased in the flash; page 0 of the original bootloader) are substituted from RAM.
    fn readback_crc(&mut self, s: &Stream) -> Result<u32, Refuse> {
        if s.shape == Shape::OwnCopy {
            return self.own_copy_readback();
        }
        let mut crc = Crc::start(self.device.boot_parts().0);
        let base = s.spec.start + s.start;
        let (first, waiting): (usize, &[u8]) = match s.shape {
            Shape::Fpga => (HELD_AT, &s.kept),
            Shape::OriginalApp => (0, &s.kept[..VECTOR_BYTES]),
            Shape::OriginalBoot => (0, &self.scratch.buf[PAGE..2 * PAGE]),
            Shape::App | Shape::OwnCopy | Shape::Drive => (0, &[]),
        };
        let mut at = 0u32;
        while at < s.length {
            self.device.kick();
            let want = (s.length - at).min(CHUNK as u32) as usize;
            let read = read_len(s.spec.space, want);
            self.device.read(s.spec.space, base + at, &mut self.scratch.chunk[..read])?;
            let from = first.max(at as usize);
            let to = (first + waiting.len()).min(at as usize + want);
            if from < to {
                self.scratch.chunk[from - at as usize..to - at as usize]
                    .copy_from_slice(&waiting[from - first..to - first]);
            }
            crc.feed(self.device.boot_parts().0, &self.scratch.chunk[..want]);
            at += want as u32;
        }
        Ok(crc.finish(self.device.boot_parts().0))
    }

    /// Write the validity mark last: the APP record (length, CRC, then the magic), the held
    /// bytes of an FPGA image, the stack pointer and then the reset vector of
    /// an app of the original layout, or page 0 of the original bootloader (its vectors last, as
    /// `swap` writes a page). `program` does not verify (see device.rs), so the
    /// mark is read back; one that did not take is a flash fault and the area stays unfinished.
    fn write_mark(&mut self, s: &Stream) -> Result<(), Refuse> {
        match s.shape {
            Shape::App => {
                let fields = [(4, s.length), (8, s.crc), (0, formats::APP_MAGIC)];
                for (at, word) in fields {
                    let addr = layout::RECORD + at;
                    program_tries(&mut self.device, Space::Internal, addr, &word.to_le_bytes())?;
                }
                let took = self.record_names(s.length, s.crc);
                if took { Ok(()) } else { Err(refuse(Reason::FlashFault, layout::RECORD)) }
            }
            Shape::Fpga => {
                let at = s.spec.start + HELD_AT as u32;
                program_tries(&mut self.device, Space::Spi1, at, &s.kept)?;
                let mut back = [0u8; HELD_LEN];
                self.device.read(Space::Spi1, at, &mut back)?;
                if back == s.kept { Ok(()) } else { Err(refuse(Reason::FlashFault, at)) }
            }
            Shape::OriginalApp => {
                let at = s.spec.start + s.start;
                let vectors = &s.kept[..VECTOR_BYTES];
                for (word, bytes) in vectors.chunks(4).enumerate() {
                    program_tries(&mut self.device, Space::Internal, at + 4 * word as u32, bytes)?;
                }
                let mut back = [0u8; VECTOR_BYTES];
                self.device.read(Space::Internal, at, &mut back)?;
                if back == *vectors { Ok(()) } else { Err(refuse(Reason::FlashFault, at)) }
            }
            Shape::OriginalBoot => {
                let last = self.boot_page(layout::FLASH_BASE, PAGE);
                let (chip, _) = self.device.boot_parts();
                if let (Err(_), Some(start)) = (&last, app_start::page_0(chip)) {
                    // better the original app at the next start than a unit that does not start
                    let _ = swap::start_page(chip, &start);
                }
                last
            }
            Shape::OwnCopy => self.replace_own_copy(),
            Shape::Drive => Ok(()),
        }
    }
}

/// The stream covers `[start, start + length)` of the area and respects the shape's alignment.
fn bounds(shape: Shape, size: u32, start: u32, length: u32) -> Result<(), Refuse> {
    // the original bootloader ends behind BOOT of our layout; its arm names its whole range. The
    // codec passes no empty piece, so no stream is empty
    let fits =
        shape == Shape::OriginalBoot || start.checked_add(length).is_some_and(|end| end <= size);
    let aligned = match shape {
        Shape::App => start == 0 && (8..=layout::APP_MAX).contains(&length),
        // from its vectors to, at most, the record of ours that must stay erased
        Shape::OriginalApp | Shape::OwnCopy => {
            start == ORIGINAL_APP_BASE - layout::APP_BASE
                && length >= VECTOR_BYTES as u32
                && start.saturating_add(length) <= layout::APP_MAX
        }
        Shape::OriginalBoot => (start, length) == (0, ORIGINAL_BOOT_BYTES),
        Shape::Fpga => start == 0 && length >= HELD_END as u32,
        Shape::Drive => start.is_multiple_of(layout::DRIVE_SECTOR),
    };
    if fits && aligned { Ok(()) } else { Err(refuse(Reason::OutOfRange, 0)) }
}

/// The form of the area, by the first bytes of the stream: the vectors of an app (of ours or of the
/// original layout, each counted from its own base), the header of
/// an own FPGA image. An FPGA image the host flags as original has no form the loader knows: a
/// wrong one costs a slot the loader can write again. The original bootloader is judged by the CRC
/// of its code while it arrives (`window`).
fn form_check(s: &Stream) -> Result<(), Refuse> {
    let [sp, reset] = [0, 4]
        .map(|at| u32::from_le_bytes([s.kept[at], s.kept[at + 1], s.kept[at + 2], s.kept[at + 3]]));
    let ok = match s.shape {
        Shape::App => formats::vectors_ok(sp, reset, s.length),
        Shape::OriginalApp => app_start::starts_app(sp, reset, s.start + s.length),
        Shape::Fpga => s.original || s.kept.first_chunk().is_some_and(image::is_own_image),
        Shape::OriginalBoot | Shape::OwnCopy | Shape::Drive => true,
    };
    if ok { Ok(()) } else { Err(refuse(Reason::NotReady, 0)) }
}

/// Every window the image covers (`start` for `length` bytes in `step` units) equals the flash.
fn all_equal(windows: &Windows, start: u32, length: u32, step: u32) -> bool {
    let first = (start / step) as usize;
    let count = length.div_ceil(step) as usize;
    (first..first + count).all(|i| windows.equal(i))
}
