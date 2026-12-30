//! BOOT and COMMIT: a whole bootloader arrives in RAM, COMMIT accepts it, and after the reply has
//! left the port `Engine::run_commit` writes it with `swap`.
//!
//! Until the write nothing of the flash changes. COMMIT asks for a whole image of our form, a
//! proven backup, no other unfinished area, a good battery, the flash chips of the board and an
//! internal flash that `may_replace` allows.

use super::sign::{self, SIGN_PAGE};
use super::{Device, Engine, Refuse, refuse, write_refusal};
use crate::app_start;
use crate::bootwrite::{BOOTLOADER_MAX, stack_pointer_ok};
use crate::crc;
use crate::flash::{BootFlash, FlashFault};
use crate::formats::{self, Layout};
use crate::layout::{self, APP_BASE, APP_MAX, FLASH_BASE, Grant, PAGE, Space};
use crate::protocol::{Area, Chunk, Progress, Reason, Reply, Stage};
use crate::swap;

/// Pages of the BOOT area; those behind the image are left erased.
const PAGES: u32 = layout::spec(layout::Area::Boot).size / PAGE;

/// The bootloader image in RAM.
#[derive(Clone, Copy)]
pub(super) enum BootImage {
    Empty,
    /// A BOOT stream is open; `consumed` bytes of it are in RAM.
    Receiving {
        length: u32,
        crc: u32,
        consumed: u32,
    },
    /// Whole, with the CRC-32 the host stated and the form of our bootloader; the RAM behind it
    /// holds erased bytes.
    Ready {
        length: u32,
        crc: u32,
    },
    /// COMMIT was accepted and `run_commit` has yet to write it. No stream opens until then.
    Committed {
        length: u32,
        crc: u32,
    },
}

impl BootImage {
    /// Another stream opens: one that is still arriving is gone, a whole image stays.
    pub(super) fn end_stream(&mut self) {
        if let BootImage::Receiving { .. } = self {
            *self = BootImage::Empty;
        }
    }

    /// A HELLO starts a session: only a write that was already accepted outlives it.
    pub(super) fn end_session(&mut self) {
        if !matches!(self, BootImage::Committed { .. }) {
            *self = BootImage::Empty;
        }
    }
}

impl<D: Device> Engine<'_, D> {
    /// One piece of a BOOT stream. It goes to RAM only.
    pub(super) fn boot_piece(&mut self, chunk: &Chunk<'_>) -> Result<Reply<'static>, Refuse> {
        if chunk.offset == 0 {
            self.open_boot(chunk)?;
        }
        let BootImage::Receiving { length, crc, consumed } = self.boot else {
            return Err(refuse(Reason::WrongPhase, 0));
        };
        let same = (chunk.start, chunk.total_length, chunk.total_crc) == (0, length, crc);
        if !same || chunk.offset != consumed {
            return Err(refuse(Reason::BadOffset, consumed));
        }
        let (chip, ram) = self.device.boot_parts();
        let (image, behind) =
            ram.split_at_mut_checked(length as usize).ok_or(refuse(Reason::OutOfRange, 0))?;
        let end = consumed as usize + chunk.data.len();
        image
            .get_mut(consumed as usize..end)
            .ok_or(refuse(Reason::BadPayload, 0))?
            .copy_from_slice(chunk.data);
        let next_offset = end as u32;
        if next_offset < length {
            self.boot = BootImage::Receiving { length, crc, consumed: next_offset };
            return Ok(Reply::Boot(Progress { next_offset, stage: Stage::More }));
        }
        self.boot = BootImage::Empty;
        let found = crc::of_bytes(chip, image);
        if found != crc {
            return Err(refuse(Reason::CrcMismatch, found));
        }
        behind.fill(0xFF);
        if !is_our_bootloader(ram, length) {
            return Err(refuse(Reason::NotReady, 0));
        }
        self.boot = BootImage::Ready { length, crc };
        Ok(Reply::Boot(Progress { next_offset, stage: Stage::Done }))
    }

    fn open_boot(&mut self, chunk: &Chunk<'_>) -> Result<(), Refuse> {
        if let BootImage::Committed { .. } = self.boot {
            return Err(refuse(Reason::WrongPhase, 0));
        }
        let spec = layout::spec(layout::Area::Boot);
        let grant = Grant { ours: self.ours(), unfreeze: false };
        if !layout::erase_ok(layout::Area::Boot, 0, spec.size, grant) {
            // to tell the original layout takes the CRC unit of an open stream, which ends anyway
            self.end_flash_stream();
            if self.found_layout() != Layout::Original {
                return Err(refuse(write_refusal(spec.rule, grant), 0));
            }
        }
        let length = chunk.total_length;
        if chunk.start != 0 || length == 0 || length > BOOTLOADER_MAX {
            return Err(refuse(Reason::OutOfRange, 0));
        }
        self.end_flash_stream();
        self.boot = BootImage::Receiving { length, crc: chunk.total_crc, consumed: 0 };
        Ok(())
    }

    /// One stream at a time: an open CHECK or WRITE ends here.
    fn end_flash_stream(&mut self) {
        self.stream = None;
    }

    /// Whose way COMMIT and its write take. A cut in the last write of page 0 over the original
    /// bootloader leaves our marker there without a reset vector: the layout counts as ours, but
    /// the app that can start is the original one, as the sign tells.
    fn layout_to_replace(&mut self) -> Layout {
        let (chip, _) = self.device.boot_parts();
        let sign_stands = app_start::page_0(chip).is_some_and(|start| sign::stands(chip, &start));
        if sign_stands && starts_nothing(chip) { Layout::Original } else { self.found_layout() }
    }

    /// Page 0 starts the app while the write runs, so a cut leaves a unit that starts: the app must
    /// be valid by its record on our layout, have the vectors of an app on the original one. There
    /// the write needs a page for its sign too, and erases no bytes of anybody else for it.
    fn may_replace(&mut self) -> Result<(), Refuse> {
        let layout = self.layout_to_replace();
        let (chip, _) = self.device.boot_parts();
        let app_starts = match layout {
            Layout::Ours => formats::valid_app(chip).is_some(),
            Layout::Original => match app_start::page_0(chip) {
                Some(start) if !sign::page_is_free(chip, &start) => {
                    return Err(refuse(Reason::NotReady, SIGN_PAGE));
                }
                start => start.is_some(),
            },
            Layout::Unknown => false,
        };
        if app_starts { Ok(()) } else { Err(refuse(Reason::NotReady, 0)) }
    }

    /// Accept the image in RAM. Nothing is written before `run_commit`.
    pub(super) fn commit(&mut self, length: u32, crc: u32) -> Result<Reply<'static>, Refuse> {
        let BootImage::Ready { length: whole, crc: confirmed } = self.boot else {
            return Err(refuse(Reason::WrongPhase, 0));
        };
        // the CRC unit belongs to an open stream, and the check of the flash needs it
        if self.stream.is_some() {
            return Err(refuse(Reason::WrongPhase, 0));
        }
        if (length, crc) != (whole, confirmed) {
            return Err(refuse(Reason::CrcMismatch, confirmed));
        }
        // BOOT itself does not count: a COMMIT may follow one that met a flash fault
        let mut others = self.unfinished;
        others.remove(Area::Boot);
        if !self.proof_ok || !others.is_empty() {
            return Err(refuse(Reason::NotReady, 0));
        }
        self.may_replace()?;
        self.battery_ok()?;
        self.chips_ok(&[Space::Spi1, Space::Spi0])?;
        self.image_intact()?;
        // the write changes the flash that an earlier CHECK compared its windows with
        self.forget_check();
        self.boot = BootImage::Committed { length, crc };
        Ok(Reply::Committed)
    }

    /// An accepted COMMIT waits for `run_commit`.
    pub fn commit_pending(&self) -> bool {
        matches!(self.boot, BootImage::Committed { .. })
    }

    /// Write the bootloader an accepted COMMIT left; without one it does nothing. The caller sends
    /// the reply of the COMMIT first: from here on nothing of the host is needed. BOOT is
    /// `unfinished` until every page holds its content; after a fault the image stays in RAM, so
    /// the host can send the COMMIT again.
    pub fn run_commit(&mut self) {
        let BootImage::Committed { length, crc } = self.boot else { return };
        self.unfinished.insert(Area::Boot);
        self.boot = if self.write_bootloader().is_ok() {
            self.unfinished.remove(Area::Boot);
            self.ours = Some(true);
            BootImage::Empty
        } else {
            BootImage::Ready { length, crc }
        };
    }

    /// Write the image in RAM. Over the original bootloader the sign comes first: until our app is
    /// written it tells a page 0 torn by a power cut from a foreign bootloader.
    fn write_bootloader(&mut self) -> Result<(), FlashFault> {
        let layout = self.layout_to_replace();
        let (chip, image) = self.device.boot_parts();
        // `swap` begins with an interim page 0 whatever the flash holds
        let equal =
            (0..PAGES * PAGE).step_by(4).all(|at| chip.word(FLASH_BASE + at) == word(image, at));
        if equal {
            return Ok(());
        }
        let start = if layout == Layout::Ours {
            None
        } else {
            // COMMIT saw the vectors of this app, and no request since could change them
            let start = app_start::page_0(chip).ok_or(FlashFault)?;
            sign::put(&mut self.device, &start).map_err(|_| FlashFault)?;
            // a marker in page 0 goes with its first erase; after a fault COMMIT comes this way again
            self.ours = Some(false);
            Some(start)
        };
        let (chip, image) = self.device.boot_parts();
        let read = |page: u32, buf: &mut [u8]| {
            // the buffer ends with a page; the pages behind it are left erased
            buf.fill(0xFF);
            if let Some(new) = image.as_chunks::<{ PAGE as usize }>().0.get(page as usize) {
                buf.copy_from_slice(new);
            }
            Ok(())
        };
        let buf = &mut self.scratch.buf;
        match start {
            None => swap::replace(chip, app_vectors(chip), PAGES, read, buf),
            Some(start) => swap::replace_checked(chip, &start, PAGES, read, buf),
        }
    }
}

/// The stack pointer and the reset vector of the app: the interim page 0 on our layout.
fn app_vectors(chip: &impl BootFlash) -> [u32; 2] {
    [chip.word(APP_BASE), chip.word(APP_BASE + 4)]
}

/// A reset starts a bootloader. While page 0 starts the app itself, that app must stay whole.
/// The app's reset vector may lie below the end of the original bootloader, so the page is
/// compared with the vectors of the app too.
pub(super) fn bootloader_starts(chip: &impl BootFlash) -> bool {
    swap::bootloader_starts(chip) && !swap::begun(chip, app_vectors(chip))
}

/// A reset starts neither a bootloader nor the app of our layout: page 0 has no whole reset vector.
fn starts_nothing(chip: &impl BootFlash) -> bool {
    let app = app_vectors(chip);
    let starts_app = swap::begun(chip, app) && formats::vectors_ok(app[0], app[1], APP_MAX);
    !swap::bootloader_starts(chip) && !starts_app
}

/// The word at an offset of the image in RAM; erased behind the buffer, as the flash is there.
fn word(image: &[u8], at: u32) -> u32 {
    let bytes = image.get(at as usize..).and_then(|rest| rest.first_chunk());
    bytes.map_or(u32::MAX, |bytes| u32::from_le_bytes(*bytes))
}

/// The form of our bootloader: a stack pointer in RAM, a Thumb reset vector inside the image and
/// the marker of `formats`. No other file gets past it. The buffer is erased behind `length`.
fn is_our_bootloader(image: &[u8], length: u32) -> bool {
    let (stack, reset) = (word(image, 0), word(image, 4));
    let marker = formats::BOOT_MARKER_AT - FLASH_BASE;
    stack_pointer_ok(stack)
        && reset & 1 == 1
        && (FLASH_BASE..FLASH_BASE + length).contains(&reset)
        && [word(image, marker), word(image, marker + 4)] == formats::BOOT_MARKER
}
