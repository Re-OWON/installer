//! The last stream of the way back: the original bootloader as a flagged BOOT stream behind a
//! whole original app. A power cut at every flash operation with the three streams sent again,
//! faults, and each refusal: the range, the CRC of the code, the flag, the order.

use super::*;
use crate::formats::ORIGINAL_CODE_BYTES;
use crate::swap;
use crate::tests_layout::with_original_crc;

/// Bytes of the original layout below its app.
pub(super) const LEN: usize = (ORIGINAL_APP_BASE - FLASH_BASE) as usize;
/// A word of page 0 behind the start code: only the final page 0 programs it.
const PAGE_0_WORD: usize = 0x100;

/// The three parts of a unit's backup: the image of FPGA slot A, the app, and all below the app.
pub(super) struct Backup {
    pub(super) fpga: Bytes,
    pub(super) app: Bytes,
    pub(super) boot: Bytes,
}

impl Backup {
    /// The bootloader has the known CRC over its code and few words a page, so a test can cut
    /// every operation; behind its code lie bytes, as the backups of the units hold them.
    pub(super) fn new() -> Backup {
        let mut code = std::vec![0xFFu8; ORIGINAL_CODE_BYTES as usize - 4];
        code[PAGE_0_WORD..PAGE_0_WORD + 4].copy_from_slice(&[1, 2, 3, 4]);
        for page in 1..code.len() / PAGE as usize {
            code[page * PAGE as usize + 8] = page as u8;
        }
        let mut boot = with_original_crc(code);
        boot.resize(LEN, 0xFF);
        boot[0x8800..0x8804].copy_from_slice(&[5, 6, 7, 8]);
        boot[0xB800..0xB804].copy_from_slice(&[9, 10, 11, 12]);
        Backup {
            fpga: pattern(super::super::WINDOW as u32 + 100),
            app: original_app(PAGE, 3),
            boot,
        }
    }

    /// The streams in the order the host sends them.
    pub(super) fn streams(&self) -> [Sent<'_>; 3] {
        let fpga = &self.fpga;
        [
            Sent { area: Area::FpgaA, flags: ORIGINAL, start: 0, data: fpga, crc: zlib(fpga) },
            Sent::original_app(&self.app),
            original_boot(&self.boot),
        ]
    }
}

pub(super) fn original_boot(data: &[u8]) -> Sent<'_> {
    Sent { area: Area::Boot, flags: ORIGINAL, start: 0, data, crc: zlib(data) }
}

/// Each stream checked and written, in the order given.
pub(super) fn send(eng: &mut Loader, streams: &[Sent<'_>]) -> Answer {
    streams.iter().try_for_each(|sent| sent.check_and_write(eng).map(|_| ())).map(|()| Stage::Done)
}

/// A unit of ours with the first two streams written, in the loader that wrote them.
pub(super) fn behind_the_app(backup: &Backup) -> Loader {
    let mut eng = ours();
    send(&mut eng, &backup.streams()[..2]).unwrap();
    eng
}

pub(super) fn below_the_app(eng: &mut Loader) -> Bytes {
    internal(eng, FLASH_BASE, LEN)
}

/// Page 0 is the start code of the original app, and that app has its vectors.
fn start_code(eng: &mut Loader) -> bool {
    let chip = &**eng.device_mut();
    app_start::page_0(chip).is_some_and(|start| swap::page_0_starts(chip, &start))
}

/// What a reset starts, by the bytes in the flash alone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Starts {
    OurBootloader,
    Nothing,
    OriginalApp,
    OriginalBootloader,
}

fn starts(eng: &mut Loader, ours: &[u8], backup: &Backup) -> Starts {
    let low = below_the_app(eng);
    if low == backup.boot {
        Starts::OriginalBootloader
    } else if low[..ours.len()] == *ours {
        Starts::OurBootloader
    } else if start_code(eng) && holds(eng, &backup.app) {
        Starts::OriginalApp
    } else {
        Starts::Nothing
    }
}

#[test]
fn the_original_bootloader_is_written_behind_its_app_with_page_0_last() {
    let backup = Backup::new();
    let mut eng = behind_the_app(&backup);
    assert_eq!(send(&mut eng, &backup.streams()[2..]), Ok(Stage::Done));
    assert_eq!(below_the_app(&mut eng), backup.boot);
    assert!(holds(&mut eng, &backup.app));
    // a loader started on the unit finds all three there and writes nothing
    let mut again = restarted(&mut eng);
    assert_eq!(send(&mut again, &backup.streams()), Ok(Stage::Done));
    assert!(again.device_mut().ops.is_empty());
}

/// The host is gone in the middle of the stream: from the first erase on the loader stays on, also
/// for a new session, until the same stream ends whole.
#[test]
fn a_cut_original_bootloader_stream_keeps_the_unit_on_until_it_is_finished() {
    let backup = Backup::new();
    let mut eng = behind_the_app(&backup);
    let boot = original_boot(&backup.boot);
    boot.check(&mut eng).unwrap();
    assert!(eng.may_switch_off_idle(), "a CHECK writes nothing");
    eng.device_mut().ops.clear();
    for offset in (0..LEN / 2).step_by(DATA_MAX) {
        boot.piece(&mut eng, true, offset).unwrap();
        let begun = !eng.device_mut().ops.is_empty();
        assert_eq!(eng.may_switch_off_idle(), !begun, "{offset:#x}");
    }
    assert!(!eng.may_switch_off_idle(), "cut in the middle");
    assert!(matches!(eng.handle(Request::Hello { protocol: 1 }), Reply::Hello(_)));
    assert!(!eng.may_switch_off_idle(), "a new session");
    prove(&mut eng);
    assert_eq!(send(&mut eng, &backup.streams()), Ok(Stage::Done));
    assert_eq!(below_the_app(&mut eng), backup.boot);
    assert!(eng.may_switch_off_idle(), "finished");
}

/// Our bootloader, the original app or the original bootloader starts after a cut, except in the
/// two writes of page 0; the three streams sent to a loader started after the cut end whole.
#[test]
fn a_cut_at_every_operation_leaves_a_unit_that_starts_outside_the_two_writes_of_page_0() {
    let backup = Backup::new();
    let streams = backup.streams();
    let mut before = behind_the_app(&backup);
    let ours = internal(&mut before, FLASH_BASE, (APP_BASE - FLASH_BASE) as usize);
    let mut whole = restarted(&mut before);
    send(&mut whole, &streams).unwrap();
    let ops = whole.device_mut().ops.clone();
    assert!(ops.iter().all(|op| op.space == Space::Internal && op.addr < ORIGINAL_APP_BASE));
    let page_0: std::vec::Vec<usize> = (0..ops.len())
        .filter(|at| ops[*at].kind == OpKind::Erase && ops[*at].addr == FLASH_BASE)
        .collect();
    let [first, last] = page_0[..] else { panic!("page 0 is erased twice: {page_0:?}") };
    // the sign comes before: an erase and the words of the start code, outside the bootloader
    assert_eq!(first, 1 + app_start::WORDS);
    assert!(ops[..first].iter().all(|op| op.addr >= APP_BASE));
    // then the erase and one program per word of the start code, the reset vector last
    let interim_end = first + app_start::WORDS;
    assert_eq!((ops[interim_end].addr, ops[ops.len() - 1].addr), (FLASH_BASE + 4, FLASH_BASE + 4));
    // the two spans in which nothing starts, in flash operations: an erase of page 0 and its words
    assert_eq!((interim_end + 1 - first, ops.len() - last), (16, 4));
    let mut counts = [0; 4];
    for at in 0..ops.len() {
        for torn in [Torn::Before, Torn::Half, Torn::After] {
            let tag = std::format!("op {at} {torn:?} {:?}", ops[at]);
            let mut eng = restarted(&mut before);
            send(&mut eng, &streams[..2]).unwrap();
            streams[2].check(&mut eng).unwrap();
            assert!(eng.device_mut().ops.is_empty(), "{tag}");
            eng.device_mut().cut = Some((at, torn));
            let _ = streams[2].all(&mut eng, true);
            let mut cut = restarted(&mut eng);
            let half = torn == Torn::Half;
            // a cut after an operation is the one before the next
            let expected = match at + usize::from(torn == Torn::After) {
                done if done < first || (done == first && !half) => Starts::OurBootloader,
                done if done <= interim_end => Starts::Nothing,
                done if done < last || (done == last && !half) => Starts::OriginalApp,
                done if done < ops.len() => Starts::Nothing,
                _ => Starts::OriginalBootloader,
            };
            let found = starts(&mut cut, &ours, &backup);
            assert_eq!(found, expected, "{tag}");
            counts[found as usize] += 1;
            assert!(holds(&mut cut, &backup.app), "{tag}: the app");
            assert_eq!(send(&mut cut, &streams), Ok(Stage::Done), "{tag}: repeat");
            assert_eq!(below_the_app(&mut cut), backup.boot, "{tag}: repeat");
            assert!(holds(&mut cut, &backup.app), "{tag}: repeat, the app");
        }
    }
    assert!(counts.iter().all(|count| *count > 0), "{counts:?}");
}

/// A page that cannot be written stops the stream with the original app still starting, and the
/// same stream ends whole once the fault is gone: a page of the bootloader, a page of our app
/// area, and the final page 0, which gets the start code back.
#[test]
fn a_fault_at_any_page_keeps_the_original_app_starting_and_the_stream_works_again() {
    let backup = Backup::new();
    let boot = original_boot(&backup.boot);
    let faults: [fn(&mut Fake); 3] = [
        |unit| unit.fail_erase_addr = Some(FLASH_BASE + PAGE),
        |unit| unit.fail_erase_addr = Some(FLASH_BASE + 0x8800),
        |unit| unit.corrupt_addr = Some(FLASH_BASE + PAGE_0_WORD as u32),
    ];
    for (nr, fault) in faults.into_iter().enumerate() {
        let mut eng = behind_the_app(&backup);
        fault(eng.device_mut());
        let Err((Reason::FlashFault, _)) = boot.check_and_write(&mut eng) else {
            panic!("fault {nr}: no flash fault")
        };
        assert!(start_code(&mut eng) && holds(&mut eng, &backup.app), "fault {nr}");
        eng.device_mut().fail_erase_addr = None;
        eng.device_mut().corrupt_addr = None;
        assert_eq!(boot.check_and_write(&mut eng), Ok(Stage::Done), "fault {nr}");
        assert_eq!(below_the_app(&mut eng), backup.boot, "fault {nr}");
    }
}

#[test]
fn only_the_whole_range_below_the_original_app_is_taken() {
    let backup = Backup::new();
    let mut eng = behind_the_app(&backup);
    let mut longer = backup.boot.clone();
    longer.resize(LEN + PAGE as usize, 0xFF);
    for data in [&longer[..LEN - PAGE as usize], &longer[..ORIGINAL_CODE_BYTES as usize], &longer] {
        let len = data.len();
        assert_eq!(original_boot(data).check(&mut eng), Err((Reason::OutOfRange, 0)), "{len:#x}");
    }
    let moved = Sent { start: PAGE, ..original_boot(&backup.boot) };
    assert_eq!(moved.check(&mut eng), Err((Reason::OutOfRange, 0)));
}

#[test]
fn a_bootloader_whose_code_has_another_crc_is_a_mismatch_at_the_check() {
    let backup = Backup::new();
    let mut eng = behind_the_app(&backup);
    let before = below_the_app(&mut eng);
    for at in [9, ORIGINAL_CODE_BYTES as usize - 1] {
        let mut other = backup.boot.clone();
        other[at] ^= 1;
        // the stream is whole by the CRC the host states; its code is not the known one
        let sent = original_boot(&other);
        let code = zlib(&other[..ORIGINAL_CODE_BYTES as usize]);
        assert_eq!(sent.check(&mut eng), Err((Reason::CrcMismatch, code)), "{at:#x}");
        assert_eq!(sent.all(&mut eng, true), Err((Reason::NotChecked, 0)), "{at:#x}");
    }
    assert_eq!(below_the_app(&mut eng), before);
    // behind the code lie bytes of the unit: no CRC of the loader covers them
    let mut other = backup.boot.clone();
    other[ORIGINAL_CODE_BYTES as usize] ^= 1;
    assert_eq!(original_boot(&other).check_and_write(&mut eng), Ok(Stage::Done));
}

#[test]
fn a_bootloader_stream_without_the_flag_is_no_check_and_no_write() {
    let backup = Backup::new();
    let mut eng = behind_the_app(&backup);
    let before = below_the_app(&mut eng);
    let flagged = original_boot(&backup.boot);
    let plain = Sent { flags: 0, ..flagged };
    assert_eq!(plain.check(&mut eng), Err((Reason::NotReady, 0)));
    flagged.check(&mut eng).unwrap();
    assert_eq!(plain.all(&mut eng, true), Err((Reason::NotReady, 0)));
    // and no piece drops the flag
    flagged.check(&mut eng).unwrap();
    let next = flagged.piece(&mut eng, true, 0).unwrap();
    assert_eq!(plain.piece(&mut eng, true, next as usize), Err((Reason::BadOffset, next)));
    assert_eq!(
        internal(&mut eng, FLASH_BASE + PAGE, before.len() - PAGE as usize),
        before[PAGE as usize..]
    );
}

/// The order: the bootloader comes behind an original app this very loader wrote or found whole.
#[test]
fn the_original_bootloader_is_not_written_before_a_whole_original_app() {
    let backup = Backup::new();
    let [_, app, boot] = backup.streams();
    let refused = Err((Reason::NotReady, 0));
    // no original app
    let mut eng = ours();
    assert_eq!(boot.check_and_write(&mut eng), refused);
    assert!(eng.device_mut().ops.is_empty());
    // the app is there, but this loader has not seen its stream: sent again it costs nothing
    let mut eng = restarted(&mut behind_the_app(&backup));
    assert_eq!(boot.check_and_write(&mut eng), refused);
    assert_eq!(app.check_and_write(&mut eng), Ok(Stage::Done));
    assert!(eng.device_mut().ops.is_empty());
    assert_eq!(boot.check_and_write(&mut eng), Ok(Stage::Done));
    // an app of ours written since
    let mut eng = behind_the_app(&backup);
    let ours = app_image(PAGE);
    check(&mut eng, Area::App, 0, &ours, zlib(&ours)).unwrap();
    write(&mut eng, Area::App, 0, &ours, zlib(&ours)).unwrap();
    assert_eq!(boot.check_and_write(&mut eng), refused);
    assert!(
        eng.device_mut().ops.iter().all(|op| op.space != Space::Internal || op.addr >= APP_BASE)
    );
}

/// The app was whole when its stream ended; without its vectors there is no start code for page 0.
#[test]
fn the_original_bootloader_is_not_written_before_an_app_whose_vectors_are_gone() {
    let backup = Backup::new();
    let mut eng = behind_the_app(&backup);
    let before = below_the_app(&mut eng);
    let boot = original_boot(&backup.boot);
    boot.check(&mut eng).unwrap();
    eng.device_mut().set_up_erased(ORIGINAL_APP_BASE);
    eng.device_mut().ops.clear();
    assert_eq!(boot.all(&mut eng, true), Err((Reason::NotReady, 0)));
    assert!(eng.device_mut().ops.is_empty() && !eng.unfinished.contains(Area::Boot));
    assert_eq!(below_the_app(&mut eng), before);
}

/// Our marker goes with page 0: the loader that wrote the new one takes the layout as not ours.
#[test]
fn an_app_of_ours_is_read_only_after_the_original_bootloader_in_the_same_loader() {
    let backup = Backup::new();
    let mut eng = behind_the_app(&backup);
    send(&mut eng, &backup.streams()[2..]).unwrap();
    eng.device_mut().ops.clear();
    let own = app_image(PAGE);
    check(&mut eng, Area::App, 0, &own, zlib(&own)).unwrap();
    let answer = write(&mut eng, Area::App, 0, &own, zlib(&own));
    assert_eq!(answer.unwrap_err(), (Reason::ReadOnly, 0));
    assert!(eng.device_mut().ops.is_empty());
}

#[test]
fn the_original_bootloader_is_not_written_while_another_area_is_half_written() {
    let backup = Backup::new();
    let mut eng = behind_the_app(&backup);
    let before = below_the_app(&mut eng);
    let files = pattern(layout::DRIVE_SECTOR);
    check(&mut eng, Area::Drive, 0, &files, zlib(&files)).unwrap();
    eng.device_mut().fail_erase_addr = Some(0);
    assert_eq!(write(&mut eng, Area::Drive, 0, &files, zlib(&files)), Err((Reason::FlashFault, 0)));
    eng.device_mut().fail_erase_addr = None;
    let boot = original_boot(&backup.boot);
    assert_eq!(boot.check_and_write(&mut eng), Err((Reason::NotReady, 0)));
    assert_eq!(below_the_app(&mut eng), before);
}

#[test]
fn the_original_bootloader_is_not_written_by_a_loader_whose_code_changed() {
    let backup = Backup::new();
    let mut eng = behind_the_app(&backup);
    let before = below_the_app(&mut eng);
    let mut changed = LOADER_IMAGE.read_only.to_vec();
    changed[50] ^= 1;
    let crc = zlib(&changed);
    eng.image.read_only = changed.leak();
    let boot = original_boot(&backup.boot);
    assert_eq!(boot.check_and_write(&mut eng), Err((Reason::ImageChanged, crc)));
    assert_eq!(below_the_app(&mut eng), before);
}
