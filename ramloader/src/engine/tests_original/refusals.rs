//! The refusals the three streams of the way back share, each on every stream: the gate of a
//! WRITE, the CHECK it belongs to, the pieces, the two CRCs, and the flash faults up to the mark.

use super::boot::{Backup, original_boot, send};
use super::*;
use crate::areas;
use crate::engine::{TRIES, WINDOW};
use crate::fpga_image::{HELD_AT, HELD_LEN};

const DONE: Answer = Ok(Stage::Done);

/// A unit of ours with the streams before `nr` written, in the loader that wrote them.
fn before(backup: &Backup, nr: usize) -> Loader {
    let mut eng = ours();
    send(&mut eng, &backup.streams()[..nr]).unwrap();
    eng.device_mut().ops.clear();
    eng
}

fn no_ops(eng: &mut Loader) -> bool {
    eng.device_mut().ops.is_empty()
}

#[test]
fn each_stream_needs_the_battery_the_proof_a_live_chip_and_a_quiet_bus() {
    type Switch = fn(&mut Loader);
    let good: Switch = |eng| {
        let unit = eng.device_mut();
        (unit.battery_mv, unit.chip_id, unit.spi1_quiet) = (Some(4000), 1, true);
        eng.proof_ok = true;
    };
    let cases: [(&str, Switch, (Reason, u32)); 5] = [
        ("battery low", |eng| eng.device_mut().battery_mv = Some(3000), (Reason::BatteryLow, 3000)),
        ("no reading", |eng| eng.device_mut().battery_mv = None, (Reason::BatteryLow, 0)),
        ("no proof", |eng| eng.proof_ok = false, (Reason::NotReady, 0)),
        ("dead chip", |eng| eng.device_mut().chip_id = 0, (Reason::FlashFault, 0)),
        ("loud bus", |eng| eng.device_mut().spi1_quiet = false, (Reason::BusBusy, 0)),
    ];
    let backup = Backup::new();
    for (nr, sent) in backup.streams().into_iter().enumerate() {
        let mut eng = before(&backup, nr);
        sent.check(&mut eng).unwrap();
        for (what, bad, refusal) in cases {
            bad(&mut eng);
            assert_eq!(sent.all(&mut eng, true), Err(refusal), "stream {nr}: {what}");
            assert!(no_ops(&mut eng), "stream {nr}: {what}");
            good(&mut eng);
        }
        // a refused WRITE uses no CHECK up
        assert_eq!(sent.all(&mut eng, true), DONE, "stream {nr}");
    }
}

/// The app and the bootloader lie in the internal flash: the way back does not stop between them
/// over a flash chip that neither is written to.
#[test]
fn only_the_original_fpga_image_asks_a_flash_chip_and_only_its_own() {
    let backup = Backup::new();
    for (nr, sent) in backup.streams().into_iter().enumerate() {
        let mut eng = before(&backup, nr);
        sent.check(&mut eng).unwrap();
        eng.device_mut().jedec_drive = [0xFF; 3];
        eng.device_mut().jedec_fpga = [0xFF; 3];
        if sent.area == Area::FpgaA {
            assert_eq!(sent.all(&mut eng, true), Err((Reason::FlashFault, 0xF0FF_FFFF)));
            assert!(no_ops(&mut eng));
            eng.device_mut().jedec_fpga = Fake::new().jedec_fpga;
        }
        assert_eq!(sent.all(&mut eng, true), DONE, "stream {nr}");
    }
}

/// The CHECK must be of the same area, length and CRC. (The start of each stream is fixed.) Of the
/// three only slot A shares its start with another area of the original firmware.
#[test]
fn each_stream_needs_its_own_check() {
    let backup = Backup::new();
    let not_checked = Err((Reason::NotChecked, 0));
    for (nr, sent) in backup.streams().into_iter().enumerate() {
        let mut eng = before(&backup, nr);
        assert_eq!(sent.all(&mut eng, true), not_checked, "stream {nr}: none");
        sent.check(&mut eng).unwrap();
        let other = Sent { crc: sent.crc ^ 1, ..sent };
        assert_eq!(other.all(&mut eng, true), not_checked, "stream {nr}: CRC");
        if sent.area != Area::Boot {
            let shorter = Sent { data: &sent.data[..sent.data.len() - 4], ..sent };
            assert_eq!(shorter.all(&mut eng, true), not_checked, "stream {nr}: length");
        }
        assert!(no_ops(&mut eng), "stream {nr}");
        assert_eq!(sent.all(&mut eng, true), DONE, "stream {nr}");
        assert_eq!(sent.all(&mut eng, true), not_checked, "stream {nr}: used up");
    }
    // the bytes of the bootloader checked as an image of slot A
    let mut eng = before(&backup, 2);
    let boot = original_boot(&backup.boot);
    assert_eq!(Sent { area: Area::FpgaA, ..boot }.check(&mut eng), DONE);
    assert_eq!(boot.all(&mut eng, true), not_checked);
    // and the other way round
    boot.check(&mut eng).unwrap();
    assert_eq!(Sent { area: Area::FpgaA, ..boot }.all(&mut eng, true), not_checked);
    assert!(no_ops(&mut eng));
}

#[test]
fn each_piece_continues_its_stream_or_is_a_bad_offset() {
    let backup = Backup::new();
    for (nr, sent) in backup.streams().into_iter().enumerate() {
        let mut eng = before(&backup, nr);
        for writing in [false, true] {
            let next = sent.piece(&mut eng, writing, 0).unwrap();
            let refused = Err((Reason::BadOffset, next));
            let at = next as usize;
            let area = if sent.area == Area::App { Area::Boot } else { Area::App };
            for (what, piece, offset) in [
                ("skipped bytes", sent, at + 4),
                ("bytes again", sent, at - 4),
                ("area", Sent { area, ..sent }, at),
                ("flag", Sent { flags: 0, ..sent }, at),
                ("start", Sent { start: sent.start + PAGE, ..sent }, at),
                ("length", Sent { data: &sent.data[..sent.data.len() - 4], ..sent }, at),
                ("CRC", Sent { crc: sent.crc ^ 1, ..sent }, at),
            ] {
                let tag = std::format!("stream {nr} writing {writing}: {what}");
                assert_eq!(piece.piece(&mut eng, writing, offset), refused, "{tag}");
            }
            // a WRITE piece in a CHECK, a CHECK piece in a WRITE
            let other_kind = sent.piece(&mut eng, !writing, at);
            assert_eq!(other_kind, Err((Reason::WrongPhase, 0)), "stream {nr} writing {writing}");
            let mut offset = at;
            while offset < sent.data.len() {
                offset = sent.piece(&mut eng, writing, offset).unwrap() as usize;
            }
        }
    }
}

#[test]
fn a_crc_other_than_stated_is_a_mismatch_at_the_check_of_each_stream() {
    let backup = Backup::new();
    for (nr, sent) in backup.streams().into_iter().enumerate() {
        let mut eng = before(&backup, nr);
        let wrong = Sent { crc: sent.crc ^ 1, ..sent };
        assert_eq!(wrong.check(&mut eng), Err((Reason::CrcMismatch, sent.crc)), "stream {nr}");
        assert_eq!(wrong.all(&mut eng, true), Err((Reason::NotChecked, 0)), "stream {nr}");
        assert!(no_ops(&mut eng), "stream {nr}");
    }
}

/// The first window of a WRITE that differs from the CHECK ends it before any operation.
#[test]
fn bytes_other_than_checked_are_a_mismatch_before_the_first_operation_of_each_stream() {
    let backup = Backup::new();
    for (nr, sent) in backup.streams().into_iter().enumerate() {
        let mut eng = before(&backup, nr);
        sent.check(&mut eng).unwrap();
        let mut data = sent.data.to_vec();
        data[100] ^= 1;
        let other = Sent { data: &data, ..sent };
        assert_eq!(other.all(&mut eng, true), Err((Reason::CrcMismatch, 0)), "stream {nr}");
        assert!(no_ops(&mut eng), "stream {nr}");
    }
}

/// A word that did not land and that nothing compares at once: the read-back finds it, the mark
/// stays away and the area unfinished, and the same stream ends whole once the fault is gone.
#[test]
fn a_read_back_that_differs_writes_no_mark_of_any_stream() {
    let backup = Backup::new();
    let slot = areas::geometry(Area::FpgaA).start;
    for (nr, bad) in
        [slot + 256, ORIGINAL_APP_BASE + 16, FLASH_BASE + 0x8800].into_iter().enumerate()
    {
        let sent = backup.streams()[nr];
        let mut eng = before(&backup, nr);
        eng.device_mut().corrupt_addr = Some(bad);
        let answer = sent.check_and_write(&mut eng);
        assert!(matches!(answer, Err((Reason::CrcMismatch, _))), "stream {nr}: {answer:?}");
        assert!(eng.unfinished.contains(sent.area), "stream {nr}");
        match sent.area {
            Area::FpgaA => {
                let mut held = [0; HELD_LEN];
                eng.device_mut().read(Space::Spi1, slot + HELD_AT as u32, &mut held).unwrap();
                assert_eq!(held, [0xFF; HELD_LEN]);
            }
            Area::App => assert_eq!(internal(&mut eng, ORIGINAL_APP_BASE, 8), [0xFF; 8]),
            _ => assert_ne!(internal(&mut eng, FLASH_BASE, 0x800), backup.boot[..0x800]),
        }
        eng.device_mut().corrupt_addr = None;
        assert_eq!(sent.check_and_write(&mut eng), DONE, "stream {nr}");
        assert!(!eng.unfinished.contains(sent.area), "stream {nr}");
    }
}

/// The erase of the old mark, the erase of a page behind it and the words of the new mark.
#[test]
fn a_flash_that_does_not_take_the_first_erase_a_page_or_the_mark_is_a_flash_fault() {
    let backup = Backup::new();
    let slot = areas::geometry(Area::FpgaA).start;
    let held = slot + HELD_AT as u32;
    let (erase, program) = (true, false);
    for (nr, erases, bad, detail) in [
        (0, erase, slot, slot),
        (0, program, held, held),
        (1, erase, layout::RECORD_PAGE, layout::RECORD_PAGE),
        (1, erase, ORIGINAL_APP_BASE, ORIGINAL_APP_BASE),
        (1, program, ORIGINAL_APP_BASE, ORIGINAL_APP_BASE),
        (1, program, ORIGINAL_APP_BASE + 4, ORIGINAL_APP_BASE),
        // the start code goes through `swap`, which names no address
        (2, erase, FLASH_BASE, 0),
        (2, erase, FLASH_BASE + PAGE, FLASH_BASE + PAGE),
        (2, erase, FLASH_BASE + 0x8800, FLASH_BASE + 0x8800),
        (2, program, FLASH_BASE + 0x100, FLASH_BASE),
    ] {
        let tag = std::format!("stream {nr} erase {erases} at {bad:#x}");
        let sent = backup.streams()[nr];
        let mut eng = before(&backup, nr);
        sent.check(&mut eng).unwrap();
        let calls = eng.device_mut().erase_calls;
        if erases {
            eng.device_mut().fail_erase_addr = Some(bad);
        } else {
            eng.device_mut().corrupt_addr = Some(bad);
        }
        assert_eq!(sent.all(&mut eng, true), Err((Reason::FlashFault, detail)), "{tag}");
        assert!(eng.unfinished.contains(sent.area), "{tag}");
        if erases {
            assert!(eng.device_mut().erase_calls - calls >= u32::from(TRIES), "{tag}");
        }
        (eng.device_mut().fail_erase_addr, eng.device_mut().corrupt_addr) = (None, None);
        assert_eq!(sent.check_and_write(&mut eng), DONE, "{tag}");
    }
}

/// A program the chip reports as failed is tried `TRIES` times and named by its own address, not
/// found by a later read-back: a word of the image, of the mark and of the sign.
#[test]
fn a_program_that_fails_is_tried_again_and_a_flash_fault_at_its_address() {
    let backup = Backup::new();
    let slot = areas::geometry(Area::FpgaA).start;
    for (nr, bad) in [
        (0, slot + 256),
        (0, slot),
        (1, ORIGINAL_APP_BASE + 16),
        (1, ORIGINAL_APP_BASE + 4),
        (2, APP_BASE + 8),
        (2, FLASH_BASE + 0x8800),
    ] {
        let tag = std::format!("stream {nr} at {bad:#x}");
        let sent = backup.streams()[nr];
        let mut eng = before(&backup, nr);
        sent.check(&mut eng).unwrap();
        eng.device_mut().fail_program_addr = Some(bad);
        let calls = eng.device_mut().program_calls;
        assert_eq!(sent.all(&mut eng, true), Err((Reason::FlashFault, bad)), "{tag}");
        assert!(eng.unfinished.contains(sent.area), "{tag}");
        let landed = eng.device_mut().ops.iter().filter(|op| op.kind == OpKind::Program).count();
        let failed = eng.device_mut().program_calls - calls - landed as u32;
        assert_eq!(failed, u32::from(TRIES), "{tag}");
        eng.device_mut().fail_program_addr = None;
        assert_eq!(sent.check_and_write(&mut eng), DONE, "{tag}");
    }
}

#[test]
fn a_flash_that_cannot_be_read_is_a_flash_fault_at_the_check_of_each_stream() {
    let backup = Backup::new();
    for (nr, sent) in backup.streams().into_iter().enumerate() {
        let geo = areas::geometry(sent.area);
        let mut eng = before(&backup, nr);
        let at = geo.start + sent.start;
        eng.device_mut().fail_read = Some((geo.space, at));
        assert_eq!(sent.check(&mut eng), Err((Reason::FlashFault, at)), "stream {nr}");
    }
}

/// Slot A of the original firmware takes its area from the first byte on, a header at least.
#[test]
fn an_original_fpga_image_off_its_slot_is_out_of_range() {
    let size = areas::geometry(Area::FpgaA).size as usize;
    let img = pattern(size as u32 + 4);
    let whole = Sent { area: Area::FpgaA, flags: ORIGINAL, start: 0, data: &img[..size], crc: 0 };
    let mut eng = before(&Backup::new(), 0);
    assert_eq!(whole.piece(&mut eng, false, 0), Ok(DATA_MAX as u32));
    for (what, sent) in [
        ("start", Sent { start: WINDOW as u32, data: &img[..WINDOW], ..whole }),
        ("too long", Sent { data: &img, ..whole }),
        ("no header", Sent { data: &img[..31], ..whole }),
    ] {
        assert_eq!(sent.check(&mut eng), Err((Reason::OutOfRange, 0)), "{what}");
    }
}

/// A page 0 a cut left erased starts nothing: the record of our app says the layout is ours, and
/// the app stays until a bootloader stands before it.
#[test]
fn the_original_app_is_not_written_behind_an_erased_page_0() {
    let mut eng = ours();
    eng.device_mut().set_up_erased(FLASH_BASE);
    let mut eng = restarted(&mut eng);
    let img = original_app(PAGE, 0);
    let sent = Sent::original_app(&img);
    assert_eq!(sent.check_and_write(&mut eng), Err((Reason::NotReady, 0)));
    assert!(no_ops(&mut eng) && eng.device_mut().app_valid().is_some());
}
