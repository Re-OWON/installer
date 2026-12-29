//! Page 0 while the original bootloader is replaced: vectors and a small start code that hand a
//! reset to the app of the original layout, as a bootloader does. That app was made to run behind a
//! bootloader: it makes PA1 (power hold) an output before it sets its level, so a start code must
//! set the level first, and until the app sets the vector table every exception would go through
//! page 0.

use crate::flash::BootFlash;
use crate::formats::vectors_ok;
use crate::layout::{APP_MAX, FLASH_BASE};

/// Where the app of the original layout begins, with its vector table.
pub const ORIGINAL_APP_BASE: u32 = 0x0800_C800;

/// Words of page 0 that are not erased: two vectors, the code, its constants.
pub const WORDS: usize = 2 + CODE.len() + CONSTANTS.len();

/// The start code, two instructions a word, the first in the low half. It runs after a reset only,
/// so the registers of port A hold their reset values, and it uses no stack.
const CODE: [u32; 8] = [
    0x2104_4807, // ldr r0, [APB2EN]       movs r1, #4 (port A clock)
    0x6801_6001, // str r1, [r0]           ldr r1, [r0] (the clock is on after a read)
    0x2102_4806, // ldr r0, [port A]       movs r1, #2 (PA1)
    0x4906_6101, // str r1, [r0, #0x10]    ldr r1, [CTL0]: level high before output mode
    0x4806_6001, // str r1, [r0]           ldr r0, [VTOR]
    0x6001_4906, // ldr r1, [app base]     str r1, [r0]
    0x8F4F_F3BF, // dsb
    0x4700_6848, // ldr r0, [r1, #4]       bx r0
];
/// The constants the code loads, in the order of their use.
const CONSTANTS: [u32; 5] = [
    0x4002_1018, // RCU APB2EN
    0x4001_0800, // GPIOA
    0x4444_4434, // GPIOA CTL0: PA1 push-pull output, every other pin as after a reset
    0xE000_ED08, // VTOR
    ORIGINAL_APP_BASE,
];

/// The vectors of an app of the original layout that ends `len` bytes behind our app base, from
/// which `vectors_ok` counts.
pub fn starts_app(stack: u32, reset: u32, len: u32) -> bool {
    reset >= ORIGINAL_APP_BASE + 8 && vectors_ok(stack, reset, len)
}

/// The first words of a page 0 that starts the app in the flash, the rest of the page erased.
/// `None` when its vectors are not those of an app: nothing would start.
pub fn page_0(chip: &impl BootFlash) -> Option<[u32; WORDS]> {
    let (stack, reset) = (chip.word(ORIGINAL_APP_BASE), chip.word(ORIGINAL_APP_BASE + 4));
    if !starts_app(stack, reset, APP_MAX) {
        return None;
    }
    let mut page = [0; WORDS];
    let (vectors, code) = page.split_at_mut(2);
    // the chip loads the app's stack pointer at the reset; the code is entered in Thumb state
    vectors.copy_from_slice(&[stack, FLASH_BASE + 8 + 1]);
    for (word, value) in code.iter_mut().zip(CODE.into_iter().chain(CONSTANTS)) {
        *word = value;
    }
    Some(page)
}
