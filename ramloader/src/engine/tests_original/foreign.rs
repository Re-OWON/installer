//! An image that is in the flash already, sent to a unit whose layout is not ours: its WRITE passes
//! and does no flash operation, and it opens no later stream that writes.

use super::boot::{Backup, behind_the_app, below_the_app, original_boot, send};
use super::*;
use crate::engine::tests::fpga_image;
use crate::formats::{Layout, ORIGINAL_CODE_BYTES};
use crate::protocol::{AreaSet, UNFREEZE};
use crate::tests_layout::{original_bootloader, with_code_crc};

/// A bootloader nobody here knows: vectors that start it, no marker of ours, no known CRC.
fn unknown_bootloader() -> Bytes {
    let mut code = original_bootloader();
    code[0x200] ^= 1;
    code
}

/// A loader with a proven backup over a unit that never held anything of ours: `low` at the flash
/// base, and the rest of the flash as `backup` has it.
fn foreign(low: &[u8], backup: &Backup) -> Loader {
    let mut device = Fake::new();
    device.set_up_erased(FLASH_BASE);
    device.set_up_bytes(Space::Internal, FLASH_BASE, low).unwrap();
    device.set_up_bytes(Space::Internal, ORIGINAL_APP_BASE, &backup.app).unwrap();
    device.set_up_bytes(Space::Spi1, slot(Area::FpgaA), &backup.fpga).unwrap();
    let mut eng = Engine::new(device.persisted(), LOADER_IMAGE, Box::leak(Box::default()));
    prove(&mut eng);
    eng
}

fn slot(area: Area) -> u32 {
    crate::areas::geometry(area).start
}

fn plain(area: Area, flags: u8, data: &[u8]) -> Sent<'_> {
    Sent { area, flags, start: 0, data, crc: zlib(data) }
}

/// Every stream that would change something, and BOOT, is refused as it is without the equal ones.
fn nothing_can_be_written(eng: &mut Loader, backup: &Backup) {
    let read_only = Err((Reason::ReadOnly, 0));
    let app = original_app(PAGE, 9);
    let own_app = app_image(PAGE);
    let mut own_fpga = fpga_image(crate::engine::WINDOW as u32);
    own_fpga[0x200] ^= 1;
    let files = pattern(layout::DRIVE_SECTOR);
    let mut boot = backup.boot.clone();
    boot[0xC000] ^= 1;
    for (what, sent) in [
        ("original app", Sent::original_app(&app)),
        ("app", plain(Area::App, 0, &own_app)),
        ("slot A", plain(Area::FpgaA, 0, &own_fpga)),
        ("original slot A", plain(Area::FpgaA, ORIGINAL, &own_fpga)),
        ("slot B", plain(Area::FpgaB, UNFREEZE, &own_fpga)),
        ("drive", plain(Area::Drive, 0, &files)),
        ("original bootloader", original_boot(&boot)),
    ] {
        assert_eq!(sent.check_and_write(eng), read_only, "{what}");
    }
    assert!(eng.device_mut().ops.is_empty());
    assert_eq!(eng.unfinished, AreaSet::new());
}

/// The images of the areas that have a mark, each equal: APP needs our record and DRIVE has no
/// mark, so those two stay refused (`nothing_can_be_written` sends them too).
#[test]
fn an_equal_image_on_a_layout_that_is_not_ours_does_no_operation_and_opens_no_write() {
    let backup = Backup::new();
    let own_fpga = fpga_image(crate::engine::WINDOW as u32 + 100);
    let [fpga, app, _] = backup.streams();
    for (what, sent, own_slot) in [
        ("original slot A", fpga, None),
        ("original app", app, None),
        ("slot A", plain(Area::FpgaA, 0, &own_fpga), Some(Area::FpgaA)),
        ("slot B", plain(Area::FpgaB, UNFREEZE, &own_fpga), Some(Area::FpgaB)),
    ] {
        for low in [unknown_bootloader(), original_bootloader()] {
            let mut eng = foreign(&low, &backup);
            if let Some(area) = own_slot {
                let unit = eng.device_mut();
                unit.erase(Space::Spi1, slot(area)).unwrap();
                unit.set_up_bytes(Space::Spi1, slot(area), &own_fpga).unwrap();
                unit.ops.clear();
            }
            assert_eq!(sent.check_and_write(&mut eng), Ok(Stage::Done), "{what}");
            assert!(eng.device_mut().ops.is_empty(), "{what}");
            // its CHECK is used up
            assert_eq!(sent.all(&mut eng, true), Err((Reason::NotChecked, 0)), "{what}");
            nothing_can_be_written(&mut eng, &backup);
        }
    }
}

/// The bytes are there, the mark is not: no record of ours names the app, the drive has none.
#[test]
fn equal_bytes_without_a_mark_are_read_only_on_a_layout_that_is_not_ours() {
    let backup = Backup::new();
    let own_app = app_image(PAGE);
    let files = pattern(layout::DRIVE_SECTOR);
    let mut eng = foreign(&unknown_bootloader()[..PAGE as usize], &backup);
    eng.device_mut().set_up_bytes(Space::Internal, APP_BASE, &own_app).unwrap();
    eng.device_mut().set_up_bytes(Space::Spi0, 0, &files).unwrap();
    eng.device_mut().ops.clear();
    for sent in [plain(Area::App, 0, &own_app), plain(Area::Drive, 0, &files)] {
        assert_eq!(sent.check_and_write(&mut eng), Err((Reason::ReadOnly, 0)));
    }
    nothing_can_be_written(&mut eng, &backup);
}

/// All three streams of a unit that never left its original firmware: nothing to do.
#[test]
fn the_whole_backup_is_equal_on_a_unit_with_its_original_firmware() {
    let backup = Backup::new();
    let mut eng = foreign(&backup.boot, &backup);
    assert_eq!(send(&mut eng, &backup.streams()), Ok(Stage::Done));
    assert!(eng.device_mut().ops.is_empty());
    nothing_can_be_written(&mut eng, &backup);
}

/// A bootloader that is not ours stays, also behind an equal original app: a loader that wrote no
/// part of the way back does not replace it.
#[test]
fn a_bootloader_that_is_not_ours_is_not_replaced_behind_an_equal_original_app() {
    let backup = Backup::new();
    for low in [unknown_bootloader(), original_bootloader()] {
        let mut eng = foreign(&low, &backup);
        let before = below_the_app(&mut eng);
        assert_eq!(send(&mut eng, &backup.streams()), Err((Reason::ReadOnly, 0)));
        assert_eq!(below_the_app(&mut eng), before);
        assert!(eng.device_mut().ops.is_empty());
    }
}

/// A unit with either known bootloader can be installed and get that bootloader back; with a third
/// one it is only read, and that one is not written back.
#[test]
fn both_known_bootloaders_are_taken_and_a_third_one_is_not() {
    for (crc, known) in [(0xD859_BAE6, true), (0xDD12_52DB, true), (0xD859_BAE7, false)] {
        let mut backup = Backup::new();
        let end = ORIGINAL_CODE_BYTES as usize;
        let code = with_code_crc(backup.boot[..end - 4].to_vec(), crc);
        backup.boot[..end].copy_from_slice(&code);
        let found = foreign(&backup.boot, &backup).found_layout();
        assert_eq!(found, if known { Layout::Original } else { Layout::Unknown }, "{crc:#x}");
        let mut eng = behind_the_app(&backup);
        let before = below_the_app(&mut eng);
        let answer = original_boot(&backup.boot).check_and_write(&mut eng);
        assert_eq!(answer, if known { Ok(Stage::Done) } else { Err((Reason::CrcMismatch, crc)) });
        assert!(below_the_app(&mut eng) == if known { backup.boot } else { before }, "{crc:#x}");
    }
}
