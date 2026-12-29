//! The loader's copies of values of the bootloader's link script `boot/link.x` (the length of its
//! FLASH region and the marker) and of the SPI1 bus rule `fpgamap::spi1bus` (the sample time).

use ramloader::bootwrite::BOOTLOADER_MAX;
use ramloader::formats::{BOOT_MARKER, BOOT_MARKER_AT};
use ramloader::layout::FLASH_BASE;

const LINK_X: &str = include_str!("../../../firmware/mcu/boot/link.x");

fn hex(text: &str) -> u32 {
    u32::from_str_radix(text.trim_start_matches("0x"), 16).expect("a hex number")
}

#[test]
fn bootloader_max_is_the_flash_length_of_the_bootloader_link_script() {
    let line = LINK_X.lines().find(|line| line.trim_start().starts_with("FLASH :")).expect("FLASH");
    let length = line.split("LENGTH = ").nth(1).expect("LENGTH").split(',').next().unwrap();
    assert_eq!(BOOTLOADER_MAX, hex(length.split_whitespace().next().unwrap()));
}

#[test]
fn boot_marker_is_where_the_bootloader_link_script_puts_it() {
    let line = LINK_X.lines().find(|line| line.contains(".marker ORIGIN(FLASH)")).expect(".marker");
    let offset = line.split("ORIGIN(FLASH) + ").nth(1).expect("offset").split_whitespace().next();
    assert_eq!(BOOT_MARKER_AT, FLASH_BASE + hex(offset.unwrap()));
    assert_eq!(BOOT_MARKER.map(u32::to_le_bytes).concat(), b"REOWBOOT");
}

#[test]
fn quiet_time_is_that_of_the_spi1_bus_rule() {
    assert_eq!(ramloader::bus_quiet::QUIET_MS, fpgamap::spi1bus::QUIET_MS);
}
