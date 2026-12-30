//! Host tests of the loader's own area table (`layout::spec`, `erase_ok`, `program_ok`), of the two
//! signs of our layout (`formats::is_ours`) and of the image header check (`is_own_image`). They
//! follow the tests of `boot::layout`; the crate `loader-agreement` tests that the two copies are
//! equal. The compile-time proof is under the table in `layout`.

use crate::areas;
use crate::crc::{Crc, CrcUnit, SoftUnit};
use crate::flash::{BootFlash, FlashFault};
use crate::formats::{
    APP_MAGIC, BOOT_MARKER, BOOT_MARKER_AT, ORIGINAL_CODE_BYTES, ORIGINAL_CODE_CRCS, is_original,
    is_ours,
};
use crate::fpga_image as image;
use crate::fpga_image::{HEADER_BYTES, is_own_image};
use crate::layout::*;
use crate::protocol::{self, Access};

/// The internal flash as a read-only `BootFlash`: only `word` is used here.
struct Flash(Vec<u8>);

/// A whole word of the internal flash: what `BootFlash::word` may read.
const fn readable(address: u32) -> bool {
    word_start(address) && address >= FLASH_BASE && address < CALIBRATION.end
}

impl Flash {
    fn erased() -> Flash {
        Flash(vec![0xFF; (CALIBRATION.end - FLASH_BASE) as usize])
    }
    fn set(&mut self, address: u32, word: u32) {
        let at = (address - FLASH_BASE) as usize;
        self.0[at..at + 4].copy_from_slice(&word.to_le_bytes());
    }
    fn with_marker(mut self) -> Flash {
        self.set(BOOT_MARKER_AT, BOOT_MARKER[0]);
        self.set(BOOT_MARKER_AT + 4, BOOT_MARKER[1]);
        self
    }
    fn with_record(mut self) -> Flash {
        self.set(RECORD, APP_MAGIC);
        self.set(RECORD + 4, 0x1234);
        self
    }
}

impl BootFlash for Flash {
    fn word(&self, address: u32) -> u32 {
        assert!(readable(address), "read of {address:#x}");
        let at = (address - FLASH_BASE) as usize;
        u32::from_le_bytes([self.0[at], self.0[at + 1], self.0[at + 2], self.0[at + 3]])
    }
    fn erase(&mut self, _: u32) -> Result<(), FlashFault> {
        Err(FlashFault)
    }
    fn program(&mut self, _: u32, _: u32) -> Result<(), FlashFault> {
        Err(FlashFault)
    }
    fn kick(&mut self) {}
}

/// The flash and the CRC unit, as `is_original` takes them.
struct WithCrc(Flash, SoftUnit);

impl BootFlash for WithCrc {
    fn word(&self, address: u32) -> u32 {
        self.0.word(address)
    }
    fn erase(&mut self, _: u32) -> Result<(), FlashFault> {
        Err(FlashFault)
    }
    fn program(&mut self, _: u32, _: u32) -> Result<(), FlashFault> {
        Err(FlashFault)
    }
    fn kick(&mut self) {}
}

impl CrcUnit for WithCrc {
    fn crc_reset(&mut self) {
        self.1.crc_reset();
    }
    fn crc_word(&mut self, word: u32) {
        self.1.crc_word(word);
    }
    fn crc_state(&self) -> u32 {
        self.1.crc_state()
    }
}

/// Bytes with the length and the CRC-32 of the original bootloader: a pattern whose last word is
/// solved for that CRC, by running the CRC backwards over one word.
pub(crate) fn original_bootloader() -> Vec<u8> {
    with_original_crc((0..ORIGINAL_CODE_BYTES - 4).map(|at| (at * 31 % 251) as u8).collect())
}

/// These bytes, one word short of the original bootloader, with made-up vectors and the word that
/// gives the whole its CRC-32.
pub(crate) fn with_original_crc(code: Vec<u8>) -> Vec<u8> {
    with_code_crc(code, ORIGINAL_CODE_CRCS[0])
}

/// As `with_original_crc`, for any CRC-32 of the whole.
pub(crate) fn with_code_crc(mut code: Vec<u8>, crc: u32) -> Vec<u8> {
    assert_eq!(code.len() as u32, ORIGINAL_CODE_BYTES - 4);
    // Made-up vectors of a program at the flash base: a stack in RAM and a Thumb entry in page 0.
    code[..4].copy_from_slice(&crate::layout::RAM_END.to_le_bytes());
    code[4..8].copy_from_slice(&(FLASH_BASE + 0x101).to_le_bytes());
    let mut unit = SoftUnit::new();
    Crc::start(&mut unit).feed(&mut unit, &code);
    let mut state = !crc;
    for _ in 0..32 {
        state = if state >> 31 == 1 { ((state ^ 0xEDB8_8320) << 1) | 1 } else { state << 1 };
    }
    code.extend((state ^ unit.crc_state().reverse_bits()).to_le_bytes());
    code
}

/// The grant the loader forms from the flash and the host's flag.
fn grant(chip: &Flash, unfreeze: bool) -> Grant {
    Grant { ours: is_ours(chip), unfreeze }
}

/// True when some erase or program of the area, anywhere, is allowed.
fn any_write(area: Area, grant: Grant) -> bool {
    let spec = spec(area);
    let mut at = 0;
    while at < spec.size {
        if erase_ok(area, at, spec.unit, grant)
            || program_ok(area, at, 4, grant)
            || program_ok(area, at, 1, grant)
            || erase_ok(area, 0, spec.size, grant)
        {
            return true;
        }
        at += spec.unit.min(image::PAGE);
    }
    false
}

fn all_read_only(chip: &Flash) -> bool {
    AREAS.iter().all(|&area| {
        [false, true].iter().all(|&unfreeze| !any_write(area, grant(chip, unfreeze)))
            && read_ok(area, 0, 4)
    })
}

#[test]
fn ours_with_the_record_the_areas_follow_the_rules() {
    let chip = Flash::erased().with_record();
    assert!(is_ours(&chip) && !all_read_only(&chip));
    let ours = grant(&chip, false);
    assert!(erase_ok(Area::App, 0, spec(Area::App).size, ours));
    assert!(erase_ok(Area::Boot, 0, spec(Area::Boot).size, ours));
    assert!(
        erase_ok(Area::Drive, 0x1000, 0x2000, ours) && !erase_ok(Area::Drive, 0x800, 0x1000, ours)
    );
    assert!(erase_ok(Area::FpgaA, image::BLOCK, 2 * image::BLOCK, ours));
}

#[test]
fn ours_without_a_record_after_a_cut_app_write_the_marker_is_enough() {
    // the record page is erased first in an app write: no magic, an app that is not valid
    let chip = Flash::erased().with_marker();
    assert_eq!(chip.word(RECORD), u32::MAX);
    assert!(is_ours(&chip));
    let ours = grant(&chip, false);
    assert!(erase_ok(Area::App, 0, spec(Area::App).size, ours), "the repair of the app");
    assert!(program_ok(Area::App, 0, 4, ours));
    // a half marker is none
    let mut half = Flash::erased();
    half.set(BOOT_MARKER_AT, BOOT_MARKER[0]);
    assert!(!is_ours(&half) && all_read_only(&half));
}

#[test]
fn page_zero_with_the_two_app_vectors_and_a_valid_record_counts_by_the_record() {
    // the interim page 0 of the swap holds the app's stack pointer and reset vector; no marker
    let mut chip = Flash::erased().with_record();
    chip.set(FLASH_BASE, 0x2000_FF00);
    chip.set(FLASH_BASE + 4, APP_BASE + 0x145);
    assert_ne!(chip.word(BOOT_MARKER_AT), BOOT_MARKER[0]);
    assert!(is_ours(&chip));
    assert!(erase_ok(Area::Boot, 0, spec(Area::Boot).size, grant(&chip, false)));
}

/// The rows of a HELLO that may be written.
fn writable(table: &protocol::AreaTable) -> Vec<(protocol::Area, Access)> {
    let rows = table.iter();
    rows.filter(|row| row.access != Access::ReadOnly).map(|row| (row.area, row.access)).collect()
}

#[test]
fn unknown_flash_every_area_is_read_only() {
    // no marker, no record magic, and one bit away from a known original bootloader
    for at in [0, 0x40, ORIGINAL_CODE_BYTES as usize - 1] {
        let mut chip = Flash::erased();
        chip.0[..ORIGINAL_CODE_BYTES as usize].copy_from_slice(&original_bootloader());
        chip.0[at] ^= 1;
        assert!(!is_ours(&chip) && all_read_only(&chip));
        assert!(!erase_ok(Area::FpgaB, 0, image::BLOCK, grant(&chip, true)));
        assert!(!is_original(&mut WithCrc(chip, SoftUnit::new())), "{at:#x}");
    }
    assert!(!is_original(&mut WithCrc(Flash::erased(), SoftUnit::new())));
    assert_eq!(writable(&areas::table(false)), []);
}

#[test]
fn original_flash_only_boot_is_writable() {
    let mut chip = Flash::erased();
    chip.0[..ORIGINAL_CODE_BYTES as usize].copy_from_slice(&original_bootloader());
    assert!(!is_ours(&chip) && all_read_only(&chip), "no area by the rules of our layout");
    assert!(is_original(&mut WithCrc(chip, SoftUnit::new())));
    assert_eq!(writable(&areas::original_table()), [(protocol::Area::Boot, Access::Whole)]);
}

#[test]
fn erased_flash_is_not_ours() {
    let chip = Flash::erased();
    assert!(!is_ours(&chip) && all_read_only(&chip));
}

#[test]
fn status_cal_opt_and_gap_are_never_writable() {
    for chip in [Flash::erased().with_record().with_marker()] {
        for unfreeze in [false, true] {
            for area in [Area::Status, Area::Cal, Area::Opt, Area::Gap] {
                assert!(!any_write(area, grant(&chip, unfreeze)), "{area:?}");
            }
        }
    }
    // the jump record block, also by the app's own rule
    let ours = Grant { ours: true, unfreeze: true };
    let record_at = 0x0D_0000 - spec(Area::Gap).start;
    assert!(!erase_ok(Area::Gap, record_at, image::BLOCK, ours));
    assert!(!program_ok(Area::Gap, record_at, 1, ours));
}

#[test]
fn fpga_b_needs_the_unfreeze_flag_and_the_whole_gap_is_between() {
    let ours = Grant { ours: true, unfreeze: false };
    let b = spec(Area::FpgaB);
    assert_eq!((b.start, b.start + b.size), (image::SLOT_B, image::SPI1_SIZE));
    assert!(
        !erase_ok(Area::FpgaB, 0, b.size, ours) && !program_ok(Area::FpgaB, 0, image::PAGE, ours)
    );
    let free = Grant { unfreeze: true, ..ours };
    assert!(
        erase_ok(Area::FpgaB, 0, b.size, free) && program_ok(Area::FpgaB, 0, image::PAGE, free)
    );
    assert!(!program_ok(Area::FpgaB, 0, image::PAGE + 1, free), "one page per command");
    assert_eq!(spec(Area::FpgaA).start + spec(Area::FpgaA).size, spec(Area::Gap).start);
    assert_eq!(spec(Area::Gap).start + spec(Area::Gap).size, b.start);
    assert!(erase_ok(Area::FpgaA, 0, spec(Area::FpgaA).size, ours));
}

#[test]
fn whole_only_areas_refuse_a_part() {
    let ours = Grant { ours: true, unfreeze: false };
    for area in [Area::Boot, Area::App] {
        let size = spec(area).size;
        assert!(erase_ok(area, 0, size, ours));
        assert!(!erase_ok(area, 0, size - PAGE, ours) && !erase_ok(area, PAGE, size - PAGE, ours));
        assert!(!erase_ok(area, 1, size, ours) && !erase_ok(area, 0, size + PAGE, ours));
    }
}

#[test]
fn units_and_sizes_are_those_of_the_flash_and_the_app() {
    assert_eq!(spec(Area::FpgaA).unit, image::BLOCK);
    assert_eq!(spec(Area::Boot).start + spec(Area::Boot).size, APP_BASE);
    assert_eq!(spec(Area::Status).start, STATUS_PAGE);
    assert_eq!(spec(Area::Cal).start..spec(Area::Cal).start + spec(Area::Cal).size, CALIBRATION);
    // a program command of the drive stays in one page
    let ours = Grant { ours: true, unfreeze: false };
    assert!(
        program_ok(Area::Drive, 0xF0, 0x10, ours) && !program_ok(Area::Drive, 0xF0, 0x11, ours)
    );
    // reads: whole words of the internal flash, bytes elsewhere
    assert!(read_ok(Area::Cal, 0, 4) && !read_ok(Area::Cal, 2, 4) && read_ok(Area::Drive, 3, 5));
    assert!(read_ok(Area::Opt, 0x2C, 4) && !read_ok(Area::Opt, 0x2C, 8));
}

#[test]
fn the_marker_is_where_the_image_puts_it() {
    assert_eq!(BOOT_MARKER_AT, FLASH_BASE + 0x40, "behind the 16 vector words");
    assert_eq!(BOOT_MARKER.map(u32::to_le_bytes).concat(), b"REOWBOOT");
}

#[test]
fn the_multiboot_bit_tells_an_own_image_from_the_factory_image() {
    // the configuration words of the two images differ in the settings and in the trigger bit
    let head = |settings: [u8; 4]| {
        let mut head = [0xFF; HEADER_BYTES];
        head[0x20..0x24].copy_from_slice(&[0xCC, 0x55, 0xAA, 0x33]);
        head[0x38..0x3C].copy_from_slice(&[0xC3, 0, 0, 6]);
        head[0x3C..].copy_from_slice(&settings);
        head
    };
    let own = head([0xD2, 0xB0, 0x4B, 0xB1]);
    assert!(is_own_image(&own));
    assert!(!is_own_image(&head([0xD4, 0xB0, 0x4B, 0xB0])), "factory");
    assert!(!is_own_image(&[0xFF; HEADER_BYTES]) && !is_own_image(&[0; HEADER_BYTES]));
    for at in (0x20..0x24).chain(0x38..0x3C) {
        let mut bad = own;
        bad[at] ^= 0x10;
        assert!(!is_own_image(&bad), "byte {at:#x}");
    }
}
