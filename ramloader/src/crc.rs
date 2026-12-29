//! CRC-32 as in zlib (reflected polynomial 0xEDB88320) on the GD32 CRC unit, which only knows the
//! unreflected form (polynomial 0x04C11DB7, start value all ones, 32 bits per write): every word
//! goes in bit-reversed and the state comes out bit-reversed. Bytes after the last whole word are
//! added in software. The result must equal `boot::crc` and the CRC-32 of the host tools.

use crate::flash::BootFlash;

/// The CRC unit of the chip: state to all ones, one 32-bit word in, the state out.
pub trait CrcUnit {
    fn crc_reset(&mut self);
    fn crc_word(&mut self, word: u32);
    fn crc_state(&self) -> u32;
}

/// One running CRC. Every part but the last has a length that is a multiple of 4: the unit takes
/// whole words only, so no part can follow one with a tail (`feed` asserts it in the host tests).
pub struct Crc {
    state: Option<u32>,
}

impl Crc {
    pub fn start(unit: &mut impl CrcUnit) -> Crc {
        unit.crc_reset();
        Crc { state: None }
    }

    #[expect(
        clippy::chunks_exact_to_as_chunks,
        reason = "the chunk size is the record layout of the data (words / pairs on the wire or in the arena); the slice loop is the form the size and stack measurements were taken with"
    )]
    pub fn feed(&mut self, unit: &mut impl CrcUnit, bytes: &[u8]) {
        debug_assert!(self.state.is_none(), "a part after one that was no multiple of 4");
        let words = bytes.chunks_exact(4);
        let tail = words.remainder();
        for word in words {
            unit.crc_word(u32::from_le_bytes([word[0], word[1], word[2], word[3]]).reverse_bits());
        }
        self.tail(unit, tail);
    }

    fn tail(&mut self, unit: &mut impl CrcUnit, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let mut state = unit.crc_state().reverse_bits();
        for &byte in bytes {
            state ^= u32::from(byte);
            for _ in 0..8 {
                state = (state >> 1) ^ (0xEDB8_8320 & (state & 1).wrapping_neg());
            }
        }
        self.state = Some(state);
    }

    /// The CRC-32 of every byte fed so far, the bytes after the last whole word included.
    pub fn so_far(&self, unit: &impl CrcUnit) -> u32 {
        !self.state.unwrap_or_else(|| unit.crc_state().reverse_bits())
    }

    pub fn finish(self, unit: &mut impl CrcUnit) -> u32 {
        self.so_far(unit)
    }
}

/// CRC-32 of `bytes`.
pub fn of_bytes(unit: &mut impl CrcUnit, bytes: &[u8]) -> u32 {
    let mut crc = Crc::start(unit);
    crc.feed(unit, bytes);
    crc.finish(unit)
}

/// CRC-32 of `len` bytes of internal flash at `address` (word aligned).
pub fn of_flash<C: BootFlash + CrcUnit>(chip: &mut C, address: u32, len: u32) -> u32 {
    let mut crc = Crc::start(chip);
    for index in 0..len / 4 {
        let word = chip.word(address + index * 4);
        chip.crc_word(word.reverse_bits());
    }
    if !len.is_multiple_of(4) {
        let last = chip.word(address + (len & !3)).to_le_bytes();
        crc.tail(chip, &last[..(len % 4) as usize]);
    }
    crc.finish(chip)
}

/// The CRC unit in software (unreflected 0x04C1_1DB7, start all ones, 32 bits per write): the
/// frame CRC of the serial link, so the loader checks frames while the hardware unit holds a
/// stream, and the host tests of the codec run without a chip.
pub struct SoftUnit {
    state: u32,
}

impl SoftUnit {
    pub fn new() -> SoftUnit {
        SoftUnit { state: u32::MAX }
    }
}

impl Default for SoftUnit {
    fn default() -> SoftUnit {
        SoftUnit::new()
    }
}

impl CrcUnit for SoftUnit {
    fn crc_reset(&mut self) {
        self.state = u32::MAX;
    }
    fn crc_word(&mut self, word: u32) {
        self.state ^= word;
        for _ in 0..32 {
            self.state = (self.state << 1) ^ if self.state >> 31 == 1 { 0x04C1_1DB7 } else { 0 };
        }
    }
    fn crc_state(&self) -> u32 {
        self.state
    }
}
