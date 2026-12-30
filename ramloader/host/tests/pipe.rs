//! The program over its pipe: every request goes in as a frame, and the files are compared with
//! what the replies say. Unit files are written anew by each test, below the target folder.

use ramloader::crc::{self, SoftUnit};
use ramloader::protocol::{
    Area, Chunk, DATA_MAX, Kind, MAX_FRAME, PROTOCOL_VERSION, Parser, Phase, Range, Reason, Reply,
    Request, Stage,
};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

const PROGRAM: &str = env!("CARGO_BIN_EXE_ramloader-host");
const INTERNAL_BYTES: usize = 0x8_0000;
const DRIVE_BYTES: usize = 0x80_0000;
const FPGA_BYTES: usize = 0x20_0000;
const APP_AT: usize = 0x6000;
const RECORD_PAGE_AT: usize = 0x7_C800;
const RECORD_END: usize = 0x7_D000;

fn zlib(bytes: &[u8]) -> u32 {
    crc::of_bytes(&mut SoftUnit::new(), bytes)
}

fn pattern(length: usize, seed: usize) -> Vec<u8> {
    (0..length).map(|at| (at * seed + at / 256) as u8).collect()
}

/// Bytes that begin with a stack pointer and a reset vector.
fn program(length: usize, seed: usize, reset: u32) -> Vec<u8> {
    let mut bytes = pattern(length, seed);
    bytes[..4].copy_from_slice(&0x2001_0000u32.to_le_bytes());
    bytes[4..8].copy_from_slice(&reset.to_le_bytes());
    bytes
}

fn bootloader(seed: usize) -> Vec<u8> {
    let mut bytes = program(9000, seed, 0x0800_0145);
    bytes[0x40..0x48].copy_from_slice(b"REOWBOOT");
    bytes
}

fn app() -> Vec<u8> {
    program(30_001, 5, 0x0800_6101)
}

/// A folder with the files of a unit that has our bootloader and no app.
fn unit_files(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(name);
    fs::create_dir_all(&dir).unwrap();
    let mut internal = vec![0xFF; INTERNAL_BYTES];
    let old = bootloader(3);
    internal[..old.len()].copy_from_slice(&old);
    fs::write(dir.join("internal.bin"), internal).unwrap();
    fs::write(dir.join("option.bin"), pattern(48, 11)).unwrap();
    fs::write(dir.join("drive.bin"), pattern(DRIVE_BYTES, 13)).unwrap();
    fs::write(dir.join("fpga.bin"), pattern(FPGA_BYTES, 17)).unwrap();
    settings(&dir, "");
    dir
}

fn settings(dir: &Path, text: &str) {
    fs::write(dir.join("settings.txt"), text).unwrap();
}

/// The pieces of a stream.
fn chunks(area: Area, start: u32, bytes: &[u8]) -> impl Iterator<Item = Chunk<'_>> {
    let (total_length, total_crc) = (bytes.len() as u32, zlib(bytes));
    bytes.chunks(DATA_MAX).enumerate().map(move |(index, data)| Chunk {
        area,
        flags: 0,
        start,
        offset: (index * DATA_MAX) as u32,
        total_length,
        total_crc,
        data,
    })
}

struct Host {
    child: Child,
    requests: ChildStdin,
    replies: ChildStdout,
    seq: u16,
}

impl Host {
    fn start(dir: &Path) -> Host {
        let mut child = Command::new(PROGRAM)
            .arg(dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let (requests, replies) = (child.stdin.take().unwrap(), child.stdout.take().unwrap());
        Host { child, requests, replies, seq: 0 }
    }

    /// Sends the request and gives what `look` takes from its reply.
    fn ask<T>(&mut self, request: &Request<'_>, look: impl FnOnce(Reply<'_>) -> T) -> T {
        self.ask_until_gone(request, look).expect("a reply")
    }

    /// As `ask`; `None` when the program ends without a reply.
    fn ask_until_gone<T>(
        &mut self,
        request: &Request<'_>,
        look: impl FnOnce(Reply<'_>) -> T,
    ) -> Option<T> {
        let mut frame = [0; MAX_FRAME];
        let length = request.encode(&mut SoftUnit::new(), self.seq, &mut frame).unwrap();
        self.requests.write_all(&frame[..length]).unwrap();
        let mut parser = Parser::new();
        let mut byte = [0];
        let reply = loop {
            if self.replies.read(&mut byte).unwrap() == 0 {
                return None;
            }
            parser.push(byte[0]);
            if let Some(reply) = parser.poll(&mut SoftUnit::new()) {
                break reply;
            }
        };
        assert_eq!(reply.seq, self.seq);
        self.seq = self.seq.wrapping_add(1);
        Some(look(Reply::decode(reply.kind, reply.payload).unwrap()))
    }

    fn hello(&mut self) -> (u16, u32) {
        self.ask(&Request::Hello { protocol: PROTOCOL_VERSION }, |reply| match reply {
            Reply::Hello(hello) => (hello.battery_mv, hello.chip_id),
            other => panic!("{other:?}"),
        })
    }

    fn read(&mut self, area: Area, offset: u32, length: u32) -> Result<Vec<u8>, Reason> {
        self.ask(&Request::Read(Range { area, offset, length }), |reply| match reply {
            Reply::Read(bytes) => Ok(bytes.to_vec()),
            Reply::Error { reason, .. } => Err(reason),
            other => panic!("{other:?}"),
        })
    }

    fn prove(&mut self, dir: &Path) {
        let crc = zlib(&fs::read(dir.join("internal.bin")).unwrap());
        self.ask(&Request::Proof { crc }, |reply| assert_eq!(reply, Reply::Proven));
    }

    /// A whole stream; the refusal of the piece that had one.
    fn stream(&mut self, kind: Kind, area: Area, start: u32, bytes: &[u8]) -> Result<(), Reason> {
        let mut stage = Stage::More;
        for chunk in chunks(area, start, bytes) {
            let request = match kind {
                Kind::Check => Request::Check(chunk),
                Kind::Write => Request::Write(chunk),
                Kind::Boot => Request::Boot(chunk),
                other => panic!("{other:?} is no stream"),
            };
            stage = self.ask(&request, |reply| match reply {
                Reply::Check(done) | Reply::Write(done) | Reply::Boot(done) => Ok(done.stage),
                Reply::Error { reason, .. } => Err(reason),
                other => panic!("{other:?}"),
            })?;
        }
        assert_eq!(stage, Stage::Done);
        Ok(())
    }

    /// Whether the program was gone before the WRITE of `bytes` had all its replies.
    fn write_is_cut(&mut self, area: Area, bytes: &[u8]) -> bool {
        chunks(area, 0, bytes).any(|chunk| {
            let taken = |reply: Reply<'_>| assert!(matches!(reply, Reply::Write(_)), "{reply:?}");
            self.ask_until_gone(&Request::Write(chunk), taken).is_none()
        })
    }

    fn write(&mut self, area: Area, start: u32, bytes: &[u8]) -> Result<(), Reason> {
        self.stream(Kind::Check, area, start, bytes)?;
        self.stream(Kind::Write, area, start, bytes)
    }

    fn commit(&mut self, bytes: &[u8]) -> Result<(), Reason> {
        self.stream(Kind::Boot, Area::Boot, 0, bytes)?;
        let commit = Request::Commit { length: bytes.len() as u32, crc: zlib(bytes) };
        self.ask(&commit, |reply| match reply {
            Reply::Committed => Ok(()),
            Reply::Error { reason, .. } => Err(reason),
            other => panic!("{other:?}"),
        })
    }

    fn reset(mut self) {
        self.ask(&Request::Reset, |reply| assert_eq!(reply, Reply::Reset));
        assert_eq!(self.exit_code(), Some(0));
    }

    /// The port closes first, so a program that did not end by itself ends with code 0.
    fn exit_code(mut self) -> Option<i32> {
        drop(self.requests);
        self.child.wait().unwrap().code()
    }
}

/// The unit after an app write in a session of its own.
fn unit_with_app(name: &str) -> PathBuf {
    let dir = unit_files(name);
    let mut host = Host::start(&dir);
    host.hello();
    host.prove(&dir);
    assert_eq!(host.write(Area::App, 0, &app()), Ok(()));
    host.reset();
    dir
}

fn assert_bootloader_and_app(dir: &Path, boot: &[u8]) {
    let internal = fs::read(dir.join("internal.bin")).unwrap();
    assert!(internal.starts_with(boot), "the bootloader");
    assert!(internal[boot.len()..APP_AT].iter().all(|&byte| byte == 0xFF), "behind it");
    assert!(internal[APP_AT..].starts_with(&app()), "the app");
}

#[test]
fn what_the_replies_say_is_in_the_files() {
    let dir = unit_files("whole_session");
    let file = |name: &str| fs::read(dir.join(name)).unwrap();
    let (drive, fpga, option) = (file("drive.bin"), file("fpga.bin"), file("option.bin"));

    let mut host = Host::start(&dir);
    host.hello();
    assert_eq!(host.read(Area::Drive, 0x7F_FC00, 1024), Ok(drive[0x7F_FC00..].to_vec()));
    assert_eq!(host.read(Area::FpgaB, 0x100, 8), Ok(fpga[0x10_0100..0x10_0108].to_vec()));
    assert_eq!(host.read(Area::Opt, 0, 48), Ok(option.clone()));
    host.prove(&dir);

    let sectors = pattern(5000, 7);
    assert_eq!(host.write(Area::Drive, 0x3000, &sectors), Ok(()));
    assert_eq!(host.read(Area::Drive, 0x3000, 1024), Ok(sectors[..1024].to_vec()));
    let written = file("drive.bin");
    // no assert_eq: a difference would print the whole chip
    assert!(written[0x3000..].starts_with(&sectors));
    assert!(written[..0x3000] == drive[..0x3000]);
    assert!(written[0x5000..] == drive[0x5000..]);

    assert_eq!(host.write(Area::App, 0, &app()), Ok(()));
    let boot = bootloader(9);
    assert_eq!(host.commit(&boot), Ok(()));
    host.reset();
    assert_bootloader_and_app(&dir, &boot);
    let internal = file("internal.bin");
    let app_end = (APP_AT + app().len()).next_multiple_of(2048);
    assert!(internal[app_end..RECORD_PAGE_AT].iter().all(|&byte| byte == 0xFF));
    assert!(internal[RECORD_END..].iter().all(|&byte| byte == 0xFF));
    assert!(file("fpga.bin") == fpga && file("option.bin") == option);
}

#[test]
fn a_new_start_on_the_files_of_a_cut_commit_finishes_it() {
    let dir = unit_with_app("cut_commit");
    let boot = bootloader(9);
    for (round, cut) in ["0 half", "1 after", "700 half", "1500 before"].into_iter().enumerate() {
        let before = fs::read(dir.join("internal.bin")).unwrap();
        // another bootloader each round, so every COMMIT has pages to write
        let next = if round % 2 == 0 { boot.clone() } else { bootloader(3) };
        settings(&dir, &format!("cut = {cut}"));
        let mut host = Host::start(&dir);
        host.hello();
        host.prove(&dir);
        assert_eq!(host.commit(&next), Ok(()), "{cut}");
        assert_eq!(host.exit_code(), Some(3), "{cut}");
        let torn = fs::read(dir.join("internal.bin")).unwrap();
        assert!(torn != before && !torn.starts_with(&next), "{cut}");

        settings(&dir, "");
        let mut host = Host::start(&dir);
        host.hello();
        host.prove(&dir);
        assert_eq!(host.commit(&next), Ok(()), "{cut}");
        host.reset();
        assert_bootloader_and_app(&dir, &next);
    }
}

/// A reply to the request the power went in would tell a host that its bytes are stored.
#[test]
fn a_cut_in_a_write_has_no_reply_and_the_count_goes_on_into_the_commit() {
    let dir = unit_files("cut_write");
    let start = || {
        let mut host = Host::start(&dir);
        host.hello();
        host.prove(&dir);
        host
    };
    for cut in ["0 half", "3 before", "9 half", "20 after"] {
        settings(&dir, &format!("cut = {cut}"));
        let mut host = start();
        assert_eq!(host.stream(Kind::Check, Area::App, 0, &app()), Ok(()), "{cut}");
        assert!(host.write_is_cut(Area::App, &app()), "{cut}");
        assert_eq!(host.exit_code(), Some(3), "{cut}");
    }
    settings(&dir, "cut = 8000 half");
    let mut host = start();
    assert_eq!(host.write(Area::App, 0, &app()), Ok(()));
    assert_eq!(host.commit(&bootloader(9)), Ok(()));
    assert_eq!(host.exit_code(), Some(3));

    settings(&dir, "");
    let mut host = start();
    assert_eq!(host.commit(&bootloader(9)), Ok(()));
    host.reset();
    assert_bootloader_and_app(&dir, &bootloader(9));
}

#[test]
fn the_settings_file_holds_from_the_next_request_on() {
    let dir = unit_with_app("settings");
    settings(&dir, "battery_mv = 4100\nchip_id = 0xCAFE\n");
    let mut host = Host::start(&dir);
    assert_eq!(host.hello(), (4100, 0xCAFE));
    host.prove(&dir);
    let sector = pattern(4096, 7);
    settings(&dir, "battery_mv = 3300");
    assert_eq!(host.write(Area::Drive, 0, &sector), Err(Reason::BatteryLow));
    settings(&dir, "");
    assert_eq!(host.write(Area::Drive, 0, &sector), Ok(()));

    let info = Command::new(PROGRAM).arg("--info").output().unwrap();
    let info = String::from_utf8(info.stdout).unwrap();
    let pinned = |host: &mut Host| {
        host.ask(&Request::Image, |reply| match reply {
            Reply::Image(image) => info.contains(&format!(
                r#""image_length": {}, "header_crc": "{:08x}", "read_only_length": {}, "read_only_crc": "{:08x}""#,
                image.length, image.header_crc, image.read_only_length, image.read_only_crc
            )),
            other => panic!("{other:?}"),
        })
    };
    assert!(pinned(&mut host));
    settings(&dir, "image = changed");
    assert!(!pinned(&mut host));
    assert_eq!(host.commit(&bootloader(9)), Err(Reason::ImageChanged));
    settings(&dir, "");
    assert!(pinned(&mut host));
    assert_eq!(host.commit(&bootloader(9)), Ok(()));
    host.reset();
}

#[test]
fn a_flash_fault_in_a_commit_leaves_the_boot_area_unfinished_until_the_next_commit() {
    let dir = unit_with_app("commit_fault");
    let mut host = Host::start(&dir);
    host.hello();
    host.prove(&dir);
    settings(&dir, "commit_fault = 3");
    assert_eq!(host.commit(&bootloader(9)), Ok(()));
    let boot_unfinished = |host: &mut Host| {
        host.ask(&Request::Status, |reply| match reply {
            Reply::Status(status) => status.unfinished.contains(Area::Boot),
            other => panic!("{other:?}"),
        })
    };
    assert!(boot_unfinished(&mut host));
    settings(&dir, "");
    assert_eq!(host.commit(&bootloader(9)), Ok(()));
    assert!(!boot_unfinished(&mut host));
    host.reset();
    assert_bootloader_and_app(&dir, &bootloader(9));
}

#[test]
fn a_proof_after_a_passed_check_is_taken_and_keeps_the_check() {
    let dir = unit_files("proof_after_check");
    let sector = pattern(4096, 7);
    let mut host = Host::start(&dir);
    host.hello();
    assert_eq!(host.stream(Kind::Check, Area::Drive, 0, &sector), Ok(()));
    host.prove(&dir);
    host.ask(&Request::Status, |reply| match reply {
        Reply::Status(status) => assert_eq!(status.phase, Phase::Checked),
        other => panic!("{other:?}"),
    });
    assert_eq!(host.stream(Kind::Write, Area::Drive, 0, &sector), Ok(()));
    host.reset();
}

#[test]
fn a_read_longer_than_a_payload_is_a_bad_payload() {
    let mut host = Host::start(&unit_files("long_read"));
    host.hello();
    assert_eq!(host.read(Area::Drive, 0, 1025), Err(Reason::BadPayload));
    assert_eq!(host.read(Area::Drive, 0, 1024).map(|bytes| bytes.len()), Ok(1024));
    host.reset();
}

#[test]
fn a_frame_that_stops_is_given_up_after_a_silence() {
    let mut host = Host::start(&unit_files("silence"));
    host.hello();
    let mut frame = [0; MAX_FRAME];
    let length = Request::Status.encode(&mut SoftUnit::new(), 1, &mut frame).unwrap();
    // its length field promises bytes that never come
    frame[length - 5] = 3;
    host.requests.write_all(&frame[..length]).unwrap();
    std::thread::sleep(std::time::Duration::from_millis(400));
    host.ask(&Request::Status, |reply| assert!(matches!(reply, Reply::Status(_))));
    host.reset();
}

#[test]
fn a_file_of_another_size_is_refused() {
    let dir = unit_files("wrong_size");
    fs::write(dir.join("fpga.bin"), [0; 100]).unwrap();
    assert_eq!(Host::start(&dir).exit_code(), Some(1));
}
