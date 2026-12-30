//! The sign of a write that replaces a bootloader, on both ways: COMMIT over the original one and
//! the last stream of the way back over ours. A cut erase of page 0 can leave a page nobody can
//! tell from a foreign bootloader; the sign, put before that erase, tells that the write is ours.

use super::stream::{erase_tries, program_tries};
use super::{Device, Refuse, refuse};
use crate::app_start::{ORIGINAL_APP_BASE, WORDS};
use crate::flash::BootFlash;
use crate::layout::{APP_BASE, PAGE, RAM_START, Space};
use crate::protocol::Reason;
use crate::swap;

/// Holds the start code of the original app, as the interim page 0 does. The last page below that
/// app: neither bootloader has code there, and it lies in our app area. A write of our app that
/// reaches it takes it, and the last stream of the way back gives it the bytes of the backup.
pub(super) const SIGN_PAGE: u32 = ORIGINAL_APP_BASE - PAGE;
// the write of the bootloader never touches the page
const _: () = assert!(SIGN_PAGE >= APP_BASE);

/// The whole sign is in the page.
pub(super) fn stands(chip: &impl BootFlash, start: &[u32; WORDS]) -> bool {
    swap::page_is(chip, SIGN_PAGE, start)
}

/// The page may be erased for the sign without a loss: it is blank, or it holds a sign, or what a
/// cut in the write or the erase of one leaves. The app that sign was put for may be gone, so the
/// stack pointer counts by the bits only that every address in the RAM has.
pub(super) fn page_is_free(chip: &impl BootFlash, start: &[u32; WORDS]) -> bool {
    let mut any_app = *start;
    any_app[0] = RAM_START;
    swap::page_left_of(chip, SIGN_PAGE, &any_app)
}

/// Put the sign into the page, unless it stands there. After a fault the page is erased, so that
/// it is free for the next try.
pub(super) fn put<D: Device>(device: &mut D, start: &[u32; WORDS]) -> Result<(), Refuse> {
    if stands(device.boot_parts().0, start) {
        return Ok(());
    }
    let written = write(device, start);
    if written.is_err() {
        let _ = erase_tries(device, Space::Internal, SIGN_PAGE); // the fault is reported already
    }
    written
}

fn write<D: Device>(device: &mut D, start: &[u32; WORDS]) -> Result<(), Refuse> {
    erase_tries(device, Space::Internal, SIGN_PAGE)?;
    for (addr, word) in (SIGN_PAGE..).step_by(4).zip(start) {
        program_tries(device, Space::Internal, addr, &word.to_le_bytes())?;
    }
    let took = stands(device.boot_parts().0, start);
    if took { Ok(()) } else { Err(refuse(Reason::FlashFault, SIGN_PAGE)) }
}
