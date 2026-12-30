//! Replaces the bootloader at the start of the flash by code that runs above it, as the loader's
//! COMMIT does. The order of the writes decides what a power cut leaves.
//!
//! Page 0 holds the vectors a reset starts from. It first gets an interim content: only the stack
//! pointer and the reset vector of the running program, so a power cut from there on starts that
//! program again. Then the pages behind it are written, page 0 last of all; in a page the reset
//! vector goes after the stack pointer, so a page 0 with a reset vector is complete. The two spans
//! without a start are in `ramloader/README.md`, "Write engine".

use crate::flash::{BootFlash, FlashFault};
use crate::layout::{FLASH_BASE, ORIGINAL_BOOTLOADER_END, PAGE};

const PAGE_WORDS: u32 = PAGE / 4;
/// Attempts per page. A page 0 without vectors is worth more than one, a worn cell does not get
/// better by many.
const TRIES: usize = 5;

/// True from the interim page 0 on: a reset starts the program with these two vector words.
pub fn begun(chip: &impl BootFlash, program: [u32; 2]) -> bool {
    [chip.word(FLASH_BASE), chip.word(FLASH_BASE + 4)] == program
}

/// True when a reset starts a bootloader: not a program above it, not an erased page 0.
pub fn bootloader_starts(chip: &impl BootFlash) -> bool {
    (FLASH_BASE..ORIGINAL_BOOTLOADER_END).contains(&chip.word(FLASH_BASE + 4))
}

/// Write `pages` pages from `FLASH_BASE` on. `program` = the vector words of the caller, `read`
/// fills a buffer of one page with the new content of page n. A page that holds its content already
/// is left alone.
///
/// Every page is read once before the first erase, and each is in RAM before it is erased, so a
/// failing `read` never leaves page 0 without vectors.
pub fn replace(
    chip: &mut impl BootFlash,
    program: [u32; 2],
    pages: u32,
    read: impl FnMut(u32, &mut [u8]) -> Result<(), FlashFault>,
    buf: &mut [u8],
) -> Result<(), FlashFault> {
    write(chip, Interim::Vectors, &program, pages, read, buf)
}

/// As `replace`, with `start` = the first words of the interim page 0. All pages behind page 0 are
/// compared with the new content once more after the last of them is written; a page that differs
/// is a fault, and page 0 stays the interim one.
pub fn replace_checked(
    chip: &mut impl BootFlash,
    start: &[u32],
    pages: u32,
    read: impl FnMut(u32, &mut [u8]) -> Result<(), FlashFault>,
    buf: &mut [u8],
) -> Result<(), FlashFault> {
    write(chip, Interim::StartCode, start, pages, read, buf)
}

/// True when page 0 is the interim one of `replace_checked`.
pub fn page_0_starts(chip: &impl BootFlash, start: &[u32]) -> bool {
    page_is(chip, FLASH_BASE, start)
}

/// True when the page at `page` holds these first words and is erased behind them.
pub fn page_is(chip: &impl BootFlash, page: u32, start: &[u32]) -> bool {
    holds(chip, page, &|word| interim(start, word))
}

/// True when the page at `page` can be what a cut erase or a cut write leaves of these first words
/// with an erased rest: an erase only sets bits and a program only clears those of its word, so
/// every bit set in the whole page is set.
pub fn page_left_of(chip: &impl BootFlash, page: u32, start: &[u32]) -> bool {
    (0..PAGE_WORDS).all(|word| {
        let whole = interim(start, word);
        chip.word(page + word * 4) & whole == whole
    })
}

/// Write page 0 as the interim one of `replace_checked`: for a writer that takes its pages from a
/// stream, as the engine does for the original bootloader.
pub fn start_page(chip: &mut impl BootFlash, start: &[u32]) -> Result<(), FlashFault> {
    write_page(chip, 0, |word| interim(start, word))
}

/// Write page `index` from a buffer of one page and compare it; a page that holds the content
/// already is left alone.
pub fn page(chip: &mut impl BootFlash, index: u32, content: &[u8]) -> Result<(), FlashFault> {
    write_page(chip, index, |word| word_of(content, word))
}

/// What the interim page 0 holds.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Interim {
    /// The two vectors of the running program; a page 0 that begins with them stays as it is.
    Vectors,
    /// Vectors and a start code; the pages behind page 0 are read back before it goes.
    StartCode,
}

fn write(
    chip: &mut impl BootFlash,
    kind: Interim,
    start: &[u32],
    pages: u32,
    mut read: impl FnMut(u32, &mut [u8]) -> Result<(), FlashFault>,
    buf: &mut [u8],
) -> Result<(), FlashFault> {
    let buf = &mut buf[..PAGE as usize];
    for index in 0..pages {
        chip.kick();
        read(index, buf)?;
    }
    let vectors = [chip.word(FLASH_BASE), chip.word(FLASH_BASE + 4)];
    if kind == Interim::StartCode || vectors != start {
        write_page(chip, 0, |word| interim(start, word))?;
    }
    for index in 1..pages {
        read(index, buf)?;
        write_page(chip, index, |word| word_of(buf, word))?;
    }
    if kind == Interim::StartCode {
        for index in 1..pages {
            chip.kick();
            read(index, buf)?;
            if !holds(chip, FLASH_BASE + index * PAGE, &|word| word_of(buf, word)) {
                return Err(FlashFault);
            }
        }
    }
    read(0, buf)?;
    let last = write_page(chip, 0, |word| word_of(buf, word));
    if last.is_err() {
        // better a unit that tries again at the next start than one that does not start
        let _ = write_page(chip, 0, |word| interim(start, word));
    }
    last
}

/// Word `word` of these bytes; erased behind their end.
pub fn word_of(bytes: &[u8], word: u32) -> u32 {
    let word = bytes.as_chunks().0.get(word as usize);
    word.map_or(u32::MAX, |word| u32::from_le_bytes(*word))
}

fn interim(start: &[u32], word: u32) -> u32 {
    start.get(word as usize).copied().unwrap_or(u32::MAX)
}

fn write_page(
    chip: &mut impl BootFlash,
    index: u32,
    content: impl Fn(u32) -> u32,
) -> Result<(), FlashFault> {
    let page = FLASH_BASE + index * PAGE;
    for _ in 0..TRIES {
        if holds(chip, page, &content) {
            return Ok(());
        }
        chip.kick();
        let _ = erase_and_program(chip, page, &content); // judged by what the page holds then
    }
    if holds(chip, page, &content) { Ok(()) } else { Err(FlashFault) }
}

fn holds(chip: &impl BootFlash, page: u32, content: &impl Fn(u32) -> u32) -> bool {
    (0..PAGE_WORDS).all(|word| chip.word(page + word * 4) == content(word))
}

fn erase_and_program(
    chip: &mut impl BootFlash,
    page: u32,
    content: &impl Fn(u32) -> u32,
) -> Result<(), FlashFault> {
    chip.erase(page)?;
    for word in (2..PAGE_WORDS).chain(0..2) {
        let value = content(word);
        if value != u32::MAX {
            chip.program(page + word * 4, value)?;
        }
    }
    Ok(())
}
