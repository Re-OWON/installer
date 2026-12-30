//! The original app over the loader's own copy. The faults it catches leave a scope that no power-on
//! starts, or one that keeps the loader for ever. The app is made up: random bytes with four at the
//! end that give the CRC-32 the loader asks for. So is the start code, which no rule asks for.

extern crate std;

use super::double::{Fake, OpKind, zlib};
use super::own_copy::HEAD;
use super::sign::SIGN_PAGE;
use super::{BootParts, Engine, LoaderImage};
use crate::app_start::{self, ORIGINAL_APP_BASE};
use crate::formats::{
    ORIGINAL_APP_BYTES, ORIGINAL_APP_CRC, ORIGINAL_CODE_BYTES, ORIGINAL_CODE_CRCS,
};
use crate::image_header::{LEN, START_CODE_BYTES};
use crate::layout::{APP_BASE, FLASH_BASE, PAGE, Space};
use crate::protocol::{
    Access, Area, Chunk, Handler, Hello, ORIGINAL, OwnCopy, Reason, Reply, Request,
};
use std::boxed::Box;
use std::vec::Vec;

/// Loaded bytes of the image of the tests: the copy ends in the last page of `HEAD`, as the
/// product's does.
const IMAGE_BYTES: usize = 23_104;

/// Random bytes behind these first words, the last four chosen so that the CRC-32 is `crc`.
fn forged(first: &[u32], length: usize, crc: u32) -> Vec<u8> {
    let mut bytes: Vec<u8> = first.iter().flat_map(|word| word.to_le_bytes()).collect();
    let mut seed = 0x2545_F491u32;
    while bytes.len() < length - 4 {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        // some words are erased ones, which no write programs
        let word = if seed.is_multiple_of(16) { u32::MAX } else { seed };
        bytes.extend(word.to_le_bytes());
    }
    let mut state = !crc;
    for _ in 0..32 {
        let odd = state >> 31;
        state = (state ^ (0xEDB8_8320 * odd)) << 1 | odd;
    }
    bytes.extend((state ^ !zlib(&bytes)).to_le_bytes());
    assert_eq!((bytes.len(), zlib(&bytes)), (length, crc));
    bytes
}

fn original_app() -> Vec<u8> {
    let vectors = [0x2000_8000, ORIGINAL_APP_BASE + 0x145];
    forged(&vectors, ORIGINAL_APP_BYTES as usize, ORIGINAL_APP_CRC)
}

/// The start code and the image as the update leaves them, and the image as it runs.
fn own_copy() -> (Vec<u8>, LoaderImage) {
    own_copy_of(IMAGE_BYTES)
}

fn own_copy_of(length: usize) -> (Vec<u8>, LoaderImage) {
    let mut image = forged(&[0xD244_4C52], length, 0x1234_5678);
    image[LEN - 4..LEN].fill(0);
    let crc = zlib(&image);
    image[LEN - 4..LEN].copy_from_slice(&crc.to_le_bytes());
    let start = [0x2000_2000, ORIGINAL_APP_BASE + 9];
    let mut copy = forged(&start, START_CODE_BYTES as usize, 0x9ABC_DEF0);
    copy.extend(&image);
    let read_only = Box::leak(image.into_boxed_slice());
    // the last bytes are `.data`, which the running loader changes
    (copy, LoaderImage { length: length as u32, read_only: &read_only[..length - 8] })
}

/// A scope with a bootloader the loader does not know and these bytes as its app.
fn scope(app: &[u8]) -> Fake {
    let mut fake = Fake::new();
    fake.set_up_erased(FLASH_BASE);
    let vectors = [0x2000_4000u32, FLASH_BASE + 0x101].map(u32::to_le_bytes).concat();
    fake.set_up_bytes(Space::Internal, FLASH_BASE, &vectors).unwrap();
    fake.set_up_bytes(Space::Internal, ORIGINAL_APP_BASE, app).unwrap();
    fake.persisted()
}

type Unit = Engine<'static, Fake>;

fn start(fake: Fake, image: LoaderImage) -> Unit {
    Engine::new(fake, image, Box::leak(Box::default()))
}

fn hello(unit: &mut Unit) -> Hello {
    match unit.handle(Request::Hello { protocol: 1 }) {
        Reply::Hello(hello) => hello,
        other => panic!("{other:?}"),
    }
}

fn state(unit: &mut Unit) -> Option<OwnCopy> {
    hello(unit).own_copy
}

type Answer = Result<(), (Reason, u32)>;

fn answer(reply: Reply<'_>) -> Answer {
    match reply {
        Reply::Error { reason, detail, .. } => Err((reason, detail)),
        _ => Ok(()),
    }
}

fn prove(unit: &mut Unit) {
    let mut flash = std::vec![0; 0x8_0000];
    super::Memories::read(unit.device_mut(), Space::Internal, FLASH_BASE, &mut flash).unwrap();
    answer(unit.handle(Request::Proof { crc: zlib(&flash) })).unwrap();
}

/// One stream over the original app; `total_crc` is what the host states.
fn stream(unit: &mut Unit, writing: bool, app: &[u8], total_crc: u32) -> Answer {
    for (index, data) in app.chunks(1004).enumerate() {
        let piece = Chunk {
            area: Area::App,
            flags: ORIGINAL,
            start: ORIGINAL_APP_BASE - APP_BASE,
            offset: index as u32 * 1004,
            total_length: app.len() as u32,
            total_crc,
            data,
        };
        let request = if writing { Request::Write(piece) } else { Request::Check(piece) };
        answer(unit.handle(request))?;
    }
    Ok(())
}

fn check_and_write(unit: &mut Unit, app: &[u8]) -> Answer {
    stream(unit, false, app, zlib(app)).unwrap();
    stream(unit, true, app, zlib(app))
}

fn app_area(unit: &mut Unit) -> Vec<u8> {
    let mut bytes = std::vec![0; ORIGINAL_APP_BYTES as usize];
    super::Memories::read(unit.device_mut(), Space::Internal, ORIGINAL_APP_BASE, &mut bytes)
        .unwrap();
    bytes
}

/// No operation reached a page of the copy.
fn copy_untouched(unit: &mut Unit) -> bool {
    unit.device_mut().ops.iter().all(|op| op.addr >= ORIGINAL_APP_BASE + HEAD)
}

#[test]
fn a_scope_that_holds_only_the_loader_gets_the_original_app_back() {
    let ((copy, image), app) = (own_copy(), original_app());
    let mut unit = start(scope(&copy), image);
    // neither SPI flash is asked: a refusal would leave the scope as it is for ever
    unit.device_mut().spi1_quiet = false;
    unit.device_mut().jedec_drive = [0; 3];
    let found = hello(&mut unit);
    assert_eq!(found.own_copy, Some(OwnCopy::Whole));
    assert!(found.areas.iter().all(|row| row.access == Access::ReadOnly));
    prove(&mut unit);
    check_and_write(&mut unit, &app).unwrap();
    assert!(app_area(&mut unit) == app && state(&mut unit).is_none());
    assert!(unit.may_switch_off_idle());
    // the host that lost the last reply asks again: nothing is written
    unit.device_mut().spi1_quiet = true;
    let ops = unit.device_mut().ops.len();
    prove(&mut unit);
    check_and_write(&mut unit, &app).unwrap();
    assert_eq!(unit.device_mut().ops.len(), ops);
}

#[test]
fn only_the_whole_copy_opens_the_app_area_and_only_without_our_layout() {
    let ((copy, image), app) = (own_copy(), original_app());
    let changed = |at: usize| {
        let mut other = copy.clone();
        other[at] ^= 1;
        other
    };
    let start_code = START_CODE_BYTES as usize;
    let mut others = std::vec![changed(start_code + 4), changed(copy.len() - 1)];
    // an original app of another version beside the loader that runs from RAM
    others.push(forged(&[0x2000_8000, ORIGINAL_APP_BASE + 0x145], 0x9000, 7));
    for other in others {
        let mut unit = start(scope(&other), image);
        assert_eq!(state(&mut unit), None);
        prove(&mut unit);
        assert_eq!(check_and_write(&mut unit, &app), Err((Reason::ReadOnly, 0)));
        assert!(unit.device_mut().ops.is_empty());
    }
    let mut ours = Fake::new();
    ours.set_up_bytes(Space::Internal, ORIGINAL_APP_BASE, &copy).unwrap();
    assert_eq!(state(&mut start(ours, image)), None);
}

/// The pages behind `HEAD` go first: a longer copy would lose its end there, and a power cut would
/// leave a scope that nothing starts.
#[test]
fn a_copy_that_does_not_fit_the_last_step_is_not_replaced() {
    let app = original_app();
    let longest = (HEAD - START_CODE_BYTES) as usize;
    let (copy, image) = own_copy_of(longest);
    assert_eq!(state(&mut start(scope(&copy), image)), Some(OwnCopy::Whole));
    let (copy, image) = own_copy_of(longest + 4);
    let mut unit = start(scope(&copy), image);
    assert_eq!(state(&mut unit), None);
    prove(&mut unit);
    assert_eq!(check_and_write(&mut unit, &app), Err((Reason::ReadOnly, 0)));
    assert!(unit.device_mut().ops.is_empty());
}

#[test]
fn a_known_bootloader_offers_both_ways() {
    let (copy, image) = own_copy();
    let mut fake = scope(&copy);
    fake.set_up_erased(FLASH_BASE);
    let vectors = [0x2000_4000, FLASH_BASE + 0x101];
    let code = forged(&vectors, ORIGINAL_CODE_BYTES as usize, ORIGINAL_CODE_CRCS[1]);
    fake.set_up_bytes(Space::Internal, FLASH_BASE, &code).unwrap();
    let found = hello(&mut start(fake, image));
    let boot = found.areas.iter().find(|row| row.area == Area::Boot).unwrap();
    assert_eq!((found.own_copy, boot.access), (Some(OwnCopy::Whole), Access::Whole));
}

#[test]
fn every_gate_refuses_before_the_first_erase() {
    let ((copy, image), app) = (own_copy(), original_app());
    let mut unit = start(scope(&copy), image);
    state(&mut unit);
    assert_eq!(check_and_write(&mut unit, &app), Err((Reason::NotReady, 0)), "no backup");
    prove(&mut unit);
    unit.device_mut().battery_mv = Some(3400);
    assert_eq!(check_and_write(&mut unit, &app), Err((Reason::BatteryLow, 3400)));
    unit.device_mut().battery_mv = Some(4000);
    let mut other = app.clone();
    other[0x1_0000] ^= 1;
    assert_eq!(check_and_write(&mut unit, &other), Err((Reason::ReadOnly, 0)), "another app");
    let shorter = &app[..app.len() - 4];
    assert_eq!(check_and_write(&mut unit, shorter), Err((Reason::ReadOnly, 0)), "shorter");
    assert!(unit.device_mut().ops.is_empty());
}

#[test]
fn a_wrong_byte_ends_the_write_with_the_copy_whole() {
    let ((copy, image), app) = (own_copy(), original_app());
    let behind = ORIGINAL_APP_BASE + HEAD;
    // the host sends another byte than in its CHECK
    let mut unit = start(scope(&copy), image);
    state(&mut unit);
    prove(&mut unit);
    stream(&mut unit, false, &app, ORIGINAL_APP_CRC).unwrap();
    let mut other = app.clone();
    *other.last_mut().unwrap() ^= 1;
    let refused = stream(&mut unit, true, &other, ORIGINAL_APP_CRC);
    assert!(matches!(refused, Err((Reason::CrcMismatch, _))), "{refused:?}");
    assert!(copy_untouched(&mut unit) && state(&mut unit) == Some(OwnCopy::Whole));
    // the flash loses a byte of a page that was read back already
    let mut unit = start(scope(&copy), image);
    state(&mut unit);
    prove(&mut unit);
    unit.device_mut().disturb = Some((behind + 5 * PAGE, behind + 9));
    let refused = check_and_write(&mut unit, &app);
    assert!(matches!(refused, Err((Reason::CrcMismatch, _))), "{refused:?}");
    assert!(copy_untouched(&mut unit) && state(&mut unit) == Some(OwnCopy::Whole));
}

#[test]
fn a_fault_in_the_last_step_is_repeated_from_the_running_loader() {
    let ((copy, image), app) = (own_copy(), original_app());
    // at the first page of the last step, in its middle and at the vectors
    for at in [HEAD - PAGE, 4 * PAGE + 8, 4] {
        let mut unit = start(scope(&copy), image);
        state(&mut unit);
        prove(&mut unit);
        unit.device_mut().corrupt_addr = Some(ORIGINAL_APP_BASE + at);
        let page = ORIGINAL_APP_BASE + at / PAGE * PAGE;
        assert_eq!(check_and_write(&mut unit, &app), Err((Reason::FlashFault, page)));
        assert!(!unit.may_switch_off_idle(), "nothing would start");
        assert_eq!(state(&mut unit), Some(OwnCopy::Begun), "a lost session at {at:#x}");
        let mut other = app.clone();
        other[0x100] ^= 1;
        prove(&mut unit);
        assert_eq!(check_and_write(&mut unit, &other), Err((Reason::ReadOnly, 0)));
        unit.device_mut().corrupt_addr = None;
        check_and_write(&mut unit, &app).unwrap();
        assert!(app_area(&mut unit) == app && state(&mut unit).is_none());
        assert!(unit.may_switch_off_idle());
    }
}

/// The scope with a last step stopped by a bad word in the third word of page `page` of the app.
fn stopped_in_the_last_step(fake: Fake, image: LoaderImage, app: &[u8], page: u32) -> Unit {
    let mut unit = start(fake, image);
    state(&mut unit);
    prove(&mut unit);
    let page = ORIGINAL_APP_BASE + page * PAGE;
    unit.device_mut().corrupt_addr = Some(page + 8);
    assert_eq!(check_and_write(&mut unit, app), Err((Reason::FlashFault, page)));
    unit.device_mut().corrupt_addr = None;
    unit
}

/// A refusal here costs the scope: the battery sagged in the writes, and the host lost its session
/// and with it the proof.
#[test]
fn the_repeat_of_the_last_step_needs_no_battery_and_no_proof() {
    let ((copy, image), app) = (own_copy(), original_app());
    for reading in [Some(3000), None] {
        let mut unit = stopped_in_the_last_step(scope(&copy), image, &app, 4);
        unit.device_mut().battery_mv = reading;
        assert_eq!(state(&mut unit), Some(OwnCopy::Begun));
        check_and_write(&mut unit, &app).unwrap();
        assert!(app_area(&mut unit) == app && state(&mut unit).is_none());
    }
}

/// The first page of the app holds its vectors and a bad word, and the page below still has the
/// sign of a bootloader write for that app. Taken for the way back, the repeat would be refused,
/// and the scope is lost with its power.
#[test]
fn the_repeat_is_not_taken_for_the_way_back_of_a_bootloader_write() {
    let ((copy, image), app) = (own_copy(), original_app());
    let sign = app_start::page_0(scope(&app).boot_parts().0).unwrap();
    let mut fake = scope(&copy);
    fake.set_up_erased(SIGN_PAGE);
    let sign = sign.map(u32::to_le_bytes).concat();
    fake.set_up_bytes(Space::Internal, SIGN_PAGE, &sign).unwrap();
    let mut unit = stopped_in_the_last_step(fake.persisted(), image, &app, 0);
    assert!(app_area(&mut unit)[..8] == app[..8], "the vectors stand");
    unit.device_mut().battery_mv = Some(3000);
    assert_eq!(state(&mut unit), Some(OwnCopy::Begun));
    check_and_write(&mut unit, &app).unwrap();
    assert!(app_area(&mut unit) == app && state(&mut unit).is_none());
}

/// Another content would leave a scope that starts nothing, or a program nobody has judged.
#[test]
fn every_other_write_keeps_its_gates_after_a_stopped_last_step() {
    let ((copy, image), app) = (own_copy(), original_app());
    let mut unit = stopped_in_the_last_step(scope(&copy), image, &app, 4);
    let mut other = app.clone();
    other[0x100] ^= 1;
    let others = [&other[..], &app[..app.len() - 4]];
    state(&mut unit);
    let ops = unit.device_mut().ops.len();
    unit.device_mut().battery_mv = Some(3000);
    for app in others {
        assert_eq!(check_and_write(&mut unit, app), Err((Reason::BatteryLow, 3000)));
    }
    unit.device_mut().battery_mv = Some(4000);
    for app in others {
        assert_eq!(check_and_write(&mut unit, app), Err((Reason::NotReady, 0)));
    }
    prove(&mut unit);
    for app in others {
        assert_eq!(check_and_write(&mut unit, app), Err((Reason::ReadOnly, 0)));
    }
    assert_eq!(unit.device_mut().ops.len(), ops);
    assert_eq!(state(&mut unit), Some(OwnCopy::Begun));
}

/// What a power-on does after a cut.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum After {
    LoaderAgain,
    AppStarts,
    Dead,
}

#[test]
fn a_cut_leaves_the_loader_or_the_app_except_in_the_last_step() {
    let ((copy, image), app) = (own_copy(), original_app());
    let mut unit = start(scope(&copy), image);
    state(&mut unit);
    prove(&mut unit);
    check_and_write(&mut unit, &app).unwrap();
    let ops = unit.device_mut().ops.clone();
    // the flash replayed operation by operation, each one torn before, in its middle and after
    let mut flash = copy.clone();
    flash.resize(ORIGINAL_APP_BYTES.next_multiple_of(PAGE) as usize, 0xFF);
    let judge = |flash: &[u8]| match () {
        () if flash.starts_with(&copy) => After::LoaderAgain,
        () if flash.starts_with(&app) => After::AppStarts,
        () => After::Dead,
    };
    let last_step = ops.iter().position(|op| op.addr < ORIGINAL_APP_BASE + HEAD).unwrap();
    let mut counts = [0; 3];
    for (index, op) in ops.iter().enumerate() {
        assert_eq!(op.space, Space::Internal);
        let at = op.addr.checked_sub(ORIGINAL_APP_BASE).unwrap() as usize;
        let len = op.len as usize;
        for done in [0, len / 2, len] {
            match op.kind {
                OpKind::Erase => flash[at..at + done].fill(0xFF),
                OpKind::Program => {
                    for (cell, new) in flash[at..at + done].iter_mut().zip(&app[at..]) {
                        *cell &= new;
                    }
                }
            }
            let after = judge(&flash);
            counts[after as usize] += 1;
            assert!(after != After::Dead || index >= last_step, "dead at operation {index}");
        }
    }
    assert_eq!(judge(&flash), After::AppStarts);
    let in_step = &ops[last_step..];
    let in_copy = |addr: u32| addr < ORIGINAL_APP_BASE + HEAD;
    assert!(in_step.iter().all(|op| in_copy(op.addr)), "all else is written before");
    let erases = in_step.iter().filter(|op| op.kind == OpKind::Erase).count();
    std::println!(
        "{} operations, 3 cuts each: loader starts again {}, app starts {}, dead {}; \
         last step: {erases} erases, {} words",
        ops.len(),
        counts[0],
        counts[1],
        counts[2],
        in_step.len() - erases,
    );
    assert_eq!(erases as u32, HEAD / PAGE, "each page of the copy is erased once");
    assert_eq!(in_step.last().unwrap().addr, ORIGINAL_APP_BASE + 4, "the reset vector is last");
}

#[test]
fn after_a_cut_behind_the_copy_the_next_start_finishes_the_write() {
    use super::double::Torn;
    let ((copy, image), app) = (own_copy(), original_app());
    for cut in [0, 1, 700, 60_000] {
        let mut unit = start(scope(&copy), image);
        state(&mut unit);
        prove(&mut unit);
        unit.device_mut().cut = Some((cut, Torn::Half));
        assert!(check_and_write(&mut unit, &app).is_err());
        let mut unit = start(unit.device_mut().persisted(), image);
        assert_eq!(state(&mut unit), Some(OwnCopy::Whole), "cut {cut}");
        prove(&mut unit);
        check_and_write(&mut unit, &app).unwrap();
        assert!(app_area(&mut unit) == app);
    }
}
