//! Host tests of the stream rules piece by piece: FPGA slot B with and without its flag, the
//! resync of a CHECK and of a WRITE after a piece the engine refuses, a stream whose length is no
//! multiple of 4, the kind of a continuing piece, and the gates of a WRITE, a CHECK and a READ that
//! no other test passes through.

use super::Engine;
use super::Memories;
use super::double::{Fake, OpKind, zlib};
use super::tests::{Bytes, app_image, fpga_image, pattern, ready};
use crate::areas;
use crate::formats;
use crate::fpga_image as image;
use crate::layout::{self, Space};
use crate::protocol::{
    Area, Chunk, DATA_MAX, Handler, JumpRecord, ORIGINAL, Phase, Progress, Range, Reason, Reply,
    Request, Stage, UNFREEZE,
};

const PAGE: u32 = layout::PAGE;
const WINDOW: u32 = super::WINDOW as u32;

type Answer = Result<Progress, (Reason, u32)>;

/// One stream as the host states it in every piece.
struct Sent<'a> {
    writing: bool,
    area: Area,
    flags: u8,
    data: &'a [u8],
    crc: u32,
}

impl<'a> Sent<'a> {
    fn check(area: Area, data: &'a [u8]) -> Sent<'a> {
        Sent { writing: false, area, flags: 0, data, crc: zlib(data) }
    }

    fn write(area: Area, data: &'a [u8]) -> Sent<'a> {
        Sent { writing: true, ..Sent::check(area, data) }
    }

    /// The piece of up to `DATA_MAX` bytes at `offset`.
    fn piece(&self, eng: &mut Engine<'static, Fake>, offset: u32) -> Answer {
        let from = offset as usize;
        let chunk = Chunk {
            area: self.area,
            flags: self.flags,
            start: 0,
            offset,
            total_length: self.data.len() as u32,
            total_crc: self.crc,
            data: &self.data[from..(from + DATA_MAX).min(self.data.len())],
        };
        let request = if self.writing { Request::Write(chunk) } else { Request::Check(chunk) };
        match eng.handle(request) {
            Reply::Check(p) if !self.writing => Ok(p),
            Reply::Write(p) if self.writing => Ok(p),
            Reply::Error { reason, detail, .. } => Err((reason, detail)),
            other => panic!("unexpected reply {other:?}"),
        }
    }

    /// Every piece from `offset` to the end of the stream.
    fn rest(&self, eng: &mut Engine<'static, Fake>, mut offset: u32) -> Answer {
        loop {
            let p = self.piece(eng, offset)?;
            if p.stage == Stage::Done {
                return Ok(p);
            }
            offset = p.next_offset;
        }
    }
}

fn status(eng: &mut Engine<'static, Fake>) -> (Phase, Option<Area>, u32) {
    match eng.handle(Request::Status) {
        Reply::Status(s) => (s.phase, s.area, s.next_offset),
        other => panic!("status: {other:?}"),
    }
}

fn flash_bytes(eng: &mut Engine<'static, Fake>, space: Space, addr: u32, len: usize) -> Bytes {
    let mut back = std::vec![0u8; len.next_multiple_of(4)];
    eng.device_mut().read(space, addr, &mut back).unwrap();
    back.truncate(len);
    back
}

/// An FPGA image over two 64 KB blocks, the second one partly.
fn two_block_image() -> Bytes {
    fpga_image(image::BLOCK + WINDOW + 64)
}

#[test]
fn fpga_b_with_the_flag_is_written_at_its_slot_with_the_jump_record_behind_it() {
    let slot = areas::geometry(Area::FpgaB);
    assert_ne!(slot.start, 0, "the test is about a slot that does not start the chip");
    let img = two_block_image();
    let mut eng = ready();
    let sent = Sent { flags: UNFREEZE, ..Sent::check(Area::FpgaB, &img) };
    assert_eq!(sent.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    let sent = Sent { writing: true, ..sent };
    assert_eq!(sent.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));

    assert_eq!(flash_bytes(&mut eng, Space::Spi1, slot.start, img.len()), img);
    let inside = slot.start..slot.start + slot.size;
    let ops = &eng.device_mut().ops;
    // outside the slot nothing but the jump record, after everything else
    let (record, ops) = ops.split_last().unwrap();
    assert_eq!((record.kind, record.addr), (OpKind::Program, image::JUMP_RECORD_AT));
    assert!(!ops.is_empty());
    for op in ops {
        assert_eq!(op.space, Space::Spi1, "{op:?}");
        assert!(inside.contains(&op.addr) && op.addr + op.len <= inside.end, "{op:?}");
    }
    // the mark is the last program in the slot: the held bytes of its first frame
    let last = ops.last().unwrap();
    assert_eq!((last.kind, last.addr), (OpKind::Program, slot.start + image::HELD_AT as u32));
    assert_eq!(last.len as usize, image::HELD_LEN);
    // both blocks were erased, each at its own start
    let erased: Bytes = ops.iter().filter(|op| op.kind == OpKind::Erase).map(|_| 0).collect();
    assert_eq!(erased.len(), 2);
    assert!(ops.iter().any(|op| op.kind == OpKind::Erase && op.addr == slot.start + image::BLOCK));
    assert!(!eng.unfinished.contains(Area::FpgaB));
}

#[test]
fn a_second_fpga_block_that_cannot_be_erased_is_a_flash_fault_at_its_address() {
    let block = areas::geometry(Area::FpgaA).start + image::BLOCK;
    let img = two_block_image();
    let mut eng = ready();
    Sent::check(Area::FpgaA, &img).rest(&mut eng, 0).unwrap();
    eng.device_mut().fail_erase_addr = Some(block);
    let answer = Sent::write(Area::FpgaA, &img).rest(&mut eng, 0);
    assert_eq!(answer, Err((Reason::FlashFault, block)));
    // the first block took one erase, the second one all its tries
    assert_eq!(eng.device_mut().erase_calls, 1 + u32::from(super::TRIES));
    assert!(eng.device_mut().ops.iter().all(|op| op.addr < block));
    assert!(eng.unfinished.contains(Area::FpgaA));
}

/// An image with our header passes the CHECK with and without the flag, so only the flag differs.
#[test]
fn a_write_flagged_as_original_after_a_plain_check_is_not_checked() {
    let img = fpga_image(WINDOW);
    let mut eng = ready();
    Sent::check(Area::FpgaA, &img).rest(&mut eng, 0).unwrap();
    let flagged = Sent { flags: ORIGINAL, ..Sent::write(Area::FpgaA, &img) };
    assert_eq!(flagged.piece(&mut eng, 0), Err((Reason::NotChecked, 0)));
    assert!(eng.device_mut().ops.is_empty());
}

#[test]
fn fpga_b_without_the_flag_is_read_only_and_nothing_is_written() {
    let img = two_block_image();
    let mut eng = ready();
    assert_eq!(Sent::check(Area::FpgaB, &img).rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    assert_eq!(Sent::write(Area::FpgaB, &img).piece(&mut eng, 0), Err((Reason::ReadOnly, 0)));
    assert!(eng.device_mut().ops.is_empty());
    assert!(!eng.unfinished.contains(Area::FpgaB));
    assert_eq!(status(&mut eng).1, None);
}

/// A skipped, a repeated and a foreign piece are each answered `BadOffset` with the offset the
/// engine waits for, the stream stays open, and the pieces from that offset finish it.
fn resync(writing: bool) {
    let img = app_image(3 * PAGE + 100);
    let other = app_image(3 * PAGE + 104);
    let step = DATA_MAX as u32;
    let mut eng = ready();
    let checked = Sent::check(Area::App, &img);
    let sent = if writing {
        assert_eq!(checked.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
        Sent::write(Area::App, &img)
    } else {
        checked
    };
    let phase = if writing { Phase::Writing } else { Phase::Checking };

    assert_eq!(sent.piece(&mut eng, 0).map(|p| p.next_offset), Ok(step));
    // a skipped piece
    assert_eq!(sent.piece(&mut eng, 2 * step), Err((Reason::BadOffset, step)));
    assert_eq!(status(&mut eng), (phase, Some(Area::App), step));
    assert_eq!(sent.piece(&mut eng, step).map(|p| p.next_offset), Ok(2 * step));
    // a repeated piece (its reply was lost)
    assert_eq!(sent.piece(&mut eng, step), Err((Reason::BadOffset, 2 * step)));
    assert_eq!(status(&mut eng), (phase, Some(Area::App), 2 * step));
    // a piece of another stream
    let foreign = Sent { writing, ..Sent::check(Area::App, &other) };
    assert_eq!(foreign.piece(&mut eng, 2 * step), Err((Reason::BadOffset, 2 * step)));
    assert_eq!(status(&mut eng), (phase, Some(Area::App), 2 * step));
    // the stream goes on at the offset it named
    assert_eq!(
        sent.rest(&mut eng, 2 * step).map(|p| (p.next_offset, p.stage)),
        Ok((img.len() as u32, Stage::Done))
    );
    if writing {
        assert_eq!(eng.device_mut().app_valid(), Some((img.len() as u32, zlib(&img))));
        let base = areas::geometry(Area::App).start;
        assert_eq!(flash_bytes(&mut eng, Space::Internal, base, img.len()), img);
    }
}

#[test]
fn a_check_goes_on_after_a_skipped_a_repeated_and_a_foreign_piece() {
    resync(false);
}

#[test]
fn a_write_goes_on_after_a_skipped_a_repeated_and_a_foreign_piece() {
    resync(true);
}

#[test]
fn a_repeated_first_piece_of_a_write_needs_a_check_and_leaves_the_stream_open() {
    let img = app_image(3 * PAGE + 100);
    let step = DATA_MAX as u32;
    let mut eng = ready();
    assert_eq!(Sent::check(Area::App, &img).rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    let sent = Sent::write(Area::App, &img);
    assert_eq!(sent.piece(&mut eng, 0).map(|p| p.next_offset), Ok(step));
    // offset 0 opens a stream, and a WRITE consumed its CHECK
    assert_eq!(sent.piece(&mut eng, 0), Err((Reason::NotChecked, 0)));
    assert_eq!(status(&mut eng), (Phase::Writing, Some(Area::App), step));
    assert_eq!(sent.rest(&mut eng, step).map(|p| p.stage), Ok(Stage::Done));
    assert_eq!(eng.device_mut().app_valid(), Some((img.len() as u32, zlib(&img))));
}

#[test]
fn an_app_image_of_a_page_and_101_bytes_is_written_and_marked() {
    let img = app_image(PAGE + 101);
    let mut eng = ready();
    assert_eq!(Sent::check(Area::App, &img).rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    assert_eq!(Sent::write(Area::App, &img).rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    assert_eq!(eng.device_mut().app_valid(), Some((img.len() as u32, zlib(&img))));
    let base = areas::geometry(Area::App).start;
    assert_eq!(flash_bytes(&mut eng, Space::Internal, base, img.len()), img);
    // the last word is padded with erased bytes
    assert_eq!(flash_bytes(&mut eng, Space::Internal, base + PAGE + 100, 4)[1..], [0xFF; 3]);
}

/// The last 1 to 3 bytes of a stream are in no whole word of the CRC unit; the mark of the last
/// window covers them all the same.
#[test]
fn a_write_whose_last_byte_differs_from_the_check_touches_no_flash_of_that_window() {
    let img = app_image(PAGE + 101);
    let mut changed = img.clone();
    *changed.last_mut().unwrap() ^= 0x40;
    let mut eng = ready();
    let checked = Sent::check(Area::App, &img);
    assert_eq!(checked.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    // the host states the checked stream and sends other bytes
    let sent = Sent { writing: true, data: &changed, ..checked };
    assert_eq!(sent.rest(&mut eng, 0), Err((Reason::CrcMismatch, PAGE)));
    let second_page = areas::geometry(Area::App).start + PAGE;
    let ops = &eng.device_mut().ops;
    assert!(ops.iter().all(|op| !(second_page..second_page + PAGE).contains(&op.addr)), "{ops:?}");
    assert_eq!(eng.device_mut().app_valid(), None);
}

#[test]
fn a_write_piece_does_not_continue_a_check_stream() {
    let img = pattern(3 * layout::DRIVE_SECTOR);
    let step = DATA_MAX as u32;
    let mut eng = ready();
    let checked = Sent::check(Area::Drive, &img);
    assert_eq!(checked.piece(&mut eng, 0).map(|p| p.next_offset), Ok(step));
    let as_write = Sent { writing: true, ..Sent::check(Area::Drive, &img) };
    assert_eq!(as_write.piece(&mut eng, step), Err((Reason::WrongPhase, 0)));
    // the CHECK is as it was and finishes
    assert_eq!(status(&mut eng), (Phase::Checking, Some(Area::Drive), step));
    assert_eq!(checked.rest(&mut eng, step).map(|p| p.stage), Ok(Stage::Done));
    assert!(eng.device_mut().ops.is_empty());
}

#[test]
fn a_check_piece_does_not_continue_a_write_stream() {
    let img = pattern(3 * layout::DRIVE_SECTOR);
    let step = DATA_MAX as u32;
    let mut eng = ready();
    let checked = Sent::check(Area::Drive, &img);
    assert_eq!(checked.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    let sent = Sent::write(Area::Drive, &img);
    assert_eq!(sent.piece(&mut eng, 0).map(|p| p.next_offset), Ok(step));
    assert_eq!(checked.piece(&mut eng, step), Err((Reason::WrongPhase, 0)));
    assert_eq!(status(&mut eng), (Phase::Writing, Some(Area::Drive), step));
    assert_eq!(sent.rest(&mut eng, step).map(|p| p.stage), Ok(Stage::Done));
    assert_eq!(flash_bytes(&mut eng, Space::Spi0, 0, img.len()), img);
}

#[test]
fn the_proof_is_taken_after_a_passed_check() {
    let img = app_image(PAGE + 16);
    let mut eng = super::tests::fresh();
    let checked = Sent::check(Area::App, &img);
    assert_eq!(checked.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    // the WRITE names what is missing, and the proof needs no second CHECK
    assert_eq!(Sent::write(Area::App, &img).piece(&mut eng, 0), Err((Reason::NotReady, 0)));
    super::tests::prove(&mut eng);
    assert_eq!(status(&mut eng).0, Phase::Checked);
    assert_eq!(Sent::write(Area::App, &img).rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
}

/// What a CHECK found equal in the flash is old after the write of a bootloader.
#[test]
fn a_check_does_not_outlive_a_commit() {
    let app = app_image(PAGE + 16);
    let mut boot = pattern(PAGE);
    let marker = formats::BOOT_MARKER_AT - layout::FLASH_BASE;
    let words = [(0, layout::RAM_END), (4, layout::FLASH_BASE + 0x145)];
    let markers = [(marker, formats::BOOT_MARKER[0]), (marker + 4, formats::BOOT_MARKER[1])];
    for (at, word) in words.into_iter().chain(markers) {
        boot[at as usize..at as usize + 4].copy_from_slice(&word.to_le_bytes());
    }
    let mut eng = ready();
    let [checked, sent] = [Sent::check(Area::App, &app), Sent::write(Area::App, &app)];
    assert_eq!(checked.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    assert_eq!(sent.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));

    // this CHECK finds every window equal
    assert_eq!(checked.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    let (length, crc) = (boot.len() as u32, zlib(&boot));
    for from in (0..boot.len()).step_by(DATA_MAX) {
        let data = &boot[from..(from + DATA_MAX).min(boot.len())];
        let chunk = Chunk {
            area: Area::Boot,
            flags: 0,
            start: 0,
            offset: from as u32,
            total_length: length,
            total_crc: crc,
            data,
        };
        assert!(matches!(eng.handle(Request::Boot(chunk)), Reply::Boot(_)));
    }
    // a COMMIT that is refused writes nothing and leaves the CHECK
    let refused = eng.handle(Request::Commit { length, crc: !crc });
    assert!(matches!(refused, Reply::Error { reason: Reason::CrcMismatch, .. }));
    assert!(eng.checked.is_some() && eng.scratch.windows.equal(0));

    assert!(matches!(eng.handle(Request::Commit { length, crc }), Reply::Committed));
    eng.run_commit();
    assert!(!eng.unfinished.contains(Area::Boot));
    assert!(!eng.scratch.windows.equal(0) && !eng.scratch.windows.equal(1));
    assert_eq!(status(&mut eng), (Phase::Idle, None, 0));
    assert_eq!(sent.piece(&mut eng, 0), Err((Reason::NotChecked, 0)));
    // with a CHECK of its own the WRITE passes
    assert_eq!(checked.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    assert_eq!(sent.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
}

// --- gates ------------------------------------------------------------------------------------

/// A drive image and an FPGA image with the area each goes to.
fn spi_streams() -> [(Area, Bytes); 2] {
    [(Area::Drive, pattern(layout::DRIVE_SECTOR + 904)), (Area::FpgaA, two_block_image())]
}

/// Flash chips that do not hold their areas, with the detail that names each: no chip on the bus, a
/// chip of half the size, one whose third ID byte is no size, a drive the loader does not open.
pub(super) const WRONG_CHIPS: [(Space, [u8; 3], u32); 9] = [
    (Space::Spi1, [0xFF; 3], 0xF0FF_FFFF),
    (Space::Spi1, [0; 3], 0xF000_0000),
    (Space::Spi1, [0xC8, 0x40, 0x14], 0xF0C8_4014),
    (Space::Spi1, [0xC8, 0x40, 0x4A], 0xF0C8_404A),
    (Space::Spi1, [0xC8, 0x40, 0x20], 0xF0C8_4020),
    (Space::Spi0, [0xFF; 3], 0xD0FF_FFFF),
    (Space::Spi0, [0; 3], 0xD000_0000),
    (Space::Spi0, [0xC8, 0x40, 0x16], 0xD0C8_4016),
    (Space::Spi0, [0xEF, 0x40, 0x17], 0xD0EF_4017),
];

pub(super) fn put_chip(unit: &mut Fake, space: Space, id: [u8; 3]) {
    match space {
        Space::Spi0 => unit.jedec_drive = id,
        _ => unit.jedec_fpga = id,
    }
}

/// Writes behind the end of a small chip wrap to its start: the image there would be gone. A WRITE
/// asks the chip it writes to and no other: a scope with a dead drive takes an app and an FPGA image.
#[test]
fn a_write_is_refused_for_a_wrong_chip_of_its_own_area_only() {
    let app = app_image(PAGE + 16);
    for (area, img) in spi_streams().into_iter().chain([(Area::App, app)]) {
        for (space, id, detail) in WRONG_CHIPS {
            let mut eng = ready();
            let checked = Sent::check(area, &img);
            assert_eq!(checked.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
            put_chip(eng.device_mut(), space, id);
            let sent = Sent::write(area, &img);
            if areas::geometry(area).space != space {
                let written = sent.rest(&mut eng, 0).map(|p| p.stage);
                assert_eq!(written, Ok(Stage::Done), "{area:?} {id:02X?}");
                continue;
            }
            let refused = Err((Reason::FlashFault, detail));
            assert_eq!(sent.piece(&mut eng, 0), refused, "{area:?} {id:02X?}");
            assert!(eng.unfinished.is_empty(), "{area:?} {id:02X?}");
            let unit = eng.device_mut();
            assert_eq!((unit.erase_calls, unit.program_calls), (0, 0), "{area:?} {id:02X?}");
        }
    }
}

/// A drive the loader does not open fails every read; the backup stops there and has to say why.
#[test]
fn a_read_of_an_unknown_drive_names_its_id_and_one_of_a_known_drive_the_address() {
    let first = Range { area: Area::Drive, offset: 0x1000, length: 1024 };
    for (id, detail) in [([0xEF, 0x40, 0x17], 0xD0EF_4017), ([0xC2, 0x20, 0x17], 0x1000)] {
        let mut eng = ready();
        eng.device_mut().jedec_drive = id;
        eng.device_mut().fail_read = Some((Space::Spi0, 0x1000));
        for (request, request_kind) in [(Request::Read(first), 3), (Request::Crc(first), 2)] {
            let fault = Reply::Error { reason: Reason::FlashFault, request_kind, detail };
            assert_eq!(eng.handle(request), fault, "{id:02X?}");
        }
    }
}

#[test]
fn a_write_on_a_layout_that_is_not_ours_is_read_only_in_every_area() {
    let app = app_image(PAGE + 16);
    let streams = spi_streams().into_iter().chain([(Area::App, app)]);
    for (area, img) in streams {
        let mut eng = super::tests::fresh_not_ours();
        super::tests::prove(&mut eng);
        let checked = Sent::check(area, &img);
        assert_eq!(checked.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done), "{area:?}");
        let sent = Sent::write(area, &img);
        assert_eq!(sent.piece(&mut eng, 0), Err((Reason::ReadOnly, 0)), "{area:?}");
        assert!(eng.device_mut().ops.is_empty());
    }
}

#[test]
fn a_check_of_the_bootloader_area_names_its_own_commands() {
    let img = pattern(PAGE);
    let mut eng = ready();
    assert_eq!(Sent::check(Area::Boot, &img).piece(&mut eng, 0), Err((Reason::NotReady, 0)));
    assert_eq!(Sent::write(Area::Boot, &img).piece(&mut eng, 0), Err((Reason::NotReady, 0)));
    assert_eq!(status(&mut eng).0, Phase::Idle);
    assert!(eng.device_mut().ops.is_empty());
}

#[test]
fn a_read_takes_one_chunk_and_not_a_byte_more() {
    let chunk = super::CHUNK as u32;
    let mut eng = ready();
    let img = pattern(2 * chunk);
    eng.device_mut().set_up_bytes(Space::Spi0, 0, &img).unwrap();
    match eng.handle(Request::Read(Range { area: Area::Drive, offset: 0, length: chunk })) {
        Reply::Read(bytes) => assert_eq!(bytes, &img[..chunk as usize]),
        other => panic!("read of one chunk: {other:?}"),
    }
    match eng.handle(Request::Read(Range { area: Area::Drive, offset: 0, length: chunk + 1 })) {
        Reply::Error { reason, .. } => assert_eq!(reason, Reason::OutOfRange),
        other => panic!("read of one chunk and a byte: {other:?}"),
    }
}

/// An FPGA image without the header of ours, as the backup of a unit holds it.
fn original_fpga_image() -> Vec<u8> {
    let mut img = two_block_image();
    img[0x20] ^= 0xFF;
    img
}

#[test]
fn an_fpga_image_without_our_header_is_written_to_slot_a_with_the_original_flag() {
    let img = original_fpga_image();
    let mut eng = ready();
    let plain = Sent::check(Area::FpgaA, &img);
    assert_eq!(plain.rest(&mut eng, 0).unwrap_err().0, Reason::NotReady);
    let sent = Sent { flags: ORIGINAL, ..plain };
    assert_eq!(sent.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    let sent = Sent { writing: true, ..sent };
    assert_eq!(sent.rest(&mut eng, 0).map(|p| p.stage), Ok(Stage::Done));
    assert_eq!(flash_bytes(&mut eng, Space::Spi1, 0, img.len()), img);
    // the held bytes are written last here too
    let last = *eng.device_mut().ops.last().unwrap();
    assert_eq!((last.space, last.addr), (Space::Spi1, image::HELD_AT as u32));
}

#[test]
fn the_original_flag_opens_no_area_but_the_bootloader_the_app_and_fpga_slot_a() {
    let img = original_fpga_image();
    for area in [Area::Drive, Area::FpgaB] {
        let mut eng = ready();
        let sent = Sent { flags: ORIGINAL | UNFREEZE, ..Sent::check(area, &img) };
        let refused = sent.rest(&mut eng, 0).unwrap_err().0;
        assert!(matches!(refused, Reason::ReadOnly | Reason::NotReady), "{area:?}: {refused:?}");
        assert!(eng.device_mut().ops.is_empty());
    }
}

// --- the jump record behind slot B --------------------------------------------------------------

/// Write slot B over what `found` left at the place of the record; the answer of the WRITE, what
/// STATUS says and the bytes there afterwards.
fn slot_b_over(
    found: &[u8],
    corrupt: Option<u32>,
) -> (Answer, Option<JumpRecord>, [u8; image::JUMP_RECORD.len()]) {
    let mut eng = ready();
    let at = image::JUMP_RECORD_AT;
    eng.device_mut().set_up_bytes(Space::Spi1, at, found).unwrap();
    eng.device_mut().corrupt_addr = corrupt;
    let img = fpga_image(WINDOW);
    let flags = UNFREEZE;
    Sent { flags, ..Sent::check(Area::FpgaB, &img) }.rest(&mut eng, 0).unwrap();
    let answer = Sent { flags, ..Sent::write(Area::FpgaB, &img) }.rest(&mut eng, 0);
    let Reply::Status(status) = eng.handle(Request::Status) else { panic!("no STATUS") };
    let mut bytes = [0; image::JUMP_RECORD.len()];
    eng.device_mut().read(Space::Spi1, at, &mut bytes).unwrap();
    (answer, status.jump_record, bytes)
}

/// Without the record the scope shows nothing when slot A is broken.
#[test]
fn a_whole_slot_b_gets_the_jump_record_but_not_over_foreign_bytes() {
    let (answer, record, bytes) = slot_b_over(&[], None);
    assert!(answer.is_ok());
    assert_eq!((record, bytes), (Some(JumpRecord::Written), image::JUMP_RECORD));

    let (answer, record, bytes) = slot_b_over(&image::JUMP_RECORD, None);
    assert!(answer.is_ok());
    assert_eq!((record, bytes), (Some(JumpRecord::Present), image::JUMP_RECORD));

    let mut other = image::JUMP_RECORD;
    other[17] = 0x0E;
    let (answer, record, bytes) = slot_b_over(&other, None);
    assert!(answer.is_ok());
    assert_eq!((record, bytes), (Some(JumpRecord::Foreign), other));
}

/// The power went while the record was programmed: with no way to complete it the scope would show
/// nothing when slot A is broken.
#[test]
fn a_half_programmed_jump_record_is_completed() {
    let mut half_byte = image::JUMP_RECORD;
    half_byte[12] = 0xFB;
    half_byte[13..].fill(0xFF);
    for found in [&image::JUMP_RECORD[..13], &half_byte] {
        let (answer, record, bytes) = slot_b_over(found, None);
        assert!(answer.is_ok());
        assert_eq!((record, bytes), (Some(JumpRecord::Written), image::JUMP_RECORD));
    }
}

#[test]
fn a_jump_record_that_does_not_land_is_a_flash_fault_and_not_reported_as_written() {
    let at = image::JUMP_RECORD_AT;
    let (answer, record, _) = slot_b_over(&[], Some(at));
    assert_eq!((answer.unwrap_err(), record), ((Reason::FlashFault, at), None));
}
