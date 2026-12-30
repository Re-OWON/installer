//! The way out of a scope whose app is this loader: an update file of ours put a start code and the
//! loader image where the original app was. Over that copy, and over nothing else, the loader takes
//! one image: the original app (`formats::ORIGINAL_APP_CRC`), on any bootloader that is not ours.
//!
//! The first pages of the stream wait in RAM, the pages behind the copy are written and read back,
//! the whole is judged by its CRC-32, and only then the pages of the copy go, without the host.
//! Until the first of them is erased a power cut starts the loader again.

use super::commit::BootImage;
use super::stream::erase_tries;
use super::{Device, Engine, Refuse, Shape, Stream, TRIES, refuse};
use crate::app_start::ORIGINAL_APP_BASE;
use crate::bootwrite::BOOTLOADER_MAX;
use crate::crc::{Crc, CrcUnit};
use crate::flash::{BootFlash, FlashFault};
use crate::formats::{ORIGINAL_APP_BYTES, ORIGINAL_APP_CRC};
use crate::image_header::{LEN, START_CODE_BYTES};
use crate::layout::{PAGE, Space};
use crate::protocol::{Area, OwnCopy, Reason};
use core::ops::Range;

/// The pages that can hold the copy: `BOOT_BUFFER` and the free half of the window buffer hold
/// their new content. `link.x` refuses a longer image.
pub const HEAD: u32 = BOOTLOADER_MAX + PAGE;
const _: () = assert!(BOOTLOADER_MAX.is_multiple_of(PAGE) && HEAD < ORIGINAL_APP_BYTES);

/// The flash holds the image of this length and header CRC-32 where an update file of ours puts it:
/// `START_CODE_BYTES` behind the start of the original app. The header's own CRC word counts as
/// zero. The start code itself is not judged: with another one the way out must stay open too.
fn stands(chip: &mut (impl BootFlash + CrcUnit), length: u32, header_crc: u32) -> bool {
    chip.kick();
    let image = ORIGINAL_APP_BASE + START_CODE_BYTES;
    let crc_word = LEN as u32 - 4;
    let mut crc = Crc::start(chip);
    for at in (0..length).step_by(4) {
        let word = if at == crc_word { 0 } else { chip.word(image + at) };
        crc.feed(chip, &word.to_le_bytes());
    }
    chip.word(image + crc_word) == header_crc && crc.finish(chip) == header_crc
}

/// The one content that may take the place of the copy; its start follows from the shape.
fn is_the_app(length: u32, crc: u32) -> bool {
    (length, crc) == (ORIGINAL_APP_BYTES, ORIGINAL_APP_CRC)
}

impl<D: Device> Engine<'_, D> {
    /// Whether the original app may replace the loader's copy now, and what stands there. It takes
    /// the CRC unit. Not on our layout, and not while a bootloader write waits for its end: page 0
    /// may start the copy itself then. Not for a copy longer than `HEAD` either: the pages behind
    /// `HEAD` are written first, and a power cut there would leave no loader that starts.
    pub(super) fn own_copy(&mut self) -> Option<OwnCopy> {
        if self.own_copy_begun {
            return Some(OwnCopy::Begun);
        }
        let (length, header_crc) = (self.image.length, self.image.header_crc());
        if length > HEAD - START_CODE_BYTES || self.ours() || self.boot_begun() {
            return None;
        }
        stands(self.device.boot_parts().0, length, header_crc).then_some(OwnCopy::Whole)
    }

    /// The write that ends a last step a fault stopped. It needs no battery reading and no proof:
    /// nothing in the flash starts until it is done, so to refuse it costs the scope.
    pub(super) fn ends_own_copy(&self, shape: Shape, length: u32, crc: u32) -> bool {
        self.own_copy_begun && shape == Shape::OriginalApp && is_the_app(length, crc)
    }

    /// The gate of the write besides the battery and the proof. It asks no flash chip and no SPI1
    /// bus: it touches neither, and a refusal would leave a scope with nothing but this loader.
    pub(super) fn own_copy_gate(&mut self, length: u32, crc: u32) -> Result<(), Refuse> {
        if !is_the_app(length, crc) {
            return Err(refuse(Reason::ReadOnly, 0));
        }
        self.image_intact()
    }

    /// The write begins: the buffer of a new bootloader holds the first pages from here on.
    pub(super) fn begin_over_own_copy(&mut self) {
        self.boot = BootImage::Empty;
        self.original_app = false;
        self.unfinished.insert(Area::App);
    }

    /// One page of the stream: kept in RAM, or behind the copy written and read back.
    pub(super) fn own_copy_window(
        &mut self,
        s: &Stream,
        valid: usize,
        equal: bool,
    ) -> Result<(), Refuse> {
        const BYTES: usize = PAGE as usize;
        if s.window_from < HEAD {
            let from = s.window_from as usize;
            match self.device.boot_parts().1.get_mut(from..from + BYTES) {
                Some(held) => held.copy_from_slice(&self.scratch.buf[..BYTES]),
                None => self.scratch.buf.copy_within(..BYTES, BYTES),
            }
            return Ok(());
        }
        if equal {
            return Ok(());
        }
        let addr = s.window_addr();
        erase_tries(&mut self.device, Space::Internal, addr)?;
        self.program_internal(addr, 0..valid)?;
        let took = self.unit_equals_flash(Space::Internal, addr, valid, PAGE)?;
        if took { Ok(()) } else { Err(refuse(Reason::FlashFault, addr)) }
    }

    /// CRC-32 of the app as it will stand: its first pages from RAM, the rest from the flash.
    pub(super) fn own_copy_readback(&mut self) -> Result<u32, Refuse> {
        let (chip, held) = self.device.boot_parts();
        let mut crc = Crc::start(chip);
        crc.feed(chip, held);
        crc.feed(chip, &self.scratch.buf[PAGE as usize..]);
        let behind = ORIGINAL_APP_BASE + HEAD;
        self.feed_range(&mut crc, Space::Internal, behind, ORIGINAL_APP_BYTES - HEAD)?;
        Ok(crc.finish(self.device.boot_parts().0))
    }

    /// The last step, from RAM alone. From its first erase to its last word a power cut leaves
    /// nothing that starts, in any order of the pages. The page with the vectors goes last, its
    /// reset vector last of all: until then the start code switches the scope off, and no half of
    /// an app runs. After a fault the host repeats the CHECK and the WRITE (`ends_own_copy`).
    pub(super) fn replace_own_copy(&mut self) -> Result<(), Refuse> {
        self.own_copy_begun = true;
        (0..HEAD).step_by(PAGE as usize).rev().try_for_each(|page| self.head_page(page))
    }

    /// Write the page at `page` of the app and compare it; one that holds its content stays.
    fn head_page(&mut self, page: u32) -> Result<(), Refuse> {
        let whole = page..page + PAGE;
        for _ in 0..TRIES {
            if self.head_holds(whole.clone()) {
                return Ok(());
            }
            self.device.kick();
            let _ = self.erase_and_program(page); // judged by what the page holds then
        }
        let took = self.head_holds(whole);
        if took { Ok(()) } else { Err(refuse(Reason::FlashFault, ORIGINAL_APP_BASE + page)) }
    }

    /// The flash holds these bytes of the app.
    fn head_holds(&mut self, bytes: Range<u32>) -> bool {
        bytes.step_by(4).all(|at| {
            let new = self.head_word(at);
            self.device.boot_parts().0.word(ORIGINAL_APP_BASE + at) == new
        })
    }

    /// The first two words go last, and only over a rest that reads back right: in the first page
    /// they are the vectors, all that the bootloader looks at before it starts the app.
    fn erase_and_program(&mut self, page: u32) -> Result<(), FlashFault> {
        self.device.erase(Space::Internal, ORIGINAL_APP_BASE + page)?;
        let rest = page + 8..page + PAGE;
        self.program_head(rest.clone())?;
        if !self.head_holds(rest) {
            return Err(FlashFault);
        }
        self.program_head(page..page + 8)
    }

    fn program_head(&mut self, bytes: Range<u32>) -> Result<(), FlashFault> {
        for at in bytes.step_by(4) {
            let word = self.head_word(at);
            if word != u32::MAX {
                let address = ORIGINAL_APP_BASE + at;
                self.device.program(Space::Internal, address, &word.to_le_bytes())?;
            }
        }
        Ok(())
    }

    /// The word at an offset below `HEAD` of the app, from RAM.
    fn head_word(&mut self, at: u32) -> u32 {
        let held: &[u8] = match at.checked_sub(BOOTLOADER_MAX) {
            None => &self.device.boot_parts().1[at as usize..],
            Some(rest) => &self.scratch.buf[(PAGE + rest) as usize..],
        };
        held.first_chunk().map_or(u32::MAX, |bytes| u32::from_le_bytes(*bytes))
    }
}
