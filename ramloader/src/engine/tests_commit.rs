//! Host tests of BOOT and COMMIT on the flash double: every condition of a COMMIT, the pages it
//! writes, a power cut after every flash operation, a flash fault at every page, and the APP WRITE
//! that waits while page 0 starts the app itself.

use super::double::{Fake, LOADER_IMAGE, Op, OpKind, Torn, zlib};
use super::tests::{Bytes, app_image, check, pattern, prove, write};
use super::tests_stream::{WRONG_CHIPS, put_chip};
use super::{Engine, Memories, Scratch};
use crate::bootwrite::BOOTLOADER_MAX;
use crate::flash::BootFlash;
use crate::formats;
use crate::layout::{self, APP_BASE, CALIBRATION, FLASH_BASE, PAGE, Space};
use crate::protocol::{
    Area, Chunk, DATA_MAX, Handler, Phase, Progress, Range, Reason, Reply, Request, Stage, Status,
};

type Loader = Engine<'static, Fake>;

/// Pages of the flash a COMMIT brings to the new content.
const PAGES: u32 = (APP_BASE - FLASH_BASE) / PAGE;
/// Attempts per page of `swap`.
const TRIES: u32 = 5;
const BLANK: [u32; 2] = [u32::MAX; 2];

// --- the unit under test ----------------------------------------------------------------------

/// A bootloader of our form; `seed` tells two of them apart in every byte but the vectors and the
/// marker.
pub(super) fn bootloader(len: u32, seed: u8) -> Bytes {
    let mut img: Bytes = (0..len).map(|at| ((at + u32::from(seed)) % 251) as u8).collect();
    set_word(&mut img, 0, layout::RAM_END);
    set_word(&mut img, 4, FLASH_BASE + 0x145);
    for (at, marker) in [0, 4].into_iter().zip(formats::BOOT_MARKER) {
        set_word(&mut img, formats::BOOT_MARKER_AT - FLASH_BASE + at, marker);
    }
    img
}

fn set_word(img: &mut [u8], at: u32, word: u32) {
    img[at as usize..at as usize + 4].copy_from_slice(&word.to_le_bytes());
}

/// An app whose reset vector lies `reset` bytes behind its start.
fn app(len: u32, reset: u32) -> Bytes {
    let mut img = app_image(len);
    set_word(&mut img, 4, APP_BASE + reset + 1);
    img
}

fn small_app() -> Bytes {
    app(1000, 8)
}

fn vectors(img: &[u8]) -> [u32; 2] {
    [0, 4].map(|at: usize| u32::from_le_bytes(img[at..at + 4].try_into().unwrap()))
}

/// A unit with this content at the start of the flash, this app (with its record), and bytes in the
/// status page and in the calibration pages. The log and the counters start empty.
fn unit(start: &[u8], app: Option<&[u8]>) -> Fake {
    let mut fake = Fake::new();
    let mut put = |addr: u32, data: &[u8]| fake.set_up_bytes(Space::Internal, addr, data).unwrap();
    if let Some(app) = app {
        put(APP_BASE, app);
        let record = [formats::APP_MAGIC, app.len() as u32, zlib(app)];
        put(layout::RECORD, &record.map(u32::to_le_bytes).concat());
    }
    put(layout::STATUS_PAGE, &pattern(PAGE));
    put(CALIBRATION.start, &pattern(CALIBRATION.end - CALIBRATION.start));
    fake.set_up_erased(FLASH_BASE);
    fake.set_up_bytes(Space::Internal, FLASH_BASE, start).unwrap();
    fake.persisted()
}

/// The loader on a unit, before the host proved its backup.
fn unproven(device: Fake) -> Loader {
    Engine::new(device, LOADER_IMAGE, Box::leak(Box::new(Scratch::new())))
}

/// The loader on a unit in a session with a proven backup (the proof itself has its own tests).
fn loader(device: Fake) -> Loader {
    let mut eng = unproven(device);
    eng.proof_ok = true;
    eng
}

fn internal(eng: &mut Loader, addr: u32, len: u32) -> Bytes {
    let mut bytes = vec![0; len as usize];
    eng.device_mut().read(Space::Internal, addr, &mut bytes).unwrap();
    bytes
}

/// The flash below the app holds `img` and nothing behind it.
pub(super) fn holds_bootloader(eng: &mut Loader, img: &[u8]) -> bool {
    let found = internal(eng, FLASH_BASE, APP_BASE - FLASH_BASE);
    found[..img.len()] == *img && found[img.len()..].iter().all(|byte| *byte == 0xFF)
}

fn page_0_vectors(eng: &mut Loader) -> [u32; 2] {
    [FLASH_BASE, FLASH_BASE + 4].map(|at| eng.device_mut().word(at))
}

fn status(eng: &mut Loader) -> Status {
    match eng.handle(Request::Status) {
        Reply::Status(status) => status,
        other => panic!("status {other:?}"),
    }
}

// --- the host's side --------------------------------------------------------------------------

fn boot_chunk(img: &[u8], crc: u32, offset: usize) -> Chunk<'_> {
    Chunk {
        area: Area::Boot,
        flags: 0,
        start: 0,
        offset: offset as u32,
        total_length: img.len() as u32,
        total_crc: crc,
        data: &img[offset..(offset + DATA_MAX).min(img.len())],
    }
}

fn send(eng: &mut Loader, chunk: Chunk<'_>) -> Result<Progress, (Reason, u32)> {
    match eng.handle(Request::Boot(chunk)) {
        Reply::Boot(progress) => Ok(progress),
        Reply::Error { reason, detail, .. } => Err((reason, detail)),
        other => panic!("boot {other:?}"),
    }
}

/// A whole BOOT stream that states `crc`; the last reply.
fn boot_stating(eng: &mut Loader, img: &[u8], crc: u32) -> Result<Progress, (Reason, u32)> {
    let mut offset = 0;
    loop {
        let progress = send(eng, boot_chunk(img, crc, offset))?;
        offset = progress.next_offset as usize;
        if progress.stage == Stage::Done {
            return Ok(progress);
        }
    }
}

pub(super) fn boot(eng: &mut Loader, img: &[u8]) -> Result<Progress, (Reason, u32)> {
    boot_stating(eng, img, zlib(img))
}

fn commit_stating(eng: &mut Loader, length: u32, crc: u32) -> Result<(), (Reason, u32)> {
    match eng.handle(Request::Commit { length, crc }) {
        Reply::Committed => Ok(()),
        Reply::Error { reason, detail, .. } => Err((reason, detail)),
        other => panic!("commit {other:?}"),
    }
}

pub(super) fn commit(eng: &mut Loader, img: &[u8]) -> Result<(), (Reason, u32)> {
    commit_stating(eng, img.len() as u32, zlib(img))
}

/// BOOT, COMMIT, and the write after its reply.
pub(super) fn replace(eng: &mut Loader, img: &[u8]) {
    assert_eq!(boot(eng, img).unwrap().stage, Stage::Done);
    assert_eq!(commit(eng, img), Ok(()));
    eng.run_commit();
}

/// CHECK and WRITE of a whole app.
fn write_app(eng: &mut Loader, img: &[u8]) -> Result<Stage, (Reason, u32)> {
    let crc = zlib(img);
    check(eng, Area::App, 0, img, crc).unwrap();
    write(eng, Area::App, 0, img, crc).map(|progress| progress.stage)
}

// --- the APP WRITE while page 0 starts the app itself -----------------------------------------

/// Words of a page 0 that holds nothing but these two vectors.
fn only(vectors: [u32; 2]) -> Bytes {
    vectors.map(u32::to_le_bytes).concat()
}

fn refuses_the_app_write(start: &[u8], app: &[u8]) {
    let mut eng = loader(unit(start, Some(app)));
    assert_eq!(write_app(&mut eng, &small_app()), Err((Reason::NotReady, 0)));
    let device = eng.device_mut();
    assert!(device.ops.is_empty());
    assert_eq!(device.app_valid(), Some((app.len() as u32, zlib(app))));
}

#[test]
fn an_app_write_is_refused_while_page_0_starts_that_valid_app() {
    let above = app(0x3100, 0x3000);
    assert!(vectors(&above)[1] >= layout::ORIGINAL_BOOTLOADER_END);
    refuses_the_app_write(&only(vectors(&above)), &above);
}

#[test]
fn an_app_write_is_refused_too_when_the_app_starts_below_the_end_of_the_original_bootloader() {
    let below = small_app();
    assert!((APP_BASE..layout::ORIGINAL_BOOTLOADER_END).contains(&vectors(&below)[1]));
    refuses_the_app_write(&only(vectors(&below)), &below);
}

#[test]
fn an_app_write_is_refused_while_page_0_is_erased_and_the_app_valid() {
    refuses_the_app_write(&only(BLANK), &small_app());
}

#[test]
fn an_app_write_passes_while_a_bootloader_starts() {
    let mut eng = loader(unit(&bootloader(PAGE, 1), Some(&small_app())));
    // several pieces and pages: the first erase takes the old record, the write goes on to its end
    let new = app(5 * PAGE, 0x100);
    assert_eq!(write_app(&mut eng, &new), Ok(Stage::Done));
    assert_eq!(eng.device_mut().app_valid(), Some((new.len() as u32, zlib(&new))));
}

/// Without a bootloader and without an app the loader still brings both back, as long as the
/// magic of the app record tells that the layout is ours.
#[test]
fn an_erased_page_0_and_an_invalid_app_are_repaired_by_app_write_then_commit() {
    let mut device = unit(&only(BLANK), Some(&small_app()));
    // a program over the app clears bits, so the CRC of the record does not match
    device.set_up_bytes(Space::Internal, APP_BASE, &[0; 8]).unwrap();
    let device = device.persisted();
    assert!(formats::is_ours(&*device) && device.app_valid().is_none());
    let mut eng = loader(device);
    let ours = bootloader(3 * PAGE, 1);
    boot(&mut eng, &ours).unwrap();
    assert_eq!(commit(&mut eng, &ours), Err((Reason::NotReady, 0)), "nothing would start it");
    let new = app(5 * PAGE, 0x100);
    assert_eq!(write_app(&mut eng, &new), Ok(Stage::Done));
    replace(&mut eng, &ours);
    assert!(holds_bootloader(&mut eng, &ours));
    assert_eq!(eng.device_mut().app_valid(), Some((new.len() as u32, zlib(&new))));
}

/// An erased page 0 and no app record: no sign of our layout is left, and the loader writes
/// nothing, not even what would repair the unit.
#[test]
fn an_erased_page_0_without_an_app_record_is_read_only() {
    let mut eng = loader(unit(&only(BLANK), None));
    assert_eq!(boot(&mut eng, &bootloader(3 * PAGE, 1)), Err((Reason::ReadOnly, 0)));
    let new = app(5 * PAGE, 0x100);
    assert_eq!(write_app(&mut eng, &new), Err((Reason::ReadOnly, 0)));
    assert!(eng.device_mut().ops.is_empty());
}

// --- what a COMMIT asks for -------------------------------------------------------------------

/// A COMMIT was refused: nothing is written, not even when the main loop comes by.
fn nothing_written(eng: &mut Loader) {
    eng.run_commit();
    assert!(eng.device_mut().ops.is_empty());
    assert!(!status(eng).unfinished.contains(Area::Boot));
}

/// A unit with a bootloader and a valid app, and another bootloader for it.
fn healthy() -> (Loader, Bytes) {
    (loader(unit(&bootloader(PAGE, 1), Some(&small_app()))), bootloader(3 * PAGE, 7))
}

#[test]
fn a_commit_without_a_whole_image_is_wrong_phase() {
    let (mut eng, img) = healthy();
    assert_eq!(commit(&mut eng, &img), Err((Reason::WrongPhase, 0)), "no BOOT at all");
    let first = send(&mut eng, boot_chunk(&img, zlib(&img), 0)).unwrap();
    assert_eq!((first.next_offset, first.stage), (DATA_MAX as u32, Stage::More));
    assert_eq!(commit(&mut eng, &img), Err((Reason::WrongPhase, 0)), "BOOT still open");
    nothing_written(&mut eng);
}

#[test]
fn a_boot_image_with_another_crc_is_a_mismatch_and_leaves_nothing_to_commit() {
    let (mut eng, img) = healthy();
    let stated = zlib(&img) ^ 1;
    assert_eq!(boot_stating(&mut eng, &img, stated), Err((Reason::CrcMismatch, zlib(&img))));
    for crc in [stated, zlib(&img)] {
        let refused = commit_stating(&mut eng, img.len() as u32, crc);
        assert_eq!(refused, Err((Reason::WrongPhase, 0)));
    }
    nothing_written(&mut eng);
}

#[test]
fn a_commit_that_states_another_length_or_crc_is_a_mismatch() {
    let (mut eng, img) = healthy();
    boot(&mut eng, &img).unwrap();
    let (length, crc) = (img.len() as u32, zlib(&img));
    for (length, crc_stated) in [(length - 1, crc), (length, crc ^ 1)] {
        let refused = commit_stating(&mut eng, length, crc_stated);
        assert_eq!(refused, Err((Reason::CrcMismatch, crc)));
    }
    nothing_written(&mut eng);
    assert_eq!(commit(&mut eng, &img), Ok(()), "the image is still there");
}

#[test]
fn a_commit_while_another_area_is_unfinished_is_not_ready() {
    let (mut eng, img) = healthy();
    let sector = pattern(layout::DRIVE_SECTOR);
    eng.device_mut().fail_erase_addr = Some(0);
    check(&mut eng, Area::Drive, 0, &sector, zlib(&sector)).unwrap();
    write(&mut eng, Area::Drive, 0, &sector, zlib(&sector)).unwrap_err();
    boot(&mut eng, &img).unwrap();
    assert_eq!(commit(&mut eng, &img), Err((Reason::NotReady, 0)));
    nothing_written(&mut eng);
    eng.device_mut().fail_erase_addr = None;
    check(&mut eng, Area::Drive, 0, &sector, zlib(&sector)).unwrap();
    write(&mut eng, Area::Drive, 0, &sector, zlib(&sector)).unwrap();
    assert_eq!(commit(&mut eng, &img), Ok(()), "the drive is finished");
}

#[test]
fn a_commit_without_a_valid_app_is_not_ready() {
    let mut damaged = small_app();
    damaged[500] ^= 1;
    let no_record = unit(&bootloader(PAGE, 1), None);
    let mut other_bytes = unit(&bootloader(PAGE, 1), Some(&small_app()));
    other_bytes.set_up_erased(APP_BASE);
    other_bytes.set_up_bytes(Space::Internal, APP_BASE, &damaged).unwrap();
    for device in [no_record, other_bytes.persisted()] {
        let mut eng = loader(device);
        let img = bootloader(3 * PAGE, 7);
        boot(&mut eng, &img).unwrap();
        assert_eq!(commit(&mut eng, &img), Err((Reason::NotReady, 0)));
        nothing_written(&mut eng);
    }
}

/// The bootloader is the first write of an install: the scope keeps its original firmware when a
/// later part of the install has no room in its flash chips.
#[test]
fn a_commit_on_a_unit_with_a_wrong_flash_chip_or_a_busy_bus_writes_nothing() {
    let (mut eng, img) = healthy();
    boot(&mut eng, &img).unwrap();
    let right = (eng.device_mut().jedec_fpga, eng.device_mut().jedec_drive);
    for (space, id, detail) in WRONG_CHIPS {
        put_chip(eng.device_mut(), space, id);
        assert_eq!(commit(&mut eng, &img), Err((Reason::FlashFault, detail)), "{id:02X?}");
        nothing_written(&mut eng);
        (eng.device_mut().jedec_fpga, eng.device_mut().jedec_drive) = right;
    }
    eng.device_mut().spi1_quiet = false;
    assert_eq!(commit(&mut eng, &img), Err((Reason::BusBusy, 0)));
    nothing_written(&mut eng);
    eng.device_mut().spi1_quiet = true;
    let unit = eng.device_mut();
    assert_eq!((unit.erase_calls, unit.program_calls), (0, 0));
    assert_eq!(commit(&mut eng, &img), Ok(()), "the chips of the board");
}

#[test]
fn a_commit_below_the_battery_floor_or_without_a_reading_is_battery_low() {
    let (mut eng, img) = healthy();
    boot(&mut eng, &img).unwrap();
    for (reading, detail) in [(Some(3000), 3000), (None, 0)] {
        eng.device_mut().battery_mv = reading;
        assert_eq!(commit(&mut eng, &img), Err((Reason::BatteryLow, detail)));
    }
    nothing_written(&mut eng);
    eng.device_mut().battery_mv = Some(4000);
    assert_eq!(commit(&mut eng, &img), Ok(()));
}

#[test]
fn a_commit_of_a_loader_whose_code_changed_is_refused() {
    let (mut eng, img) = healthy();
    boot(&mut eng, &img).unwrap();
    let mut changed = LOADER_IMAGE.read_only.to_vec();
    changed[50] ^= 1;
    let crc = zlib(&changed);
    eng.image.read_only = changed.leak();
    assert_eq!(commit(&mut eng, &img), Err((Reason::ImageChanged, crc)));
    nothing_written(&mut eng);
    eng.image = LOADER_IMAGE;
    assert_eq!(commit(&mut eng, &img), Ok(()));
}

#[test]
fn a_commit_without_a_backup_proof_is_not_ready() {
    let mut eng = unproven(unit(&bootloader(PAGE, 1), Some(&small_app())));
    let img = bootloader(3 * PAGE, 7);
    boot(&mut eng, &img).unwrap();
    assert_eq!(commit(&mut eng, &img), Err((Reason::NotReady, 0)));
    nothing_written(&mut eng);
    prove(&mut eng);
    assert_eq!(commit(&mut eng, &img), Ok(()));
}

/// The image is whole and its CRC right, but it is not our bootloader: BOOT says so at its end.
fn not_our_bootloader(change: impl FnOnce(&mut Bytes)) {
    let (mut eng, mut img) = healthy();
    change(&mut img);
    assert_eq!(boot(&mut eng, &img), Err((Reason::NotReady, 0)));
    assert_eq!(commit(&mut eng, &img), Err((Reason::WrongPhase, 0)));
    nothing_written(&mut eng);
}

#[test]
fn an_image_with_a_stack_pointer_outside_the_ram_is_refused() {
    not_our_bootloader(|img| set_word(img, 0, layout::RAM_END + 4));
    not_our_bootloader(|img| set_word(img, 0, FLASH_BASE));
}

#[test]
fn an_image_with_a_reset_vector_outside_itself_or_without_the_thumb_bit_is_refused() {
    not_our_bootloader(|img| set_word(img, 4, FLASH_BASE + 3 * PAGE + 1));
    not_our_bootloader(|img| set_word(img, 4, FLASH_BASE - 1));
    not_our_bootloader(|img| set_word(img, 4, FLASH_BASE + 0x144));
}

#[test]
fn an_image_without_the_marker_of_our_bootloader_is_refused() {
    for at in [0, 4] {
        not_our_bootloader(|img| set_word(img, formats::BOOT_MARKER_AT - FLASH_BASE + at, 0));
    }
    not_our_bootloader(|img| img.truncate(0x44));
    not_our_bootloader(|img| img.truncate(5));
}

#[test]
fn a_boot_stream_longer_than_the_bootloader_region_is_out_of_range() {
    let (mut eng, _) = healthy();
    let longer = bootloader(BOOTLOADER_MAX + 1, 7);
    assert_eq!(boot(&mut eng, &longer), Err((Reason::OutOfRange, 0)));
    assert_eq!(boot(&mut eng, &longer[..BOOTLOADER_MAX as usize]).unwrap().stage, Stage::Done);
}

#[test]
fn a_boot_stream_off_our_layout_is_read_only() {
    let mut eng = loader(unit(&pattern(PAGE), None));
    assert_eq!(boot(&mut eng, &bootloader(3 * PAGE, 1)), Err((Reason::ReadOnly, 0)));
}

#[test]
fn a_lost_boot_piece_goes_on_at_the_offset_the_loader_names() {
    let (mut eng, img) = healthy();
    let crc = zlib(&img);
    send(&mut eng, boot_chunk(&img, crc, 0)).unwrap();
    let skipped = send(&mut eng, boot_chunk(&img, crc, 2 * DATA_MAX));
    assert_eq!(skipped, Err((Reason::BadOffset, DATA_MAX as u32)));
    let open = status(&mut eng);
    assert_eq!((open.phase, open.area), (Phase::Checking, Some(Area::Boot)));
    let mut offset = open.next_offset as usize;
    while offset < img.len() {
        offset = send(&mut eng, boot_chunk(&img, crc, offset)).unwrap().next_offset as usize;
    }
    assert_eq!(status(&mut eng).phase, Phase::BootReady);
    assert_eq!(commit(&mut eng, &img), Ok(()));
}

/// Between the reply of a COMMIT and its write no request changes what is written.
#[test]
fn a_boot_piece_after_another_stream_opened_is_wrong_phase() {
    let (mut eng, img) = healthy();
    let next = send(&mut eng, boot_chunk(&img, zlib(&img), 0)).unwrap().next_offset;
    let files = pattern(100);
    check(&mut eng, Area::Drive, 0, &files, zlib(&files)).unwrap();
    let answer = send(&mut eng, boot_chunk(&img, zlib(&img), next as usize));
    assert_eq!(answer, Err((Reason::WrongPhase, 0)));
}

#[test]
fn an_accepted_commit_is_written_whatever_the_host_sends_after_it() {
    let (mut eng, img) = healthy();
    let other = small_app();
    boot(&mut eng, &img).unwrap();
    commit(&mut eng, &img).unwrap();
    assert_eq!(boot(&mut eng, &bootloader(PAGE, 9)), Err((Reason::WrongPhase, 0)));
    let refused = check(&mut eng, Area::App, 0, &other, zlib(&other)).unwrap_err();
    assert_eq!(refused, (Reason::WrongPhase, 0));
    let refused = write(&mut eng, Area::App, 0, &other, zlib(&other)).unwrap_err();
    assert_eq!(refused, (Reason::WrongPhase, 0));
    eng.handle(Request::Hello { protocol: crate::protocol::PROTOCOL_VERSION });
    assert!(eng.device_mut().ops.is_empty());
    eng.run_commit();
    assert!(holds_bootloader(&mut eng, &img));
}

// --- what a COMMIT writes ---------------------------------------------------------------------

/// The pages below the app that were erased, in order.
fn erased(eng: &mut Loader) -> Vec<u32> {
    let erases = eng.device_mut().ops.iter().filter(|op| op.kind == OpKind::Erase);
    erases.map(|op| (op.addr - FLASH_BASE) / PAGE).collect()
}

#[test]
fn a_commit_of_the_bootloader_in_the_flash_writes_no_page() {
    let img = bootloader(3 * PAGE - 98, 1);
    let mut eng = loader(unit(&img, Some(&small_app())));
    replace(&mut eng, &img);
    assert!(eng.device_mut().ops.is_empty());
    let end = status(&mut eng);
    assert!(end.unfinished.is_empty());
    assert_eq!((end.phase, end.area), (Phase::Idle, None));
}

#[test]
fn a_commit_writes_the_pages_that_differ_and_page_0_first_and_last() {
    let old = bootloader(4 * PAGE, 1);
    let mut new = old.clone();
    new[2 * PAGE as usize + 5] ^= 1;
    let mut eng = loader(unit(&old, Some(&small_app())));
    replace(&mut eng, &new);
    assert_eq!(erased(&mut eng), [0, 2, 0]);
    assert!(holds_bootloader(&mut eng, &new));
    let written = eng.device_mut().ops.len();
    eng.run_commit();
    assert_eq!(eng.device_mut().ops.len(), written, "one COMMIT, one write");
    assert_eq!(commit(&mut eng, &new), Err((Reason::WrongPhase, 0)));
}

// --- a power cut after every flash operation --------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Starts {
    Nothing,
    Old,
    App,
    New,
}

/// The replacement the cuts go through: the new image is shorter than the old one, ends inside a
/// word and has a blank word in page 0.
struct Swap {
    before: Fake,
    old: Bytes,
    new: Bytes,
    /// The flash operations without a cut.
    ops: Vec<Op>,
}

impl Swap {
    fn new() -> Swap {
        let old = bootloader(3 * PAGE, 1);
        let mut new = bootloader(2 * PAGE - 98, 7);
        set_word(&mut new, 0x100, u32::MAX);
        let before = unit(&old, Some(&small_app()));
        let mut eng = loader(before.persisted());
        replace(&mut eng, &new);
        assert!(holds_bootloader(&mut eng, &new));
        let ops = eng.device_mut().ops.clone();
        Swap { before, old, new, ops }
    }

    /// Words of page 0 of the new image that are programmed.
    fn words_of_page_0(&self) -> usize {
        self.new[..PAGE as usize].chunks(4).filter(|word| **word != [0xFF; 4]).count()
    }

    /// Runs the replacement once per cut and shows what the power left in the flash, as a loader
    /// started anew. A cut before an operation is the one after the operation before it.
    fn each_cut(&self, mut judge: impl FnMut(usize, Torn, &mut Loader)) {
        for at in 0..self.ops.len() {
            let ways = [Torn::Before, Torn::Half, Torn::After];
            for torn in ways.into_iter().skip(usize::from(at > 0)) {
                let mut device = self.before.persisted();
                device.cut = Some((at, torn));
                let mut eng = loader(device);
                replace(&mut eng, &self.new);
                judge(at, torn, &mut loader(eng.device_mut().persisted()));
            }
        }
    }

    fn starts(&self, eng: &mut Loader) -> Starts {
        if holds_bootloader(eng, &self.new) {
            Starts::New
        } else if holds_bootloader(eng, &self.old) {
            Starts::Old
        } else if page_0_vectors(eng) == vectors(&small_app()) {
            Starts::App
        } else {
            Starts::Nothing
        }
    }

    /// The two spans `ramloader/src/swap.rs` names: from an erase of page 0 until its reset vector
    /// is written, once for the interim and once for the final content.
    fn in_a_span(&self, at: usize, torn: Torn) -> bool {
        let interim = 0..=2;
        let last = self.ops.len() - 1;
        let end = last - self.words_of_page_0()..=last;
        for span in [&interim, &end] {
            let (erase, vector) = (self.ops[*span.start()], self.ops[*span.end()]);
            assert_eq!((erase.kind, erase.addr), (OpKind::Erase, FLASH_BASE));
            assert_eq!((vector.kind, vector.addr), (OpKind::Program, FLASH_BASE + 4));
        }
        [interim, end].into_iter().any(|span| {
            let begun = at > *span.start() || (at == *span.start() && torn != Torn::Before);
            let whole = at > *span.end() || (at == *span.end() && torn == Torn::After);
            begun && !whole
        })
    }
}

#[test]
fn a_cut_after_every_operation_leaves_a_unit_that_starts_outside_the_two_page_0_spans() {
    let swap = Swap::new();
    let mut dead = 0;
    swap.each_cut(|at, torn, eng| {
        let starts = swap.starts(eng);
        let span = swap.in_a_span(at, torn);
        assert_eq!(starts == Starts::Nothing, span, "{at} {:?} {torn:?}: {starts:?}", swap.ops[at]);
        match starts {
            Starts::Nothing => dead += 1,
            Starts::Old => assert_eq!((at, torn), (0, Torn::Before)),
            Starts::New => assert_eq!((at, torn), (swap.ops.len() - 1, Torn::After)),
            // the app that starts is whole, and a loader started from it finishes the work
            Starts::App => {
                replace(eng, &swap.new);
                assert_eq!(swap.starts(eng), Starts::New, "{at} {torn:?}");
            }
        }
    });
    // interim: the erase and two words; final: the erase and every word that is not blank; both
    // cuts of each, but the one after the last word
    assert_eq!(dead, 2 * (1 + 2) - 1 + 2 * (1 + swap.words_of_page_0()) - 1);
}

#[test]
fn a_cut_after_every_operation_leaves_the_app_the_status_page_and_the_calibration_untouched() {
    let swap = Swap::new();
    let app = small_app();
    let mut cuts = 0;
    swap.each_cut(|at, torn, eng| {
        let device = eng.device_mut();
        assert!(device.same_outside_the_bootloader(&swap.before), "{at} {torn:?}");
        assert_eq!(device.app_valid(), Some((app.len() as u32, zlib(&app))), "{at} {torn:?}");
        cuts += 1;
    });
    assert_eq!(cuts, 2 * swap.ops.len() + 1);
}

// --- a flash fault at every page --------------------------------------------------------------

/// A unit whose bootloader pages all differ from the longest image of ours.
fn all_pages_differ() -> (Loader, Bytes, Bytes) {
    let old = bootloader(APP_BASE - FLASH_BASE, 1);
    (loader(unit(&old, Some(&small_app()))), old, bootloader(BOOTLOADER_MAX, 7))
}

/// The state after a write that met a fault: BOOT unfinished in STATUS and in HELLO, the loader
/// alive, the image kept, everything else untouched; and the same COMMIT again, without the fault,
/// finishes the write.
fn alive_and_repeatable(mut eng: Loader, old: &[u8], new: &[u8], what: &str) {
    let after = status(&mut eng);
    assert!(after.unfinished.contains(Area::Boot), "{what}");
    assert_eq!(after.phase, Phase::BootReady, "{what}");
    let before = unit(old, Some(&small_app()));
    assert!(eng.device_mut().same_outside_the_bootloader(&before), "{what}");
    let size = APP_BASE - FLASH_BASE;
    let flash = zlib(&internal(&mut eng, FLASH_BASE, size));
    match eng.handle(Request::Crc(Range { area: Area::Boot, offset: 0, length: size })) {
        Reply::Crc { crc } => assert_eq!(crc, flash, "{what}"),
        other => panic!("{what}: {other:?}"),
    }
    eng.device_mut().fail_erase_addr = None;
    eng.device_mut().corrupt_addr = None;
    assert_eq!(commit(&mut eng, new), Ok(()), "{what}");
    eng.run_commit();
    assert!(holds_bootloader(&mut eng, new), "{what}");
    let end = status(&mut eng);
    assert!(end.unfinished.is_empty() && end.phase == Phase::Idle, "{what}");
}

/// Page 0 holds the interim content: the vectors of the app and nothing else.
fn page_0_is_interim(eng: &mut Loader) -> bool {
    let page = internal(eng, FLASH_BASE, PAGE);
    page[..8] == only(vectors(&small_app())) && page[8..].iter().all(|byte| *byte == 0xFF)
}

/// Pages 1 to `page` - 1 hold the new content, those behind `page` the old one.
fn written_up_to(eng: &mut Loader, page: u32, old: &[u8], new: &[u8]) {
    let bytes = |pages: core::ops::Range<u32>| {
        (pages.start * PAGE) as usize..(pages.end.max(pages.start) * PAGE) as usize
    };
    let flash = internal(eng, FLASH_BASE, APP_BASE - FLASH_BASE);
    assert!(flash[bytes(1..page)] == new[bytes(1..page)], "page {page}");
    assert!(flash[bytes(page + 1..PAGES)] == old[bytes(page + 1..PAGES)], "page {page}");
}

#[test]
fn a_page_that_cannot_be_erased_is_tried_five_times_and_leaves_the_loader_alive() {
    for page in 0..PAGES {
        let (mut eng, old, new) = all_pages_differ();
        eng.device_mut().fail_erase_addr = Some(FLASH_BASE + page * PAGE);
        replace(&mut eng, &new);
        // page 0 comes first, for its interim content; then the pages up to the faulty one
        assert_eq!(eng.device_mut().erase_calls, page + TRIES, "page {page}");
        if page == 0 {
            assert!(holds_bootloader(&mut eng, &old), "the old bootloader still starts");
        } else {
            assert!(page_0_is_interim(&mut eng), "page {page}");
            written_up_to(&mut eng, page, &old, &new);
        }
        alive_and_repeatable(eng, &old, &new, &format!("page {page}"));
    }
}

#[test]
fn a_page_that_does_not_read_back_is_tried_five_times_and_page_0_starts_the_app_again() {
    for page in 0..BOOTLOADER_MAX / PAGE {
        let (mut eng, old, new) = all_pages_differ();
        // a word the interim content does not use: for page 0 only the final content fails
        eng.device_mut().corrupt_addr = Some(FLASH_BASE + page * PAGE + 8);
        replace(&mut eng, &new);
        let interim = |tries: &[u32]| [&[0], tries].concat();
        let expected = if page == 0 {
            let pages: Vec<u32> = (1..PAGES).chain([0; TRIES as usize]).chain([0]).collect();
            interim(&pages)
        } else {
            let pages: Vec<u32> = (1..page).chain([page; TRIES as usize]).collect();
            interim(&pages)
        };
        assert_eq!(erased(&mut eng), expected, "page {page}");
        assert!(page_0_is_interim(&mut eng), "page {page}");
        if page != 0 {
            written_up_to(&mut eng, page, &old, &new);
        }
        alive_and_repeatable(eng, &old, &new, &format!("page {page}"));
    }
}

/// The worst fault: page 0 takes no reset vector at all. Nothing starts then, but the loader is
/// alive and its host can send the COMMIT again.
#[test]
fn a_page_0_that_takes_no_reset_vector_leaves_the_loader_alive() {
    let (mut eng, old, new) = all_pages_differ();
    eng.device_mut().corrupt_addr = Some(FLASH_BASE + 4);
    replace(&mut eng, &new);
    assert_eq!(erased(&mut eng), [0; TRIES as usize]);
    written_up_to(&mut eng, 0, &old, &new);
    alive_and_repeatable(eng, &old, &new, "reset vector");
}

#[test]
fn hello_names_a_bootloader_write_that_met_a_fault() {
    let (mut eng, _, new) = all_pages_differ();
    eng.device_mut().fail_erase_addr = Some(FLASH_BASE + 3 * PAGE);
    replace(&mut eng, &new);
    let hello = Request::Hello { protocol: crate::protocol::PROTOCOL_VERSION };
    match eng.handle(hello) {
        Reply::Hello(hello) => assert!(hello.unfinished.contains(Area::Boot)),
        other => panic!("hello {other:?}"),
    }
    // the session is new: proof, BOOT and COMMIT again
    assert_eq!(commit(&mut eng, &new), Err((Reason::WrongPhase, 0)));
    eng.device_mut().fail_erase_addr = None;
    prove(&mut eng);
    replace(&mut eng, &new);
    assert!(status(&mut eng).unfinished.is_empty());
}

#[test]
fn a_commit_that_met_a_fault_keeps_the_unit_on_until_it_is_finished() {
    let (mut eng, _, new) = all_pages_differ();
    assert!(eng.may_switch_off_idle(), "nothing begun");
    eng.device_mut().fail_erase_addr = Some(FLASH_BASE + 3 * PAGE);
    replace(&mut eng, &new);
    assert!(!eng.may_switch_off_idle(), "after the fault");
    eng.device_mut().fail_erase_addr = None;
    assert_eq!(commit(&mut eng, &new), Ok(()));
    eng.run_commit();
    assert!(holds_bootloader(&mut eng, &new));
    assert!(eng.may_switch_off_idle(), "finished");
}

// --- any flash content ------------------------------------------------------------------------

/// The loader judges the bytes in the flash and nothing else, not who started it: over a page 0 and
/// an app record of any other program it still answers, whatever the layout is taken for.
#[test]
fn over_foreign_bytes_in_page_0_and_in_the_app_record_the_loader_answers() {
    for ours in [false, true] {
        let mut device = unit(&pattern(PAGE), None);
        let mut record = pattern(PAGE);
        if ours {
            // the magic alone makes the layout ours; length and CRC behind it are foreign
            set_word(&mut record, layout::RECORD - layout::RECORD_PAGE, formats::APP_MAGIC);
        }
        device.set_up_bytes(Space::Internal, layout::RECORD_PAGE, &record).unwrap();
        let device = device.persisted();
        assert_eq!(formats::is_ours(&*device), ours);
        assert_eq!(device.app_valid(), None);
        let mut eng = unproven(device);

        match eng.handle(Request::Hello { protocol: crate::protocol::PROTOCOL_VERSION }) {
            Reply::Hello(hello) => assert!(hello.unfinished.is_empty()),
            other => panic!("hello {other:?}"),
        }
        let page_0 = Range { area: Area::Boot, offset: 0, length: 1024 };
        match eng.handle(Request::Read(page_0)) {
            Reply::Read(bytes) => assert_eq!(bytes, &pattern(PAGE)[..1024]),
            other => panic!("read {other:?}"),
        }
        let offset = layout::RECORD_PAGE - FLASH_BASE;
        match eng.handle(Request::Crc(Range { area: Area::Internal, offset, length: PAGE })) {
            Reply::Crc { crc } => assert_eq!(crc, zlib(&record)),
            other => panic!("crc {other:?}"),
        }
        let new = small_app();
        let checked = check(&mut eng, Area::App, 0, &new, zlib(&new)).unwrap();
        assert_eq!(checked.stage, Stage::Done);
        assert!(eng.device_mut().ops.is_empty());
    }
}

mod original;
