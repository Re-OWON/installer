//! What the loader tells from the flash by form: the app record and its magic, the vectors of an
//! app, the marker of our bootloader, and whose layout it is. Must agree with `boot::app` (`MAGIC`,
//! `valid_app`, `vectors_ok`) and `boot::layout` (`BOOT_MARKER`, `BOOT_MARKER_AT`); the crate
//! `loader-agreement` compares them. Whose layout it is, only the loader decides.

use crate::crc::{self, CrcUnit};
use crate::flash::BootFlash;
use crate::layout::{APP_BASE, APP_MAX, FLASH_BASE, RAM_END, RAM_START, RECORD};

/// The magic of the app record.
pub const APP_MAGIC: u32 = u32::from_le_bytes(*b"ReOW");

/// Offset of the marker of our bootloader image: right behind the 16-word vector table, in the
/// padding before `boot_start` (`boot/link.x` `.boot_marker`).
pub const BOOT_MARKER_AT: u32 = FLASH_BASE + 0x40;
/// The 8 bytes of the marker as two words.
pub const BOOT_MARKER: [u32; 2] = [u32::from_le_bytes(*b"REOW"), u32::from_le_bytes(*b"BOOT")];

/// Bytes of the original bootloader, from the flash base on. The code of the second one of
/// `ORIGINAL_CODE_CRCS` is shorter; the erased bytes behind it count.
pub const ORIGINAL_CODE_BYTES: u32 = 0x8004;
/// CRC-32 of these bytes in the versions that may be replaced and written back: the one of the
/// boards with a parallel converter bus and the one of the boards with an LVDS converter.
pub const ORIGINAL_CODE_CRCS: [u32; 2] = [0xD859_BAE6, 0xDD12_52DB];

/// The app of the original layout, one image for every model: length and CRC-32. The loader takes it
/// over its own copy (`engine::own_copy`) and holds no other byte of it.
pub const ORIGINAL_APP_BYTES: u32 = 458_684;
pub const ORIGINAL_APP_CRC: u32 = 0x42DB_5015;

/// Whose flash layout the chip holds, by the flash alone. It decides what may be written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layout {
    /// `is_ours`: every area by its own rule.
    Ours,
    /// Not ours and `is_original`, or the write that replaces it has begun: a whole bootloader
    /// (BOOT and COMMIT) and nothing else.
    Original,
    /// Anything else, e.g. erased, half written or another bootloader: nothing.
    Unknown,
}

/// The flash layout is ours (the areas may be written) when our bootloader is recognised at the
/// flash base (marker) OR the magic of the app record is there. The record alone would refuse the
/// repair after a power cut in an app write (no record then). Neither sign: every area is read
/// only.
pub fn is_ours(chip: &impl BootFlash) -> bool {
    BOOT_MARKER.iter().zip([0, 4]).all(|(word, at)| chip.word(BOOT_MARKER_AT + at) == *word)
        || chip.word(RECORD) == APP_MAGIC
}

/// A known original bootloader is whole at the flash base. It takes the CRC unit.
pub fn is_original<C: BootFlash + CrcUnit>(chip: &mut C) -> bool {
    chip.kick();
    ORIGINAL_CODE_CRCS.contains(&crc::of_flash(chip, FLASH_BASE, ORIGINAL_CODE_BYTES))
}

/// Initial stack pointer inside the RAM, reset vector a Thumb address inside the image.
pub fn vectors_ok(sp: u32, reset: u32, len: u32) -> bool {
    let sp_ok = sp > RAM_START && sp <= RAM_END && sp.is_multiple_of(4);
    sp_ok && reset & 1 == 1 && reset >= APP_BASE + 8 && reset < APP_BASE + len
}

/// The app record as the flash holds it: the magic, the length and the CRC-32 of the app.
pub fn record(chip: &impl BootFlash) -> [u32; 3] {
    [0, 4, 8].map(|field| chip.word(RECORD + field))
}

/// Length and CRC of the app if the flash holds exactly that image.
pub fn valid_app<C: BootFlash + CrcUnit>(chip: &mut C) -> Option<(u32, u32)> {
    let [magic, len, stored] = record(chip);
    if magic != APP_MAGIC || !(8..=APP_MAX).contains(&len) {
        return None;
    }
    if !vectors_ok(chip.word(APP_BASE), chip.word(APP_BASE + 4), len) {
        return None;
    }
    chip.kick();
    (crc::of_flash(chip, APP_BASE, len) == stored).then_some((len, stored))
}
