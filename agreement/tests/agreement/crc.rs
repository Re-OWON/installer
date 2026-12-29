//! `ramloader::crc` against `boot::crc` and the CRC-32 of zlib, on seeded random data.

use crate::common::{Double, Rng, zlib_crc};
use ramloader::crc::{self as copy, CrcUnit, SoftUnit};
use ramloader::layout::{APP_BASE, CALIBRATION, FLASH_BASE};

fn lengths() -> impl Iterator<Item = usize> {
    (0..=70).chain([100_003])
}

fn loader_crc(bytes: &[u8]) -> u32 {
    let mut unit = SoftUnit::new();
    let mut crc = copy::Crc::start(&mut unit);
    crc.feed(&mut unit, bytes);
    crc.finish(&mut unit)
}

fn bootloader_crc(bytes: &[u8]) -> u32 {
    let mut chip = Double::erased(0);
    let mut crc = boot::crc::Crc::start(&mut chip);
    crc.feed(&mut chip, bytes);
    crc.finish(&mut chip)
}

#[test]
fn crc_of_bytes_is_that_of_the_bootloader_and_of_zlib() {
    let mut rng = Rng(0x1234_5678_9ABC_DEF1);
    for len in lengths() {
        let bytes = rng.bytes(len);
        let reference = zlib_crc(&bytes);
        assert_eq!(bootloader_crc(&bytes), reference, "bootloader, {len} bytes");
        assert_eq!(loader_crc(&bytes), reference, "loader, {len} bytes");
    }
}

#[test]
fn crc_of_parts_is_that_of_the_bootloader() {
    let mut rng = Rng(77);
    let bytes = rng.bytes(5003);
    let mut cuts = vec![0];
    while *cuts.last().unwrap() < bytes.len() {
        let step = 4 * (1 + rng.next_u32() as usize % 300);
        cuts.push((cuts.last().unwrap() + step).min(bytes.len()));
    }
    let mut unit = SoftUnit::new();
    let mut mine = copy::Crc::start(&mut unit);
    let mut chip = Double::erased(0);
    let mut theirs = boot::crc::Crc::start(&mut chip);
    for part in cuts.windows(2) {
        mine.feed(&mut unit, &bytes[part[0]..part[1]]);
        theirs.feed(&mut chip, &bytes[part[0]..part[1]]);
    }
    assert_eq!(mine.finish(&mut unit), theirs.finish(&mut chip));
    assert_eq!(loader_crc(&bytes), zlib_crc(&bytes));
}

/// The CRC unit of the chip as its data sheet gives it: polynomial 0x04C11DB7, start value all
/// ones, one 32-bit word per write, no reflection.
fn chip_unit_after(words: &[u32]) -> u32 {
    let mut state = u32::MAX;
    for &word in words {
        state ^= word;
        for _ in 0..32 {
            state = if state >> 31 == 1 { state << 1 ^ 0x04C1_1DB7 } else { state << 1 };
        }
    }
    state
}

#[test]
fn soft_crc_unit_follows_the_polynomial_and_start_value_of_the_chip_unit() {
    let mut rng = Rng(5);
    let words: Vec<u32> = (0..200).map(|_| rng.next_u32()).collect();
    let mut soft = SoftUnit::new();
    assert_eq!(soft.crc_state(), chip_unit_after(&[]));
    for (count, &word) in words.iter().enumerate() {
        soft.crc_word(word);
        assert_eq!(soft.crc_state(), chip_unit_after(&words[..=count]));
    }
    soft.crc_reset();
    assert_eq!(soft.crc_state(), chip_unit_after(&[]));
}

#[test]
fn crc_of_flash_is_that_of_the_bootloader() {
    let mut chip = Double::erased((CALIBRATION.end - FLASH_BASE) as usize);
    chip.set_bytes(APP_BASE, &Rng(9).bytes(3000));
    for len in (0..=70).chain([3000]) {
        let mine = copy::of_flash(&mut chip.clone(), APP_BASE, len);
        let theirs = boot::crc::of_flash(&mut chip.clone(), APP_BASE, len);
        assert_eq!(mine, theirs, "{len} bytes");
        let start = (APP_BASE - FLASH_BASE) as usize;
        assert_eq!(mine, zlib_crc(&chip.flash[start..start + len as usize]), "{len} bytes");
    }
}
