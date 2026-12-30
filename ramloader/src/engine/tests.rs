//! Host tests of the write engine on the flash double: one per rule of the README (a passed CHECK
//! gates a WRITE, the battery floor, the backup proof, the ids and a quiet bus, equal units
//! skipped, the old mark erased first and the new mark written and read back last) and one per
//! refusal, built on real APP, DRIVE and FPGA images whose CRCs are computed down a second way.

use super::Engine;
use super::Memories;
use super::Scratch;
use super::double::{FIRST_FRAME, Fake, LOADER_IMAGE, Op, OpKind, Torn, first_frame_crc, zlib};
use crate::areas;
use crate::formats;
use crate::fpga_image as image;
use crate::layout::{self, Space};
use crate::protocol::{
    Access, Area, Chunk, DATA_MAX, Handler, Phase, Progress, Range, Reason, Reply, Request,
    RunningImage, Stage,
};
use std::vec::Vec;

pub(super) type Bytes = Vec<u8>;

const PAGE: u32 = layout::PAGE;
const WINDOW: u32 = super::WINDOW as u32;

/// A fresh engine over a ready-to-write double; no backup proof presented yet.
pub(super) fn fresh() -> Engine<'static, Fake> {
    Engine::new(Fake::new(), LOADER_IMAGE, Box::leak(Box::new(Scratch::new())))
}

/// An engine over `device` whose backup proof is accepted (the CRC the loader states back to
/// itself); the flash content does not matter, so the same dance works whatever a test preloads.
fn ready_over(device: Fake) -> Engine<'static, Fake> {
    let mut eng = Engine::new(device, LOADER_IMAGE, Box::leak(Box::new(Scratch::new())));
    prove(&mut eng);
    eng
}

/// Present the backup proof: the CRC the loader states back to itself.
pub(super) fn prove(eng: &mut Engine<'static, Fake>) {
    match eng.handle(Request::Proof { crc: 0 }) {
        Reply::Proven => {}
        Reply::Error { reason: Reason::CrcMismatch, detail, .. } => {
            assert!(matches!(eng.handle(Request::Proof { crc: detail }), Reply::Proven));
        }
        other => panic!("proof: {other:?}"),
    }
}

/// A fresh engine over a ready-to-write double whose backup proof is accepted.
pub(super) fn ready() -> Engine<'static, Fake> {
    ready_over(Fake::new())
}

/// Feed a whole CHECK (`writing` false) or WRITE stream in `DATA_MAX` pieces; return the final
/// progress or the error (reason, detail). The reply is copied out at once so no borrow outlives
/// a look at the double.
fn feed(
    eng: &mut Engine<'static, Fake>,
    writing: bool,
    area: Area,
    start: u32,
    data: &[u8],
    crc: u32,
) -> Result<Progress, (Reason, u32)> {
    let total = data.len() as u32;
    let mut offset = 0u32;
    loop {
        let from = offset as usize;
        let to = (from + DATA_MAX).min(data.len());
        let chunk = Chunk {
            area,
            flags: 0,
            start,
            offset,
            total_length: total,
            total_crc: crc,
            data: &data[from..to],
        };
        let request = if writing { Request::Write(chunk) } else { Request::Check(chunk) };
        let step: Result<Progress, (Reason, u32)> = match eng.handle(request) {
            Reply::Check(p) | Reply::Write(p) => Ok(p),
            Reply::Error { reason, detail, .. } => Err((reason, detail)),
            other => panic!("unexpected reply {other:?}"),
        };
        let p = step?;
        offset = p.next_offset;
        if p.stage == Stage::Done {
            return Ok(p);
        }
    }
}

pub(super) fn check(
    eng: &mut Engine<'static, Fake>,
    area: Area,
    start: u32,
    data: &[u8],
    crc: u32,
) -> Result<Progress, (Reason, u32)> {
    feed(eng, false, area, start, data, crc)
}

pub(super) fn write(
    eng: &mut Engine<'static, Fake>,
    area: Area,
    start: u32,
    data: &[u8],
    crc: u32,
) -> Result<Progress, (Reason, u32)> {
    feed(eng, true, area, start, data, crc)
}

/// A valid APP image of `len` bytes: a stack pointer in RAM and an odd reset vector inside it.
pub(super) fn app_image(len: u32) -> Bytes {
    let base = areas::geometry(Area::App).start;
    let mut img = pattern(len);
    img[0..4].copy_from_slice(&0x2000_1000u32.to_le_bytes());
    img[4..8].copy_from_slice(&(base + 9).to_le_bytes());
    img
}

/// Put the right CRC behind the first frame of an FPGA image.
fn seal_first_frame(img: &mut [u8]) {
    let end = FIRST_FRAME.end;
    let crc = first_frame_crc(img);
    img[end..end + 2].copy_from_slice(&crc);
}

/// A valid FPGA image of `len` bytes: the header passes `is_own_image`, the first frame its CRC.
pub(super) fn fpga_image(len: u32) -> Bytes {
    let mut img = pattern(len);
    img[0x20..0x24].copy_from_slice(&[0xCC, 0x55, 0xAA, 0x33]);
    img[0x38..0x3C].copy_from_slice(&[0xC3, 0, 0, 6]);
    img[0x3F] |= 1;
    seal_first_frame(&mut img);
    img
}

/// Bytes with no four-in-a-row of 0xFF, so every word is really programmed.
pub(super) fn pattern(len: u32) -> Bytes {
    (0..len).map(|i| (i % 251) as u8).collect()
}

fn has_op(eng: &mut Engine<'static, Fake>, kind: OpKind, space: Space, addr: u32) -> bool {
    eng.device_mut().ops.iter().any(|o| o.kind == kind && o.space == space && o.addr == addr)
}

fn unfinished_app(eng: &mut Engine<'static, Fake>) -> bool {
    match eng.handle(Request::Status) {
        Reply::Status(s) => s.unfinished.contains(Area::App),
        other => panic!("status {other:?}"),
    }
}

// --- the write order ----------------------------------------------------------------------------

#[test]
fn app_mark_erased_first_and_written_last() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap().stage, Stage::Done);
    let ops = &eng.device_mut().ops;
    let first = ops.first().unwrap();
    assert!(
        first.kind == OpKind::Erase && first.addr == layout::RECORD_PAGE,
        "old mark erased first"
    );
    let last = ops.last().unwrap();
    assert!(last.kind == OpKind::Program && last.addr == layout::RECORD, "magic programmed last");
}

#[test]
fn fpga_block0_is_erased_first_then_page_0_is_written_and_the_held_bytes_last() {
    let mut eng = ready();
    let img = fpga_image(3 * WINDOW);
    let crc = zlib(&img);
    check(&mut eng, Area::FpgaA, 0, &img, crc).unwrap();
    assert_eq!(write(&mut eng, Area::FpgaA, 0, &img, crc).unwrap().stage, Stage::Done);
    let ops = &eng.device_mut().ops;
    let first = ops.first().unwrap();
    assert!(first.kind == OpKind::Erase && first.space == Space::Spi1 && first.addr == 0);
    let program = |addr, len| Op { kind: OpKind::Program, space: Space::Spi1, addr, len };
    assert_eq!(ops[1], program(0, image::PAGE), "the preamble directly after the erase");
    let held = program(image::HELD_AT as u32, image::HELD_LEN as u32);
    assert_eq!(ops.last(), Some(&held));
}

// --- an equal image writes nothing --------------------------------------------------------------

#[test]
fn app_equal_image_is_zero_ops() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    write(&mut eng, Area::App, 0, &img, crc).unwrap();
    eng.device_mut().ops.clear();
    // a re-flash of the same image: check passes, write touches no flash
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap().stage, Stage::Done);
    assert!(eng.device_mut().ops.is_empty(), "equal APP image touched flash");
}

#[test]
fn app_equal_image_that_reaches_the_record_page_is_zero_ops() {
    let mut eng = ready();
    let img = app_image(layout::APP_MAX);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    write(&mut eng, Area::App, 0, &img, crc).unwrap();
    eng.device_mut().ops.clear();
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap().stage, Stage::Done);
    assert!(eng.device_mut().ops.is_empty(), "equal APP image touched flash");
}

#[test]
fn an_equal_image_with_a_valid_mark_ends_the_unfinished_state() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    write(&mut eng, Area::App, 0, &img, crc).unwrap();
    // as a read fault behind a good mark leaves it: everything written, the area not finished
    eng.unfinished.insert(Area::App);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    write(&mut eng, Area::App, 0, &img, crc).unwrap();
    assert!(!unfinished_app(&mut eng), "a whole and valid APP still counts as unfinished");
}

#[test]
fn fpga_equal_image_is_zero_ops() {
    let mut eng = ready();
    let img = fpga_image(2 * image::BLOCK);
    let crc = zlib(&img);
    check(&mut eng, Area::FpgaA, 0, &img, crc).unwrap();
    write(&mut eng, Area::FpgaA, 0, &img, crc).unwrap();
    eng.device_mut().ops.clear();
    check(&mut eng, Area::FpgaA, 0, &img, crc).unwrap();
    assert_eq!(write(&mut eng, Area::FpgaA, 0, &img, crc).unwrap().stage, Stage::Done);
    assert!(eng.device_mut().ops.is_empty(), "equal FPGA image touched flash");
}

#[test]
fn drive_equal_sectors_are_zero_ops() {
    let mut eng = ready();
    let img = pattern(2 * layout::DRIVE_SECTOR);
    let crc = zlib(&img);
    check(&mut eng, Area::Drive, 0, &img, crc).unwrap();
    write(&mut eng, Area::Drive, 0, &img, crc).unwrap();
    eng.device_mut().ops.clear();
    check(&mut eng, Area::Drive, 0, &img, crc).unwrap();
    assert_eq!(write(&mut eng, Area::Drive, 0, &img, crc).unwrap().stage, Stage::Done);
    assert!(eng.device_mut().ops.is_empty(), "equal drive touched flash");
}

/// The drive bytes `[at, at + len)` of the double.
fn drive_bytes(eng: &mut Engine<'static, Fake>, at: u32, len: usize) -> Vec<u8> {
    let mut bytes = vec![0u8; len];
    let addr = areas::geometry(Area::Drive).start + at;
    eng.device_mut().read(Space::Spi0, addr, &mut bytes).unwrap();
    bytes
}

#[test]
fn a_partly_covered_drive_sector_keeps_its_old_bytes() {
    let sector = layout::DRIVE_SECTOR;
    let mut eng = ready();
    let old = vec![0x5A; 4 * sector as usize];
    check(&mut eng, Area::Drive, 0, &old, zlib(&old)).unwrap();
    write(&mut eng, Area::Drive, 0, &old, zlib(&old)).unwrap();
    // one whole sector and a part of the next one, from sector 1 on
    let part = pattern(sector + 904);
    let crc = zlib(&part);
    check(&mut eng, Area::Drive, sector, &part, crc).unwrap();
    let end = write(&mut eng, Area::Drive, sector, &part, crc).unwrap();
    assert_eq!((end.stage, end.next_offset), (Stage::Done, part.len() as u32));
    let mut want = old.clone();
    want[sector as usize..sector as usize + part.len()].copy_from_slice(&part);
    assert!(drive_bytes(&mut eng, 0, want.len()) == want, "bytes outside the stream changed");
    // the same part again finds both sectors equal, the kept bytes included
    eng.device_mut().ops.clear();
    check(&mut eng, Area::Drive, sector, &part, crc).unwrap();
    write(&mut eng, Area::Drive, sector, &part, crc).unwrap();
    assert!(eng.device_mut().ops.is_empty(), "an equal drive part touched flash");
}

/// The read-back of the stream ends before the kept bytes, so they are compared on their own.
#[test]
fn a_kept_drive_byte_that_does_not_land_is_a_flash_fault() {
    let mut eng = ready();
    let old = vec![0x5A; layout::DRIVE_SECTOR as usize];
    check(&mut eng, Area::Drive, 0, &old, zlib(&old)).unwrap();
    write(&mut eng, Area::Drive, 0, &old, zlib(&old)).unwrap();
    let part = pattern(904);
    let sector = areas::geometry(Area::Drive).start;
    check(&mut eng, Area::Drive, 0, &part, zlib(&part)).unwrap();
    eng.device_mut().corrupt_addr = Some(sector + 8 * layout::PROGRAM_PAGE);
    let err = write(&mut eng, Area::Drive, 0, &part, zlib(&part)).unwrap_err();
    assert_eq!(err, (Reason::FlashFault, sector));
    assert!(eng.unfinished.contains(Area::Drive));
}

#[test]
fn a_drive_write_at_another_sector_than_checked_is_not_checked() {
    let mut eng = ready();
    let data = pattern(100);
    let (sector, crc) = (layout::DRIVE_SECTOR, zlib(&data));
    for (checked, written) in [(0, sector), (sector, 0)] {
        check(&mut eng, Area::Drive, checked, &data, crc).unwrap();
        let err = write(&mut eng, Area::Drive, written, &data, crc).unwrap_err();
        assert_eq!(err, (Reason::NotChecked, 0), "checked at {checked:#x}");
        assert!(eng.device_mut().ops.is_empty());
    }
}

#[test]
fn a_drive_stream_inside_a_sector_is_out_of_range() {
    let mut eng = ready();
    let data = pattern(100);
    assert_eq!(
        check(&mut eng, Area::Drive, 100, &data, zlib(&data)).unwrap_err().0,
        Reason::OutOfRange
    );
}

#[test]
fn the_last_app_page_reads_erased_behind_the_image() {
    let mut eng = ready();
    let long = app_image(2 * PAGE);
    check(&mut eng, Area::App, 0, &long, zlib(&long)).unwrap();
    write(&mut eng, Area::App, 0, &long, zlib(&long)).unwrap();
    let short = app_image(PAGE + 100);
    check(&mut eng, Area::App, 0, &short, zlib(&short)).unwrap();
    write(&mut eng, Area::App, 0, &short, zlib(&short)).unwrap();
    let mut rest = vec![0u8; PAGE as usize - 100];
    let addr = areas::geometry(Area::App).start + PAGE + 100;
    eng.device_mut().read(Space::Internal, addr, &mut rest).unwrap();
    assert!(rest.iter().all(|&b| b == 0xFF), "old bytes behind the image");
}

// --- the last FPGA block need not fill 64 KB ----------------------------------------------------

#[test]
fn fpga_equal_partial_last_block_not_reerased() {
    let mut eng = ready();
    // block 0 full (16 windows) + one window of block 1
    let base = fpga_image(image::BLOCK + WINDOW);
    let crc0 = zlib(&base);
    check(&mut eng, Area::FpgaA, 0, &base, crc0).unwrap();
    write(&mut eng, Area::FpgaA, 0, &base, crc0).unwrap();
    // change one byte in block 0 only; block 1 stays equal to the flash
    let mut next = base.clone();
    next[5 * WINDOW as usize + 10] ^= 0xFF;
    let crc1 = zlib(&next);
    eng.device_mut().ops.clear();
    check(&mut eng, Area::FpgaA, 0, &next, crc1).unwrap();
    assert_eq!(write(&mut eng, Area::FpgaA, 0, &next, crc1).unwrap().stage, Stage::Done);
    assert!(has_op(&mut eng, OpKind::Erase, Space::Spi1, 0), "dirty block 0 erased");
    assert!(
        !has_op(&mut eng, OpKind::Erase, Space::Spi1, image::BLOCK),
        "equal last block re-erased"
    );
}

#[test]
fn fpga_image_shorter_than_a_block_still_writes() {
    let mut eng = ready();
    let img = fpga_image(3 * WINDOW);
    let crc = zlib(&img);
    check(&mut eng, Area::FpgaA, 0, &img, crc).unwrap();
    assert_eq!(write(&mut eng, Area::FpgaA, 0, &img, crc).unwrap().stage, Stage::Done);
    // the whole 64 KB block 0 is erased once, page 0 written at the start
    assert!(has_op(&mut eng, OpKind::Erase, Space::Spi1, 0));
    assert!(has_op(&mut eng, OpKind::Program, Space::Spi1, 0));
}

// --- unfinished is marked before the first erase ------------------------------------------------

#[test]
fn erase_fault_leaves_area_unfinished_and_tries_five() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    eng.device_mut().fail_erase_addr = Some(layout::RECORD_PAGE);
    let err = write(&mut eng, Area::App, 0, &img, crc).unwrap_err();
    assert_eq!(err, (Reason::FlashFault, layout::RECORD_PAGE));
    assert_eq!(eng.device_mut().erase_calls, u32::from(super::TRIES), "five tries");
    assert!(eng.device_mut().ops.is_empty(), "nothing succeeded");
    assert!(unfinished_app(&mut eng), "area stays unfinished after a failed first erase");
}

// --- the mark is read back ----------------------------------------------------------------------

#[test]
fn mark_that_does_not_read_back_is_refused() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    // the magic word does not land; the data read-back still passes, so only the mark is caught
    eng.device_mut().corrupt_addr = Some(layout::RECORD);
    let err = write(&mut eng, Area::App, 0, &img, crc).unwrap_err();
    assert_eq!(err, (Reason::FlashFault, layout::RECORD));
    assert!(unfinished_app(&mut eng), "area stays unfinished when the mark fails");
}

/// The read-back of the record would name its first word.
#[test]
fn a_record_word_that_cannot_be_programmed_is_a_flash_fault_at_its_address() {
    for at in [layout::RECORD + 4, layout::RECORD + 8] {
        let mut eng = ready();
        let img = app_image(PAGE + 100);
        let crc = zlib(&img);
        check(&mut eng, Area::App, 0, &img, crc).unwrap();
        eng.device_mut().fail_program_addr = Some(at);
        let err = write(&mut eng, Area::App, 0, &img, crc).unwrap_err();
        assert_eq!(err, (Reason::FlashFault, at));
        assert!(!has_op(&mut eng, OpKind::Program, Space::Internal, layout::RECORD), "no magic");
        assert!(unfinished_app(&mut eng), "{at:#x}");
    }
}

/// The held bytes land with the last operation before the power goes: the read-back alone would
/// pass a program the chip reports as failed.
#[test]
fn held_bytes_whose_program_is_reported_as_failed_are_a_flash_fault_though_they_landed() {
    let img = fpga_image(WINDOW);
    let crc = zlib(&img);
    let mut whole = ready();
    check(&mut whole, Area::FpgaA, 0, &img, crc).unwrap();
    write(&mut whole, Area::FpgaA, 0, &img, crc).unwrap();
    let held = whole.device_mut().ops.len() - 1;
    let mut eng = ready();
    check(&mut eng, Area::FpgaA, 0, &img, crc).unwrap();
    eng.device_mut().cut = Some((held, Torn::After));
    let held_at = areas::geometry(Area::FpgaA).start + image::HELD_AT as u32;
    let err = write(&mut eng, Area::FpgaA, 0, &img, crc).unwrap_err();
    assert_eq!(err, (Reason::FlashFault, held_at));
    assert!(eng.device_mut().fpga_first_frame_is_whole(), "they landed");
    assert!(eng.unfinished.contains(Area::FpgaA));
}

#[test]
fn corrupt_data_fails_readback_and_writes_no_record() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    eng.device_mut().corrupt_program = true;
    let (reason, _) = write(&mut eng, Area::App, 0, &img, crc).unwrap_err();
    assert_eq!(reason, Reason::CrcMismatch);
    assert!(
        !has_op(&mut eng, OpKind::Program, Space::Internal, layout::RECORD),
        "no record written"
    );
    assert!(unfinished_app(&mut eng));
}

// --- a mid-stream error ends the stream cleanly -------------------------------------------------

/// A WRITE that faults on the second page (the record page erased, page 0 written).
fn write_faults_midway() -> (Engine<'static, Fake>, Bytes, u32) {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    let base = areas::geometry(Area::App).start;
    eng.device_mut().fail_erase_addr = Some(base + PAGE);
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap_err().0, Reason::FlashFault);
    eng.device_mut().fail_erase_addr = None;
    (eng, img, crc)
}

#[test]
fn after_fault_a_continuing_piece_is_wrong_phase() {
    let (mut eng, img, crc) = write_faults_midway();
    let chunk = Chunk {
        area: Area::App,
        flags: 0,
        start: 0,
        offset: PAGE,
        total_length: img.len() as u32,
        total_crc: crc,
        data: &img[PAGE as usize..],
    };
    match eng.handle(Request::Write(chunk)) {
        Reply::Error { reason, .. } => assert_eq!(reason, Reason::WrongPhase),
        other => panic!("{other:?}"),
    }
}

#[test]
fn after_fault_a_new_check_starts_clean() {
    let (mut eng, img, crc) = write_faults_midway();
    assert_eq!(check(&mut eng, Area::App, 0, &img, crc).unwrap().stage, Stage::Done);
}

#[test]
fn after_fault_a_repeated_write_needs_a_new_check() {
    let (mut eng, img, crc) = write_faults_midway();
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap_err().0, Reason::NotChecked);
}

// --- a check does not outlive a write; a reconnect writes only what is missing ------------------

#[test]
fn a_write_consumes_its_check() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    write(&mut eng, Area::App, 0, &img, crc).unwrap();
    // a second write with no new check is refused
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap_err().0, Reason::NotChecked);
}

#[test]
fn reconnect_writes_only_the_missing_unit() {
    let (mut eng, img, crc) = write_faults_midway();
    let base = areas::geometry(Area::App).start;
    eng.device_mut().ops.clear();
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap().stage, Stage::Done);
    assert!(!has_op(&mut eng, OpKind::Erase, Space::Internal, base), "page 0 re-erased");
    assert!(!has_op(&mut eng, OpKind::Program, Space::Internal, base), "page 0 re-programmed");
    assert!(has_op(&mut eng, OpKind::Erase, Space::Internal, base + PAGE), "missing page erased");
    assert!(has_op(&mut eng, OpKind::Program, Space::Internal, layout::RECORD), "mark written");
    assert!(!unfinished_app(&mut eng), "area finished on the second run");
}

// --- the gate refusals --------------------------------------------------------------------------

#[test]
fn write_without_a_check_is_not_checked() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    assert_eq!(write(&mut eng, Area::App, 0, &img, zlib(&img)).unwrap_err().0, Reason::NotChecked);
}

#[test]
fn write_below_the_battery_floor_is_refused() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    eng.device_mut().battery_mv = Some(3000);
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap_err(), (Reason::BatteryLow, 3000));
}

#[test]
fn write_with_no_battery_reading_is_refused() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    eng.device_mut().battery_mv = None;
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap_err(), (Reason::BatteryLow, 0));
}

#[test]
fn write_without_a_backup_proof_is_not_ready() {
    let mut eng = fresh();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap_err().0, Reason::NotReady);
}

#[test]
fn write_with_a_dead_chip_is_a_flash_fault() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    eng.device_mut().chip_id = 0;
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap_err(), (Reason::FlashFault, 0));
}

#[test]
fn write_with_a_loud_bus_has_a_reason_of_its_own() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    eng.device_mut().spi1_quiet = false;
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap_err(), (Reason::BusBusy, 0));
}

#[test]
fn a_write_refused_for_a_flash_that_does_not_answer_does_not_block_a_later_commit() {
    let mut eng = ready();
    let app = app_image(1000);
    check(&mut eng, Area::App, 0, &app, zlib(&app)).unwrap();
    write(&mut eng, Area::App, 0, &app, zlib(&app)).unwrap();
    let img = fpga_image(PAGE);
    check(&mut eng, Area::FpgaA, 0, &img, zlib(&img)).unwrap();
    eng.device_mut().jedec_fpga = [0xFF; 3];
    eng.device_mut().fail_erase_addr = Some(0);
    write(&mut eng, Area::FpgaA, 0, &img, zlib(&img)).unwrap_err();
    // the chip answers again
    eng.device_mut().jedec_fpga = Fake::new().jedec_fpga;

    let mut boot = pattern(PAGE);
    let marker_at = formats::BOOT_MARKER_AT - layout::FLASH_BASE;
    let words = [
        (0, layout::RAM_END),
        (4, layout::FLASH_BASE + 0x145),
        (marker_at, formats::BOOT_MARKER[0]),
        (marker_at + 4, formats::BOOT_MARKER[1]),
    ];
    for (at, word) in words {
        boot[at as usize..at as usize + 4].copy_from_slice(&word.to_le_bytes());
    }
    let (total_length, total_crc) = (PAGE, zlib(&boot));
    for (index, data) in boot.chunks(DATA_MAX).enumerate() {
        let offset = (index * DATA_MAX) as u32;
        let area = Area::Boot;
        let chunk = Chunk { area, flags: 0, start: 0, offset, total_length, total_crc, data };
        assert!(matches!(eng.handle(Request::Boot(chunk)), Reply::Boot(_)));
    }
    let commit = Request::Commit { length: total_length, crc: total_crc };
    assert_eq!(eng.handle(commit), Reply::Committed);
}

// --- the check refusals -------------------------------------------------------------------------

#[test]
fn check_of_the_internal_flash_is_read_only() {
    let mut eng = ready();
    let data = pattern(16);
    assert_eq!(
        check(&mut eng, Area::Internal, 0, &data, zlib(&data)).unwrap_err().0,
        Reason::ReadOnly
    );
}

#[test]
fn check_of_the_status_page_is_read_only() {
    let mut eng = ready();
    let data = pattern(16);
    assert_eq!(
        check(&mut eng, Area::Status, 0, &data, zlib(&data)).unwrap_err().0,
        Reason::ReadOnly
    );
}

#[test]
fn check_of_app_at_a_nonzero_start_is_out_of_range() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    assert_eq!(
        check(&mut eng, Area::App, PAGE, &img, zlib(&img)).unwrap_err().0,
        Reason::OutOfRange
    );
}

#[test]
fn bad_app_vectors_are_not_ready() {
    let mut eng = ready();
    let mut img = app_image(PAGE + 100);
    img[0..4].copy_from_slice(&0u32.to_le_bytes()); // stack pointer 0, still a valid CRC
    let crc = zlib(&img);
    assert_eq!(check(&mut eng, Area::App, 0, &img, crc).unwrap_err().0, Reason::NotReady);
}

#[test]
fn a_foreign_fpga_header_is_not_ready() {
    let mut eng = ready();
    let mut img = fpga_image(3 * WINDOW);
    img[0x20] ^= 0xFF; // break the own-image magic
    let crc = zlib(&img);
    assert_eq!(check(&mut eng, Area::FpgaA, 0, &img, crc).unwrap_err().0, Reason::NotReady);
}

#[test]
fn a_wrong_check_crc_is_a_mismatch() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    assert_eq!(
        check(&mut eng, Area::App, 0, &img, zlib(&img) ^ 1).unwrap_err().0,
        Reason::CrcMismatch
    );
}

// --- the session rules --------------------------------------------------------------------------

#[test]
fn hello_starts_a_session_that_needs_its_own_proof_and_check() {
    let mut eng = ready();
    let sector = pattern(2 * layout::DRIVE_SECTOR);
    let crc = zlib(&sector);
    // the link drops inside a CHECK, then after a passed one: each time HELLO, then PROOF, is taken
    let half = layout::DRIVE_SECTOR as usize;
    let piece = Chunk {
        area: Area::Drive,
        flags: 0,
        start: 0,
        offset: 0,
        total_length: sector.len() as u32,
        total_crc: crc,
        data: &sector[..DATA_MAX.min(half)],
    };
    assert!(matches!(eng.handle(Request::Check(piece)), Reply::Check(_)));
    for _ in 0..2 {
        assert!(matches!(eng.handle(Request::Hello { protocol: 1 }), Reply::Hello(_)));
        assert_eq!(
            write(&mut eng, Area::Drive, 0, &sector, crc).unwrap_err().0,
            Reason::NotChecked,
            "a CHECK outlived its session"
        );
        assert!(!eng.proof_ok, "a proof outlived its session");
        prove(&mut eng);
        check(&mut eng, Area::Drive, 0, &sector, crc).unwrap();
    }
    assert_eq!(write(&mut eng, Area::Drive, 0, &sector, crc).unwrap().stage, Stage::Done);
}

#[test]
fn what_one_check_found_equal_never_skips_a_unit_of_the_next_write() {
    let mut eng = ready();
    let old = pattern(2 * layout::DRIVE_SECTOR);
    check(&mut eng, Area::Drive, 0, &old, zlib(&old)).unwrap();
    write(&mut eng, Area::Drive, 0, &old, zlib(&old)).unwrap();
    // a CHECK that finds both sectors equal, then a CHECK of other data, refused at its end
    check(&mut eng, Area::Drive, 0, &old, zlib(&old)).unwrap();
    let new: Bytes = old.iter().map(|b| b ^ 0x0F).collect();
    let crc = zlib(&new);
    assert_eq!(check(&mut eng, Area::Drive, 0, &new, !crc).unwrap_err().0, Reason::CrcMismatch);
    assert_eq!(
        write(&mut eng, Area::Drive, 0, &old, zlib(&old)).unwrap_err().0,
        Reason::NotChecked
    );
    check(&mut eng, Area::Drive, 0, &new, crc).unwrap();
    assert_eq!(write(&mut eng, Area::Drive, 0, &new, crc).unwrap().stage, Stage::Done);
    assert!(drive_bytes(&mut eng, 0, new.len()) == new, "a unit was skipped on old equality");
}

#[test]
fn hello_in_an_app_write_keeps_the_area_unfinished_and_writable() {
    let mut eng = ready();
    let img = thin_app();
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    write_range(&mut eng, Area::App, &img, crc, 0, PAGE as usize);
    let Reply::Hello(hello) = eng.handle(Request::Hello { protocol: 1 }) else {
        panic!("no HELLO reply");
    };
    assert!(hello.unfinished.contains(Area::App), "HELLO forgot the unfinished area");
    prove(&mut eng);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    assert_eq!(write(&mut eng, Area::App, 0, &img, crc).unwrap().stage, Stage::Done);
    assert!(eng.device_mut().app_valid().is_some(), "not valid after the second write");
}

#[test]
fn ownership_is_read_once_per_loader_start() {
    let mut eng = ready();
    assert!(matches!(eng.handle(Request::Hello { protocol: 1 }), Reply::Hello(_)));
    let img = app_image(PAGE + 100);
    check(&mut eng, Area::App, 0, &img, zlib(&img)).unwrap();
    assert_eq!(eng.device_mut().ours_calls, 1, "is_ours asked once and cached");
}

#[test]
fn crc_and_proof_while_a_check_is_open_are_wrong_phase() {
    let mut eng = ready();
    let img = app_image(PAGE + 100);
    let crc = zlib(&img);
    // open a multi-piece CHECK and stop before the last piece
    let chunk = Chunk {
        area: Area::App,
        flags: 0,
        start: 0,
        offset: 0,
        total_length: img.len() as u32,
        total_crc: crc,
        data: &img[..DATA_MAX],
    };
    assert!(matches!(eng.handle(Request::Check(chunk)), Reply::Check(_)));
    assert_eq!(phase(&mut eng), Phase::Checking);
    let range = Range { area: Area::Internal, offset: 0, length: 16 };
    match eng.handle(Request::Crc(range)) {
        Reply::Error { reason, .. } => assert_eq!(reason, Reason::WrongPhase),
        other => panic!("{other:?}"),
    }
    match eng.handle(Request::Proof { crc: 0 }) {
        Reply::Error { reason, .. } => assert_eq!(reason, Reason::WrongPhase),
        other => panic!("{other:?}"),
    }
}

#[test]
fn write_data_that_differ_from_the_check_are_refused_before_any_erase() {
    let mut eng = ready();
    let good = app_image(PAGE + 100);
    let crc = zlib(&good);
    check(&mut eng, Area::App, 0, &good, crc).unwrap();
    // same length and stated CRC, different bytes: caught at the first window, no flash touched
    let mut other = good.clone();
    other[10] ^= 0xFF;
    let (reason, detail) = write(&mut eng, Area::App, 0, &other, crc).unwrap_err();
    assert_eq!((reason, detail), (Reason::CrcMismatch, 0));
    assert!(eng.device_mut().ops.is_empty(), "flash touched before the mismatch was caught");
}

fn phase(eng: &mut Engine<'static, Fake>) -> Phase {
    match eng.handle(Request::Status) {
        Reply::Status(s) => s.phase,
        other => panic!("status {other:?}"),
    }
}

// --- a power cut after every single erase and program ---
//
// The double logs every erase and program and can tear one before it, halfway through it or after
// it (see double.rs `Torn`). A power cut loses the loader's RAM, so the second run is a fresh
// session (`persisted` keeps the flash only): HELLO, a new proof, a new CHECK, then WRITE. Small
// images keep the operation count low; APP has two pages (the "only the missing unit" rule needs
// more than one), FPGA_A one 64 KB block. The judge is the firmware's own reader, not a copy of it.

/// A thin two-page APP image: valid vectors in page 0, a marker word in page 1, every other word
/// erased, so an undisturbed write is a handful of operations.
fn thin_app() -> Bytes {
    let base = areas::geometry(Area::App).start;
    let mut img = std::vec![0xFFu8; (PAGE + 16) as usize];
    img[0..4].copy_from_slice(&0x2000_1000u32.to_le_bytes());
    img[4..8].copy_from_slice(&(base + 9).to_le_bytes());
    img[PAGE as usize..PAGE as usize + 8].copy_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
    img
}

/// A thin FPGA_A image inside one 64 KB block: the own-image header and one data word, the rest
/// erased.
fn thin_fpga() -> Bytes {
    let mut img = std::vec![0xFFu8; 1024];
    img[0x20..0x24].copy_from_slice(&[0xCC, 0x55, 0xAA, 0x33]);
    img[0x38..0x3C].copy_from_slice(&[0xC3, 0, 0, 6]);
    img[0x3F] |= 1;
    img[0x100..0x104].copy_from_slice(&[9, 8, 7, 6]);
    img[image::HELD_AT + 0x7C..image::HELD_END].copy_from_slice(&[5, 4, 3, 2]);
    seal_first_frame(&mut img);
    img
}

/// The range of the write the engine is allowed to touch: APP is the image pages and the record
/// page of the internal flash; nothing else, in no space.
fn in_app_area(op: &Op) -> bool {
    let base = areas::geometry(Area::App).start;
    let end = op.addr.saturating_add(op.len);
    op.space == Space::Internal
        && ((op.addr >= base && end <= base + layout::APP_MAX)
            || (op.addr >= layout::RECORD_PAGE && end <= layout::RECORD_PAGE + PAGE))
}

/// FPGA_A is slot A of the SPI1 chip and nothing else.
fn in_fpga_area(op: &Op) -> bool {
    op.space == Space::Spi1 && op.addr.saturating_add(op.len) <= image::SLOT_A_END
}

/// The number of flash operations of an undisturbed write of `img` to `area`.
fn undisturbed_ops(area: Area, img: &[u8], crc: u32) -> usize {
    let mut eng = ready();
    check(&mut eng, area, 0, img, crc).unwrap();
    write(&mut eng, area, 0, img, crc).unwrap();
    eng.device_mut().ops.len()
}

/// The page `k` of the APP image already holds, byte for byte, what a finished write would leave.
fn app_page_correct(flash: &mut Fake, img: &[u8], k: usize) -> bool {
    let base = areas::geometry(Area::App).start;
    let mut have = [0u8; PAGE as usize];
    flash.read(Space::Internal, base + k as u32 * PAGE, &mut have).unwrap();
    let mut want = [0xFFu8; PAGE as usize];
    let from = k * PAGE as usize;
    let to = img.len().min(from + PAGE as usize);
    want[..to - from].copy_from_slice(&img[from..to]);
    have == want
}

#[test]
fn a_cut_after_every_app_operation_leaves_no_valid_record_unless_whole() {
    let img = thin_app();
    let crc = zlib(&img);
    let ops_len = undisturbed_ops(Area::App, &img, crc);
    assert!(ops_len > 3, "the write has several operations");
    let base = areas::geometry(Area::App).start;
    for at in 0..ops_len {
        for torn in [Torn::Before, Torn::Half, Torn::After] {
            let tag = std::format!("op {at} {torn:?}");
            let mut eng = ready();
            check(&mut eng, Area::App, 0, &img, crc).unwrap();
            eng.device_mut().cut = Some((at, torn));
            let _ = write(&mut eng, Area::App, 0, &img, crc);
            // the image is whole only when the very last operation (the record's magic) lands in
            // full before the power goes; then and only then does the bootloader's reader accept it
            let whole = at == ops_len - 1 && torn == Torn::After;
            assert_eq!(eng.device_mut().app_valid().is_some(), whole, "{tag}: record");
            assert!(eng.device_mut().ops.iter().all(in_app_area), "{tag}: left the APP area");
            // a power cut: RAM is gone, the flash stays; a fresh session repairs it
            let mut before = eng.device_mut().persisted();
            let mut eng2 = ready_over(eng.device_mut().persisted());
            check(&mut eng2, Area::App, 0, &img, crc).unwrap();
            assert_eq!(
                write(&mut eng2, Area::App, 0, &img, crc).unwrap().stage,
                Stage::Done,
                "{tag}"
            );
            assert!(eng2.device_mut().app_valid().is_some(), "{tag}: second run not valid");
            // only the units that are not right yet are erased: a page already whole is left alone
            for k in 0..img.len().div_ceil(PAGE as usize) {
                if app_page_correct(&mut before, &img, k) {
                    let addr = base + k as u32 * PAGE;
                    assert!(
                        !has_op(&mut eng2, OpKind::Erase, Space::Internal, addr),
                        "{tag}: a correct page {k} was erased again"
                    );
                }
            }
        }
    }
}

#[test]
fn a_cut_after_every_fpga_a_operation_leaves_a_first_frame_that_fails_unless_whole() {
    let img = thin_fpga();
    let crc = zlib(&img);
    let ops_len = undisturbed_ops(Area::FpgaA, &img, crc);
    assert!(ops_len > 2, "the write has several operations");
    for at in 0..ops_len {
        for torn in [Torn::Before, Torn::Half, Torn::After] {
            let tag = std::format!("op {at} {torn:?}");
            let mut eng = ready();
            check(&mut eng, Area::FpgaA, 0, &img, crc).unwrap();
            eng.device_mut().cut = Some((at, torn));
            let _ = write(&mut eng, Area::FpgaA, 0, &img, crc);
            // the held bytes are written last: the frame is whole only when they land in full
            let whole = at == ops_len - 1 && torn == Torn::After;
            assert_eq!(eng.device_mut().fpga_first_frame_is_whole(), whole, "{tag}: first frame");
            assert!(eng.device_mut().ops.iter().all(in_fpga_area), "{tag}: left slot A");
            // a power cut: a fresh session repairs it; the block (the only unit) is re-erased
            let mut eng2 = ready_over(eng.device_mut().persisted());
            check(&mut eng2, Area::FpgaA, 0, &img, crc).unwrap();
            assert_eq!(
                write(&mut eng2, Area::FpgaA, 0, &img, crc).unwrap().stage,
                Stage::Done,
                "{tag}"
            );
            assert!(eng2.device_mut().fpga_first_frame_is_whole(), "{tag}: second run");
            let erased = has_op(&mut eng2, OpKind::Erase, Space::Spi1, 0);
            assert_eq!(erased, !whole, "{tag}: a slot that is not the image is written anew");
            assert!(
                eng2.device_mut().ops.iter().all(in_fpga_area),
                "{tag}: second run left slot A"
            );
        }
    }
}

/// Whether the mark of `area` says "a whole image is here", asked from the firmware's own reader.
fn marked_valid(flash: &Fake, area: Area) -> bool {
    if area == Area::App { flash.app_valid().is_some() } else { flash.fpga_first_frame_is_whole() }
}

/// The usual case: the unit holds an older valid image. The FPGA would load a slot whose first
/// frame is right over mixed data behind it: whatever the cut, a mark that says "valid" stands on
/// the whole old image or on the whole new one.
#[test]
fn a_cut_over_an_older_image_never_leaves_a_mark_on_mixed_data() {
    let mut old_app = thin_app();
    old_app[0x200..0x204].copy_from_slice(&[7; 4]);
    old_app[PAGE as usize..PAGE as usize + 4].copy_from_slice(&[9; 4]);
    let block = image::BLOCK as usize;
    let mut new_fpga = thin_fpga();
    new_fpga.resize(block + 64, 0xFF);
    new_fpga[block..block + 4].copy_from_slice(&[4, 3, 2, 1]);
    let mut old_fpga = new_fpga.clone();
    old_fpga[0x200..0x204].copy_from_slice(&[7; 4]);
    seal_first_frame(&mut old_fpga);
    old_fpga[block..block + 4].copy_from_slice(&[5; 4]);
    for (area, old, new) in [(Area::App, old_app, thin_app()), (Area::FpgaA, old_fpga, new_fpga)] {
        let (geo, crc) = (areas::geometry(area), zlib(&new));
        let mut unit = ready();
        check(&mut unit, area, 0, &old, zlib(&old)).unwrap();
        write(&mut unit, area, 0, &old, zlib(&old)).unwrap();
        let mut run = |cut| {
            let mut eng = ready_over(unit.device_mut().persisted());
            check(&mut eng, area, 0, &new, crc).unwrap();
            eng.device_mut().cut = cut;
            let _ = write(&mut eng, area, 0, &new, crc);
            eng
        };
        let ops_len = run(None).device_mut().ops.len();
        assert!(ops_len > 5, "both units of {area:?} are written");
        let mut mixed = 0;
        // the FPGA image has 260 operations, all but a few of them page programs of block 0: every
        // cut near both ends and each 32nd between them
        for at in (0..ops_len).filter(|at| *at < 6 || at + 6 >= ops_len || at % 32 == 0) {
            for torn in [Torn::Before, Torn::Half, Torn::After] {
                let tag = std::format!("{area:?} op {at} {torn:?}");
                let mut eng = run(Some((at, torn)));
                let mut flash = eng.device_mut().persisted();
                let mut have = std::vec![0u8; new.len()];
                flash.read(geo.space, geo.start, &mut have).unwrap();
                let valid = marked_valid(&flash, area);
                assert!(!valid || have == old || have == new, "{tag}: a mark on mixed data");
                mixed += usize::from(have != old && have != new);
                let untouched = at == 0 && torn == Torn::Before;
                let whole = at == ops_len - 1 && torn == Torn::After;
                assert!(valid || !(untouched || whole), "{tag}: a whole image without its mark");
                let mut again = ready_over(flash);
                check(&mut again, area, 0, &new, crc).unwrap();
                assert_eq!(write(&mut again, area, 0, &new, crc).unwrap().stage, Stage::Done);
                assert!(marked_valid(again.device_mut(), area), "{tag}: second run not valid");
            }
        }
        assert!(mixed > 5, "{area:?}: the cuts leave mixed data to judge");
    }
}

/// A power cut in a WRITE of slot A over another image, `at` = the operation it hits of so many.
/// The FPGA finds a slot that fails, with a preamble (then it goes on to slot B) or without; the
/// held bytes are erased. A new install writes the whole image.
fn slot_a_after_a_cut(at: impl Fn(usize) -> (usize, Torn), preamble: bool) {
    let new = fpga_image(image::BLOCK + WINDOW);
    let mut old: Bytes = new.iter().map(|byte| byte ^ 0x55).collect();
    old[..0x100].copy_from_slice(&new[..0x100]);
    seal_first_frame(&mut old);
    let ops = undisturbed_ops(Area::FpgaA, &new, zlib(&new));
    let mut eng = ready();
    check(&mut eng, Area::FpgaA, 0, &old, zlib(&old)).unwrap();
    write(&mut eng, Area::FpgaA, 0, &old, zlib(&old)).unwrap();
    assert!(eng.device_mut().fpga_first_frame_is_whole(), "the image before");

    let mut eng = ready_over(eng.device_mut().persisted());
    check(&mut eng, Area::FpgaA, 0, &new, zlib(&new)).unwrap();
    eng.device_mut().cut = Some(at(ops));
    assert!(write(&mut eng, Area::FpgaA, 0, &new, zlib(&new)).is_err());
    let mut flash = eng.device_mut().persisted();
    assert!(!flash.fpga_first_frame_is_whole());
    let mut start = [0; image::HELD_END];
    flash.read(Space::Spi1, 0, &mut start).unwrap();
    assert_eq!(start[0x20..0x24] == [0xCC, 0x55, 0xAA, 0x33], preamble);
    assert_eq!(start[image::HELD_AT..], [0xFF; image::HELD_LEN]);

    let mut eng = ready_over(flash);
    check(&mut eng, Area::FpgaA, 0, &new, zlib(&new)).unwrap();
    write(&mut eng, Area::FpgaA, 0, &new, zlib(&new)).unwrap();
    let mut have = std::vec![0; new.len()];
    eng.device_mut().read(Space::Spi1, 0, &mut have).unwrap();
    assert!(have == new, "the new install");
}

#[test]
fn a_cut_after_the_erase_of_block_0_leaves_slot_a_without_a_preamble() {
    slot_a_after_a_cut(|_| (0, Torn::After), false);
}

#[test]
fn a_cut_after_page_0_leaves_a_slot_a_that_fails_behind_its_preamble() {
    slot_a_after_a_cut(|_| (1, Torn::After), true);
}

#[test]
fn a_cut_in_the_body_leaves_a_slot_a_that_fails_behind_its_preamble() {
    slot_a_after_a_cut(|ops| (ops / 2, Torn::Half), true);
}

#[test]
fn a_cut_before_the_held_bytes_leaves_a_slot_a_that_fails_behind_its_preamble() {
    slot_a_after_a_cut(|ops| (ops - 1, Torn::Before), true);
}

// --- a lost link keeps the RAM; STATUS names the unfinished area; the write goes on ---

/// Feed the bytes `[from, to)` of a WRITE in `DATA_MAX` pieces (a link that drops lets the host
/// stop at a window boundary and later resume from the same offset); the last progress.
fn write_range(
    eng: &mut Engine<'static, Fake>,
    area: Area,
    data: &[u8],
    crc: u32,
    from: usize,
    to: usize,
) -> Progress {
    let total = data.len() as u32;
    let mut offset = from as u32;
    loop {
        let pfrom = offset as usize;
        let pto = (pfrom + DATA_MAX).min(to);
        let chunk = Chunk {
            area,
            flags: 0,
            start: 0,
            offset,
            total_length: total,
            total_crc: crc,
            data: &data[pfrom..pto],
        };
        let p = match eng.handle(Request::Write(chunk)) {
            Reply::Write(p) => p,
            other => panic!("write: {other:?}"),
        };
        offset = p.next_offset;
        if p.stage == Stage::Done || offset as usize >= to {
            return p;
        }
    }
}

#[test]
fn a_lost_link_mid_app_write_keeps_the_ram_and_status_names_the_area_then_the_write_goes_on() {
    let mut eng = ready();
    let img = thin_app();
    let crc = zlib(&img);
    check(&mut eng, Area::App, 0, &img, crc).unwrap();
    // the host sends page 0, then the link drops before page 1 (no fault, no power cut)
    let first = PAGE as usize;
    assert_eq!(write_range(&mut eng, Area::App, &img, crc, 0, first).stage, Stage::More);
    // the loader keeps its RAM: STATUS names the unfinished area and the offset reached
    match eng.handle(Request::Status) {
        Reply::Status(s) => {
            assert!(s.unfinished.contains(Area::App), "area not reported unfinished");
            assert_eq!(s.area, Some(Area::App));
            assert_eq!(s.phase, Phase::Writing);
            assert_eq!(s.next_offset, PAGE, "offset of the resumed write");
        }
        other => panic!("status {other:?}"),
    }
    assert!(eng.device_mut().app_valid().is_none(), "valid before the write finished");
    // the link is back: the same WRITE goes on from where it stopped and ends valid
    let base = areas::geometry(Area::App).start;
    eng.device_mut().ops.clear();
    assert_eq!(write_range(&mut eng, Area::App, &img, crc, first, img.len()).stage, Stage::Done);
    assert!(eng.device_mut().app_valid().is_some(), "not valid after the write went on");
    assert!(!has_op(&mut eng, OpKind::Erase, Space::Internal, base), "page 0 written again");
    assert!(
        has_op(&mut eng, OpKind::Erase, Space::Internal, base + PAGE),
        "the missing page 1 not written"
    );
}

#[test]
fn a_lost_link_mid_fpga_a_write_keeps_the_ram_and_status_names_the_area_then_the_write_goes_on() {
    let mut eng = ready();
    // two 4 KB windows of block 0, so the link can drop at the window boundary
    let mut img = thin_fpga();
    img.resize((WINDOW + 64) as usize, 0xFF);
    img[WINDOW as usize..WINDOW as usize + 4].copy_from_slice(&[4, 3, 2, 1]);
    let crc = zlib(&img);
    check(&mut eng, Area::FpgaA, 0, &img, crc).unwrap();
    let first = WINDOW as usize;
    assert_eq!(write_range(&mut eng, Area::FpgaA, &img, crc, 0, first).stage, Stage::More);
    match eng.handle(Request::Status) {
        Reply::Status(s) => {
            assert!(s.unfinished.contains(Area::FpgaA));
            assert_eq!(s.area, Some(Area::FpgaA));
            assert_eq!(s.phase, Phase::Writing);
            assert_eq!(s.next_offset, WINDOW);
        }
        other => panic!("status {other:?}"),
    }
    assert!(!eng.device_mut().fpga_first_frame_is_whole(), "whole before the write finished");
    assert_eq!(write_range(&mut eng, Area::FpgaA, &img, crc, first, img.len()).stage, Stage::Done);
    assert!(eng.device_mut().fpga_first_frame_is_whole(), "not whole after the write went on");
}

/// The bootloader is whole in these states, so the unit starts again.
#[test]
fn an_unfinished_area_other_than_boot_lets_the_unit_switch_off() {
    assert!(ready().may_switch_off_idle(), "nothing begun");
    let mark = [
        (Area::App, thin_app(), layout::RECORD_PAGE),
        (Area::FpgaA, thin_fpga(), areas::geometry(Area::FpgaA).start),
        (Area::Drive, pattern(layout::DRIVE_SECTOR), areas::geometry(Area::Drive).start),
    ];
    for (area, img, first_erase) in mark {
        let mut eng = ready();
        check(&mut eng, area, 0, &img, zlib(&img)).unwrap();
        eng.device_mut().fail_erase_addr = Some(first_erase);
        let err = write(&mut eng, area, 0, &img, zlib(&img)).unwrap_err();
        assert_eq!(err, (Reason::FlashFault, first_erase), "{area:?}");
        assert!(eng.unfinished.contains(area), "{area:?}");
        assert!(eng.may_switch_off_idle(), "{area:?}");
    }
}

// The read, CRC, HELLO, STATUS and area-table tests, on the flash double: content is seeded with
// `device_mut().program` (a program ANDs into an all-0xFF map, so it writes the exact bytes), and
// the engine answers RESET and OFF directly.

/// A fresh engine over a double whose layout is NOT ours (writes forbidden, everything read-only):
/// page 0 erased, so no marker, and no app record.
pub(super) fn fresh_not_ours() -> Engine<'static, Fake> {
    let mut device = Fake::new();
    device.set_up_erased(layout::FLASH_BASE);
    let device = device.persisted();
    Engine::new(device, LOADER_IMAGE, Box::leak(Box::new(Scratch::new())))
}

#[test]
fn area_table_is_read_only_off_our_layout() {
    for info in areas::table(false).iter() {
        assert_eq!(info.access, Access::ReadOnly, "{:?} off our layout", info.area);
    }
}

#[test]
fn area_table_access_on_our_layout() {
    let table = areas::table(true);
    let access = |area| table.find(area).unwrap().access;
    assert_eq!(access(Area::Internal), Access::ReadOnly);
    assert_eq!(access(Area::Boot), Access::Whole);
    assert_eq!(access(Area::App), Access::Whole);
    assert_eq!(access(Area::Status), Access::ReadOnly);
    assert_eq!(access(Area::Cal), Access::ReadOnly);
    assert_eq!(access(Area::Opt), Access::ReadOnly);
    assert_eq!(access(Area::Drive), Access::Units);
    assert_eq!(access(Area::FpgaA), Access::Units);
    assert_eq!(access(Area::Gap), Access::ReadOnly);
    assert_eq!(access(Area::FpgaB), Access::UnitsWithFlag);
}

#[test]
fn area_table_matches_the_layout_geometry() {
    let table = areas::table(true);
    for &area in Area::ALL {
        let geo = areas::geometry(area);
        let row = table.find(area).unwrap();
        assert_eq!((row.start, row.length, row.unit_bytes), (geo.start, geo.size, geo.unit));
    }
    // Internal spans the flash up to the end of the calibration pages.
    let internal = areas::geometry(Area::Internal);
    assert_eq!(internal.start, layout::FLASH_BASE);
    assert_eq!(internal.size, layout::CALIBRATION.end - layout::FLASH_BASE);
}

#[test]
fn hello_reports_our_layout_and_the_passed_ids() {
    let mut eng = fresh();
    let Reply::Hello(hello) =
        eng.handle(Request::Hello { protocol: crate::protocol::PROTOCOL_VERSION })
    else {
        panic!("HELLO answers HELLO");
    };
    assert_eq!(hello.protocol, crate::protocol::PROTOCOL_VERSION);
    assert_eq!(hello.loader_version, crate::image_header::LOADER_VERSION);
    assert_eq!(hello.battery_mv, 4000);
    assert_eq!(hello.chip_id, 0x1234_5678);
    assert_eq!(hello.jedec_drive, [0xC8, 0x40, 0x17]);
    assert_eq!(hello.jedec_fpga, Some([0xC8, 0x40, 0x15]));
    assert_eq!(hello.areas.find(Area::App).unwrap().access, Access::Whole);
}

/// The fault: a backup of a board with another drive chip stops at the drive, or stores bytes that
/// a small chip repeats, and the owner has no copy of the rest.
#[test]
fn hello_names_the_drive_as_unreadable_only_when_its_chip_is_too_small_or_silent() {
    let first = Range { area: Area::Drive, offset: 0, length: 4 };
    for (id, reads) in [
        ([0xC8, 0x40, 0x17], true),
        ([0xEF, 0x40, 0x17], true),
        ([0xEF, 0x40, 0x16], false),
        ([0xFF; 3], false),
    ] {
        let mut eng = fresh_not_ours();
        eng.device_mut().jedec_drive = id;
        let Reply::Hello(hello) = eng.handle(Request::Hello { protocol: 1 }) else {
            panic!("HELLO answers HELLO");
        };
        assert_eq!(hello.jedec_drive, id);
        for &area in Area::ALL {
            let left_out = area == Area::Drive && !reads;
            assert_eq!(hello.unreadable.contains(area), left_out, "{area:?} {id:02X?}");
        }
        let read = eng.handle(Request::Read(first));
        assert_eq!(matches!(read, Reply::Read(_)), reads, "{id:02X?}");
    }
}

/// The fault: HELLO clocks the flash while the FPGA loads from it, so the FPGA loads wrong bits and
/// the scope has no picture.
#[test]
fn hello_asks_the_fpga_flash_for_its_id_only_on_a_quiet_bus() {
    let fpga_areas = [Area::FpgaA, Area::Gap, Area::FpgaB];
    for (quiet, id, unread) in [
        (true, [0xC8, 0x40, 0x15], false),
        (true, [0xFF; 3], true),
        (false, [0xC8, 0x40, 0x15], true),
    ] {
        let mut eng = fresh_not_ours();
        eng.device_mut().spi1_quiet = quiet;
        eng.device_mut().jedec_fpga = id;
        let Reply::Hello(hello) = eng.handle(Request::Hello { protocol: 1 }) else {
            panic!("HELLO answers HELLO");
        };
        assert_eq!(hello.jedec_fpga, quiet.then_some(id));
        for &area in Area::ALL {
            let left_out = unread && fpga_areas.contains(&area);
            assert_eq!(hello.unreadable.contains(area), left_out, "{area:?} {quiet} {id:02X?}");
        }
        assert_eq!(eng.device_mut().fpga_id_reads, u32::from(quiet));
    }
}

#[test]
fn hello_is_read_only_off_our_layout() {
    let mut eng = fresh_not_ours();
    let Reply::Hello(hello) = eng.handle(Request::Hello { protocol: 1 }) else {
        panic!("HELLO answers HELLO");
    };
    assert!(hello.areas.iter().all(|info| info.access == Access::ReadOnly));
}

#[test]
fn status_is_idle() {
    let status = match fresh().handle(Request::Status) {
        Reply::Status(status) => status,
        other => panic!("STATUS answered with {other:?}"),
    };
    assert_eq!(status.phase, Phase::Idle);
    assert_eq!(status.area, None);
    assert_eq!(status.next_offset, 0);
}

#[test]
fn read_of_the_app_area_returns_flash_bytes() {
    let mut eng = fresh();
    let bytes: Bytes = (0..256u32).map(|n| n as u8).collect();
    let start = areas::geometry(Area::App).start;
    eng.device_mut().set_up_bytes(Space::Internal, start, &bytes).unwrap();
    let range = Range { area: Area::App, offset: 0, length: 256 };
    assert_eq!(eng.handle(Request::Read(range)), Reply::Read(&bytes));
}

#[test]
fn read_of_the_drive_returns_drive_bytes() {
    let mut eng = fresh();
    let bytes: Bytes = (0..64u32).map(|n| (n + 4096) as u8).collect();
    let addr = areas::geometry(Area::Drive).start + 4096;
    eng.device_mut().set_up_bytes(Space::Spi0, addr, &bytes).unwrap();
    let range = Range { area: Area::Drive, offset: 4096, length: 64 };
    assert_eq!(eng.handle(Request::Read(range)), Reply::Read(&bytes));
}

#[test]
fn crc_of_the_internal_area_matches_zlib() {
    let mut eng = fresh();
    let bytes: Bytes = (0..256u32).map(|n| (n * 7) as u8).collect(); // length a multiple of 4
    let start = areas::geometry(Area::Internal).start;
    eng.device_mut().set_up_erased(start);
    eng.device_mut().set_up_bytes(Space::Internal, start, &bytes).unwrap();
    let range = Range { area: Area::Internal, offset: 0, length: 256 };
    assert_eq!(eng.handle(Request::Crc(range)), Reply::Crc { crc: zlib(&bytes) });
}

#[test]
fn crc_of_the_drive_matches_zlib() {
    let mut eng = fresh();
    let bytes: Bytes = (0..1000u32).map(|n| n as u8).collect();
    let start = areas::geometry(Area::Drive).start;
    eng.device_mut().set_up_bytes(Space::Spi0, start, &bytes).unwrap();
    let range = Range { area: Area::Drive, offset: 0, length: 1000 };
    assert_eq!(eng.handle(Request::Crc(range)), Reply::Crc { crc: zlib(&bytes) });
}

#[test]
fn a_fault_in_an_fpga_read_is_answered_with_its_address_by_read_crc_and_check() {
    let start = areas::geometry(Area::FpgaB).start;
    let fault =
        |request_kind, detail| Reply::Error { reason: Reason::FlashFault, request_kind, detail };
    let mut eng = ready();
    eng.device_mut().fail_read = Some((Space::Spi1, start + 0x1801));
    let at = |offset, length| Range { area: Area::FpgaB, offset, length };
    assert_eq!(eng.handle(Request::Read(at(0x1800, 1024))), fault(3, start + 0x1800));
    assert!(matches!(eng.handle(Request::Read(at(0x1400, 1024))), Reply::Read(_)));
    // CRC and CHECK read in pieces of 1 KB: the address is that of the piece
    assert_eq!(eng.handle(Request::Crc(at(0, 0x4000))), fault(2, start + 0x1800));
    let img = fpga_image(0x4000);
    // equal up to the fault, so the compare gets there
    eng.device_mut().set_up_bytes(Space::Spi1, start, &img).unwrap();
    let refused = check(&mut eng, Area::FpgaB, 0, &img, zlib(&img)).unwrap_err();
    assert_eq!(refused, (Reason::FlashFault, start + 0x1800));
}

#[test]
fn a_read_past_the_area_is_refused() {
    // offset + length spills past the end without overflowing and with a length within the area, so
    // the refusal is OutOfRange rather than BadPayload.
    let mut eng = fresh();
    let size = areas::geometry(Area::Opt).size;
    let range = Range { area: Area::Opt, offset: size - 4, length: 8 };
    assert!(matches!(
        eng.handle(Request::Read(range)),
        Reply::Error { reason: Reason::OutOfRange, .. }
    ));
}

#[test]
fn reset_and_off_open_the_matching_action() {
    let mut eng = fresh();
    assert_eq!(eng.handle(Request::Reset), Reply::Reset);
    assert_eq!(eng.handle(Request::Off), Reply::Off);
}

#[test]
fn image_names_the_bytes_that_run_at_the_time_of_the_request() {
    let mut eng = fresh();
    let bytes = LOADER_IMAGE.read_only;
    let want = RunningImage {
        length: 72,
        header_crc: 0xA5A5_A501,
        read_only_length: 64,
        read_only_crc: zlib(bytes),
    };
    assert_eq!(eng.handle(Request::Image), Reply::Image(want));
    let mut changed = bytes.to_vec();
    changed[50] ^= 1;
    let read_only_crc = zlib(&changed);
    eng.image.read_only = changed.leak();
    assert_eq!(eng.handle(Request::Image), Reply::Image(RunningImage { read_only_crc, ..want }));
}
