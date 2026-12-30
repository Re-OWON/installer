//! Host tests of the way back to the original firmware: its app as a flagged APP stream, with a
//! power cut at every flash operation, and each refusal of the flag, the range, the CRC, the
//! vectors and a page 0 without a bootloader. Its bootloader, the last stream, is in `boot`; the
//! refusals all three streams share are in `refusals`, a layout that is not ours in `foreign`, a
//! page 0 with a cut erase in `torn`, one a COMMIT left in `torn_commit`,
//! one with our marker and no reset vector in `torn_end`.

use super::double::{Fake, LOADER_IMAGE, OpKind, Torn, zlib};
use super::tests::{Bytes, app_image, check, pattern, prove, ready, write};
use super::{Engine, Memories, Scratch};
use crate::app_start::{self, ORIGINAL_APP_BASE};
use crate::layout::{self, APP_BASE, FLASH_BASE, PAGE, Space};
use crate::protocol::{Area, Chunk, DATA_MAX, Handler, ORIGINAL, Reason, Reply, Request, Stage};
use std::boxed::Box;

mod boot;
mod foreign;
mod refusals;
mod torn;
mod torn_commit;
mod torn_end;

type Loader = Engine<'static, Fake>;
type Answer = Result<Stage, (Reason, u32)>;

/// Where the app of the original layout begins in the APP area.
const START: u32 = ORIGINAL_APP_BASE - APP_BASE;

/// One stream as the host states it in every piece.
#[derive(Clone, Copy)]
struct Sent<'a> {
    area: Area,
    flags: u8,
    start: u32,
    data: &'a [u8],
    crc: u32,
}

impl<'a> Sent<'a> {
    fn original_app(data: &'a [u8]) -> Sent<'a> {
        Sent { area: Area::App, flags: ORIGINAL, start: START, data, crc: zlib(data) }
    }

    /// The piece at `offset`, of a CHECK or of a WRITE.
    fn piece(&self, eng: &mut Loader, writing: bool, offset: usize) -> Result<u32, (Reason, u32)> {
        let chunk = Chunk {
            area: self.area,
            flags: self.flags,
            start: self.start,
            offset: offset as u32,
            total_length: self.data.len() as u32,
            total_crc: self.crc,
            data: &self.data[offset..(offset + DATA_MAX).min(self.data.len())],
        };
        let request = if writing { Request::Write(chunk) } else { Request::Check(chunk) };
        match eng.handle(request) {
            Reply::Check(p) | Reply::Write(p) => Ok(p.next_offset),
            Reply::Error { reason, detail, .. } => Err((reason, detail)),
            other => panic!("unexpected reply {other:?}"),
        }
    }

    fn all(&self, eng: &mut Loader, writing: bool) -> Answer {
        let mut offset = 0;
        while offset < self.data.len() {
            offset = self.piece(eng, writing, offset)? as usize;
        }
        Ok(Stage::Done)
    }

    fn check(&self, eng: &mut Loader) -> Answer {
        self.all(eng, false)
    }

    fn check_and_write(&self, eng: &mut Loader) -> Answer {
        self.check(eng).and_then(|_| self.all(eng, true))
    }
}

/// An app of the original layout: its vectors and `len` bytes of pattern.
fn original_app(len: u32, seed: u8) -> Bytes {
    let mut img = pattern(len);
    img.iter_mut().for_each(|byte| *byte = byte.wrapping_add(seed) | 1);
    img[0..4].copy_from_slice(&0x2000_1000u32.to_le_bytes());
    img[4..8].copy_from_slice(&(ORIGINAL_APP_BASE + 9).to_le_bytes());
    img
}

/// A loader with a proven backup over a unit of ours: our bootloader and a valid app.
fn ours() -> Loader {
    let mut eng = ready();
    let app = app_image(2 * PAGE);
    check(&mut eng, Area::App, 0, &app, zlib(&app)).unwrap();
    write(&mut eng, Area::App, 0, &app, zlib(&app)).unwrap();
    assert!(eng.device_mut().app_valid().is_some());
    restarted(&mut eng)
}

/// The loader started again over the flash as it is, with a proven backup.
fn restarted(eng: &mut Loader) -> Loader {
    let device = eng.device_mut().persisted();
    let mut eng = Engine::new(device, LOADER_IMAGE, Box::leak(Box::new(Scratch::new())));
    prove(&mut eng);
    eng
}

fn internal(eng: &mut Loader, addr: u32, len: usize) -> Bytes {
    let mut back = std::vec![0u8; len.next_multiple_of(4)];
    eng.device_mut().read(Space::Internal, addr, &mut back).unwrap();
    back.truncate(len);
    back
}

/// The flash holds this app of the original layout, vectors included.
fn holds(eng: &mut Loader, img: &[u8]) -> bool {
    internal(eng, ORIGINAL_APP_BASE, img.len()) == img
}

/// The vectors at the base of the original layout are those of an app.
fn app_starts(eng: &mut Loader) -> bool {
    app_start::page_0(&**eng.device_mut()).is_some()
}

#[test]
fn the_original_app_is_written_behind_our_bootloader_with_its_vectors_last() {
    let mut eng = ours();
    let img = original_app(3 * PAGE + 10, 0);
    assert_eq!(Sent::original_app(&img).check_and_write(&mut eng), Ok(Stage::Done));
    assert!(holds(&mut eng, &img) && app_starts(&mut eng));
    assert_eq!(eng.device_mut().app_valid(), None, "our record is gone");
    let ops = eng.device_mut().ops.clone();
    let first = (ops[0].kind, ops[0].addr);
    assert_eq!(first, (OpKind::Erase, layout::RECORD_PAGE), "our record goes first");
    let last: std::vec::Vec<u32> = ops[ops.len() - 2..].iter().map(|op| op.addr).collect();
    assert_eq!(last, [ORIGINAL_APP_BASE, ORIGINAL_APP_BASE + 4], "the reset vector is last");
    assert!(ops.iter().all(|op| op.space == Space::Internal && op.addr >= ORIGINAL_APP_BASE));
}

#[test]
fn an_original_app_that_is_there_already_is_zero_ops() {
    let mut eng = ours();
    let img = original_app(3 * PAGE, 0);
    let sent = Sent::original_app(&img);
    sent.check_and_write(&mut eng).unwrap();
    let mut again = restarted(&mut eng);
    assert_eq!(sent.check_and_write(&mut again), Ok(Stage::Done));
    assert!(again.device_mut().ops.is_empty());
}

/// Both apps are there: the bootloader starts the one of the record, so the record must go.
#[test]
fn an_original_app_that_is_there_under_a_record_of_ours_is_written_and_the_record_goes() {
    let mut eng = ours();
    let img = original_app(PAGE, 0);
    eng.device_mut().set_up_bytes(Space::Internal, ORIGINAL_APP_BASE, &img).unwrap();
    let mut eng = restarted(&mut eng);
    assert!(holds(&mut eng, &img) && eng.device_mut().app_valid().is_some());
    assert_eq!(Sent::original_app(&img).check_and_write(&mut eng), Ok(Stage::Done));
    let magic = internal(&mut eng, layout::RECORD, 4);
    assert_eq!(magic, [0xFF; 4], "our record is gone");
    assert!(holds(&mut eng, &img));
}

/// Our bootloader is never touched and finds no app of ours once the write began; the vectors of
/// the original layout start an app only when all of it is there.
#[test]
fn a_cut_at_every_operation_of_the_original_app_leaves_a_whole_app_or_none() {
    // few words per page, so every operation of all three pages and of the vectors is cut
    let mut img = std::vec![0xFFu8; 2 * PAGE as usize + 8];
    img[..12].copy_from_slice(&original_app(12, 0));
    img[PAGE as usize..PAGE as usize + 4].copy_from_slice(&[1, 2, 3, 4]);
    img[2 * PAGE as usize..].copy_from_slice(&[5, 6, 7, 8, 9, 10, 11, 12]);
    let sent = Sent::original_app(&img);
    let older = original_app(3 * PAGE, 7);
    for old in [None, Some(&older)] {
        let mut before = ours();
        if let Some(old) = old {
            Sent::original_app(old).check_and_write(&mut before).unwrap();
        }
        let mut whole = restarted(&mut before);
        sent.check_and_write(&mut whole).unwrap();
        let ops = whole.device_mut().ops.len();
        assert!(ops > 8, "{ops}");
        for at in 0..ops {
            for torn in [Torn::Before, Torn::Half, Torn::After] {
                let tag = std::format!("old {} op {at} {torn:?}", old.is_some());
                let mut eng = restarted(&mut before);
                sent.check(&mut eng).unwrap();
                eng.device_mut().cut = Some((at, torn));
                // the flash is whole when the last operation, the reset vector, landed
                let _ = sent.all(&mut eng, true);
                let finished = at == ops - 1 && torn == Torn::After;
                assert!(eng.device_mut().ops.iter().all(|op| op.addr >= APP_BASE), "{tag}");
                let mut cut = restarted(&mut eng);
                // operation 0 erases the page of our record, which lies in its second half
                let untouched = at == 0 && torn != Torn::After;
                let ours_valid = cut.device_mut().app_valid().is_some();
                assert_eq!(ours_valid, untouched && old.is_none(), "{tag}: our record");
                let unchanged = old.is_some_and(|old| holds(&mut cut, old));
                if app_starts(&mut cut) {
                    assert!(holds(&mut cut, &img) || unchanged, "{tag}: vectors over a part");
                }
                assert_eq!(holds(&mut cut, &img), finished, "{tag}");
                // the same streams again end whole
                assert_eq!(sent.check_and_write(&mut cut), Ok(Stage::Done), "{tag}");
                assert!(holds(&mut cut, &img) && app_starts(&mut cut), "{tag}: repeat");
            }
        }
    }
}

#[test]
fn an_app_at_the_original_base_without_the_flag_is_out_of_range() {
    let mut eng = ours();
    let img = original_app(PAGE, 0);
    let sent = Sent { flags: 0, ..Sent::original_app(&img) };
    assert_eq!(sent.check(&mut eng), Err((Reason::OutOfRange, 0)));
}

#[test]
fn an_original_app_at_another_start_or_over_our_record_is_out_of_range() {
    let mut eng = ours();
    let img = original_app(PAGE, 0);
    for start in [0, START - PAGE, START + PAGE] {
        let sent = Sent { start, ..Sent::original_app(&img) };
        assert_eq!(sent.check(&mut eng), Err((Reason::OutOfRange, 0)), "{start:#x}");
    }
    let longest = original_app(layout::APP_MAX - START, 0);
    assert_eq!(Sent::original_app(&longest).piece(&mut eng, false, 0), Ok(DATA_MAX as u32));
    let over = original_app(layout::APP_MAX - START + 4, 0);
    assert_eq!(Sent::original_app(&over).check(&mut eng), Err((Reason::OutOfRange, 0)));
}

#[test]
fn an_original_app_shorter_than_its_vectors_is_out_of_range() {
    let mut eng = ours();
    // the vectors of this one stay in the window buffer
    let whole = original_app(PAGE, 0);
    Sent::original_app(&whole).check(&mut eng).unwrap();
    for len in [4, 7] {
        let answer = Sent::original_app(&whole[..len]).check(&mut eng);
        assert_eq!(answer, Err((Reason::OutOfRange, 0)), "{len}");
    }
}

#[test]
fn an_original_app_with_another_crc_than_stated_is_a_mismatch() {
    let mut eng = ours();
    let img = original_app(PAGE, 0);
    let sent = Sent { crc: zlib(&img) ^ 1, ..Sent::original_app(&img) };
    assert_eq!(sent.check(&mut eng), Err((Reason::CrcMismatch, zlib(&img))));
    assert_eq!(sent.all(&mut eng, true), Err((Reason::NotChecked, 0)));
    assert!(eng.device_mut().ops.is_empty());
}

#[test]
fn an_original_app_whose_vectors_start_nothing_at_its_base_is_not_ready() {
    let mut eng = ours();
    // the reset vector of an app of ours lies below the base of the original layout
    for reset in [APP_BASE + 9, ORIGINAL_APP_BASE + 8, ORIGINAL_APP_BASE + PAGE + 1] {
        let mut img = original_app(PAGE, 0);
        img[4..8].copy_from_slice(&reset.to_le_bytes());
        assert_eq!(Sent::original_app(&img).check(&mut eng), Err((Reason::NotReady, 0)));
    }
}

/// The flag is a part of the stream: a CHECK with it passes no WRITE without it, and the other
/// way round, and no piece changes it.
#[test]
fn a_write_needs_a_check_with_the_same_word_on_the_original_firmware() {
    let img = pattern(3 * super::WINDOW as u32);
    let flagged =
        Sent { area: Area::FpgaA, flags: ORIGINAL, start: 0, data: &img, crc: zlib(&img) };
    let plain = Sent { flags: 0, ..flagged };
    let mut eng = ours();
    flagged.check(&mut eng).unwrap();
    assert_eq!(plain.all(&mut eng, true), Err((Reason::NotChecked, 0)));
    assert!(eng.device_mut().ops.is_empty());
    flagged.check(&mut eng).unwrap();
    let next = flagged.piece(&mut eng, true, 0).unwrap();
    assert_eq!(plain.piece(&mut eng, true, next as usize), Err((Reason::BadOffset, next)));
    assert_eq!(flagged.piece(&mut eng, true, next as usize).map(|_| ()), Ok(()));
}

#[test]
fn the_original_app_is_not_written_while_page_0_starts_our_app_itself() {
    let mut eng = ours();
    let vectors = internal(&mut eng, APP_BASE, 8);
    eng.device_mut().set_up_erased(FLASH_BASE);
    eng.device_mut().set_up_bytes(Space::Internal, FLASH_BASE, &vectors).unwrap();
    let mut eng = restarted(&mut eng);
    let img = original_app(PAGE, 0);
    let sent = Sent::original_app(&img);
    assert_eq!(sent.check_and_write(&mut eng), Err((Reason::NotReady, 0)));
    assert!(eng.device_mut().ops.is_empty() && eng.device_mut().app_valid().is_some());
}
