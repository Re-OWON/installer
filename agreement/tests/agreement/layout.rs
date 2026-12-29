//! `ramloader::layout` against `boot::layout` (the map of the internal flash and the RAM) and the
//! chip drivers (the units of the drive and of the FPGA flash), `ramloader::bootwrite` against the
//! stack pointer check of `boot::app`.

use crate::common::addresses;
use boot::layout as owner;
use ramloader::layout as copy;

#[test]
fn layout_constants_are_those_of_the_bootloader() {
    assert_eq!(copy::FLASH_BASE, owner::FLASH_BASE);
    assert_eq!(copy::APP_BASE, owner::APP_BASE);
    assert_eq!(copy::APP_END, owner::APP_END);
    assert_eq!(copy::RECORD, owner::RECORD);
    assert_eq!(copy::APP_MAX, owner::APP_MAX);
    assert_eq!(copy::CALIBRATION, owner::CALIBRATION);
    assert_eq!(copy::RAM_START, owner::RAM_START);
    assert_eq!(copy::RAM_END, owner::RAM_END);
}

#[test]
fn stack_pointer_form_is_that_of_the_app_check() {
    for sp in addresses().into_iter().chain([0x2000_8000, 0x2000_FFFC, 0x2001_0000, 0x2001_0004]) {
        let taken = boot::app::vectors_ok(sp, owner::APP_BASE + 9, 100);
        assert_eq!(ramloader::bootwrite::stack_pointer_ok(sp), taken, "{sp:#x}");
    }
}

#[test]
fn drive_units_and_the_fpga_unit_are_those_of_the_chip_drivers() {
    use drivers::drive_flash;
    let drive = copy::spec(copy::Area::Drive);
    assert_eq!(drive.unit as usize, drive_flash::SECTOR_SIZE);
    assert_eq!(drive.size, drive_flash::CAPACITY);
    assert_eq!(copy::PROGRAM_PAGE as usize, drive_flash::PAGE_SIZE);
    assert_eq!(copy::spec(copy::Area::FpgaA).unit, fpgamap::image::BLOCK);
    // a program command of the drive stays in one page; reads are whole words in the flash
    let ours = copy::Grant { ours: true, unfreeze: false };
    assert!(
        copy::program_ok(copy::Area::Drive, 0xF0, 0x10, ours)
            && !copy::program_ok(copy::Area::Drive, 0xF0, 0x11, ours)
    );
    assert!(copy::read_ok(copy::Area::Cal, 0, 4) && !copy::read_ok(copy::Area::Cal, 2, 4));
    assert!(copy::read_ok(copy::Area::Drive, 3, 5));
}
