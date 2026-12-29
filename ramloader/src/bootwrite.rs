//! What only the loader's bootloader write needs of the flash and RAM map: the pages it may erase
//! and program, the longest bootloader, the RAM that holds a whole new one, and the form of a
//! stack pointer. `BOOTLOADER_MAX` must agree with the FLASH length of the bootloader's link
//! script; the bootloader's own code is the same with or without a RAM loader.

use crate::image_header::{LINK_ADDR, MAX_LEN, WORK};
use crate::layout::{APP_BASE, CALIBRATION, FLASH_BASE, OPT, PAGE, RAM_END, RAM_START, word_start};
use core::ops::Range;

/// The longest bootloader: the FLASH length of `boot/link.x`.
pub const BOOTLOADER_MAX: u32 = 0x5800;
/// The end of the loader's image region.
pub const IMAGE_END: u32 = LINK_ADDR + MAX_LEN as u32;
/// The start of the loader's working memory.
pub const WORK_START: u32 = WORK.start;

/// RAM in which the running loader holds a whole new bootloader: right above its image region.
pub const BOOT_BUFFER: Range<u32> = IMAGE_END..IMAGE_END + BOOTLOADER_MAX;

/// The pages the loader may erase or program when it replaces the bootloader: those below the app,
/// nothing else.
pub const fn loader_boot_writable(address: u32) -> bool {
    word_start(address) && address >= FLASH_BASE && address < APP_BASE
}

/// A stack pointer a program of this chip starts with: a word address above the first byte of the
/// RAM, at most its end.
pub const fn stack_pointer_ok(sp: u32) -> bool {
    word_start(sp) && sp > RAM_START && sp <= RAM_END
}

// The buffer lies above the loader's image and below its working memory (stack, statics).
const _: () = assert!(BOOT_BUFFER.start >= IMAGE_END && BOOT_BUFFER.end <= WORK_START);

// Compile-time proof: the app, the status page, the calibration range and the option bytes are
// refused; the longest bootloader fits its pages.
const _: () = {
    let mut address = APP_BASE;
    while address < CALIBRATION.end {
        assert!(!loader_boot_writable(address) && !loader_boot_writable(address + PAGE - 4));
        address += PAGE;
    }
    assert!(!loader_boot_writable(OPT.start) && !loader_boot_writable(OPT.end - 4));
    assert!(loader_boot_writable(FLASH_BASE) && loader_boot_writable(APP_BASE - 4));
    assert!(FLASH_BASE + BOOTLOADER_MAX <= APP_BASE);
};
