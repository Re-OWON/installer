//! The RAM loader as a program of the PC: the protocol `Link` and the write engine of the image,
//! over the flash double of the engine tests with its chips in files. What it takes and prints is
//! in `ramloader/host/README.md`.
#![forbid(unsafe_code)]

mod files;
mod image;
mod settings;
mod sha256;
mod unit;

use ramloader::cdc::DATA_PACKET_BYTES;
use ramloader::crc::SoftUnit;
use ramloader::engine::{Engine, Scratch};
use ramloader::protocol::{Area, Handler, IDLE_MS, Link, Reply, Request};
use ramloader::runtime::{self, Action};
use settings::Settings;
use std::io::{Read, Write};
use std::path::Path;
use std::process::ExitCode;
use std::sync::mpsc::{Receiver, RecvTimeoutError, sync_channel};
use std::time::Duration;
use unit::HostUnit;

const USAGE: &str = "usage: ramloader-host DIR | ramloader-host --info";
/// Exit code when the power went at a flash operation, as the settings file asked.
const POWER_CUT: u8 = 3;

/// Why the loader stopped.
enum End {
    PortClosed,
    Reset,
    PowerOff,
    PowerCut,
}

/// The engine as the handler of the `Link`; it keeps the action a RESET or OFF reply asks for.
struct Acting<'e, 's> {
    engine: &'e mut Engine<'s, HostUnit>,
    pending: Option<Action>,
}

impl Handler for Acting<'_, '_> {
    fn handle(&mut self, request: Request<'_>) -> Reply<'_> {
        let reply = self.engine.handle(request);
        self.pending = runtime::action_after(&reply).or(self.pending);
        reply
    }
}

/// The host's end of the pipe and the count of the bytes that went through it.
struct Port {
    received: u64,
    sent: u64,
    fault: Option<std::io::Error>,
}

impl Port {
    fn send(&mut self, reply: &[u8]) {
        let mut out = std::io::stdout().lock();
        match out.write_all(reply).and_then(|()| out.flush()) {
            Ok(()) => self.sent += reply.len() as u64,
            Err(fault) => self.fault = Some(fault),
        }
    }

    fn check(&mut self) -> Result<(), String> {
        self.fault.take().map_or(Ok(()), |fault| Err(format!("stdout: {fault}")))
    }

    /// Tells the host what the flash did, then how far it was served: a lost frame has no reply to
    /// wait for.
    fn report(&self, engine: &mut Engine<'_, HostUnit>) {
        let mut lines = change_lines(engine.device_mut());
        let unfinished = unfinished_areas(engine);
        let Port { received, sent, .. } = self;
        lines += &format!("served {received} replied {sent} unfinished {unfinished}\n");
        tell(&lines);
    }
}

/// Writes `lines` to stderr in one piece: stderr has no buffer, so each formatted value would be a
/// write of its own that wakes the host.
fn tell(lines: &str) {
    eprint!("{lines}");
}

fn change_lines(unit: &mut HostUnit) -> String {
    unit.take_changes().map(|change| change + "\n").collect()
}

/// The codes of the areas the engine calls unfinished, or `-`. It is asked without the `Link`,
/// which keeps the sequence and the last reply of the host.
fn unfinished_areas(engine: &mut Engine<'_, HostUnit>) -> String {
    let Reply::Status(status) = engine.handle(Request::Status) else {
        return "unknown".into();
    };
    let areas = Area::ALL.iter().filter(|&&area| status.unfinished.contains(area));
    let codes: Vec<_> = areas.map(|area| area.code().to_string()).collect();
    if codes.is_empty() { "-".into() } else { codes.join(",") }
}

/// The bytes of stdin as they arrive; the channel closes with stdin.
fn stdin_pieces() -> Receiver<std::io::Result<Vec<u8>>> {
    let (sender, pieces) = sync_channel(1);
    std::thread::spawn(move || {
        let mut buf = [0; 4096];
        loop {
            let piece = match std::io::stdin().read(&mut buf) {
                Ok(0) => return,
                Ok(count) => Ok(buf[..count].to_vec()),
                Err(fault) => Err(fault),
            };
            let failed = piece.is_err();
            if sender.send(piece).is_err() || failed {
                return;
            }
        }
    });
    pieces
}

/// What follows the replies of one packet, in the order of the run loop of the image: the write of
/// an accepted COMMIT, then a RESET or OFF.
fn after_replies(
    engine: &mut Engine<'_, HostUnit>,
    settings: &Settings,
    pending: Option<Action>,
) -> Result<Option<End>, String> {
    if engine.commit_pending() {
        engine.device_mut().plan_fault(settings.commit_fault);
        engine.run_commit();
        engine.device_mut().plan_fault(None);
    }
    engine.device_mut().check_files()?;
    if engine.device_mut().power_gone().get() {
        return Ok(Some(End::PowerCut));
    }
    Ok(pending.map(|action| match action {
        Action::Reset => End::Reset,
        Action::PowerOff => End::PowerOff,
    }))
}

fn serve(dir: &Path) -> Result<End, String> {
    let settings_path = dir.join("settings.txt");
    let image = image::build();
    let unit = HostUnit::open(dir, image)?;
    let power_gone = unit.power_gone();
    let mut settings = Settings::read(&settings_path)?;
    let mut scratch = Scratch::new();
    // the image is whole at the start; the settings hold from the first request on
    let mut engine = Engine::new(unit, image, &mut scratch);

    let mut frame_crc = SoftUnit::new();
    let mut link = Link::new();
    let mut port = Port { received: 0, sent: 0, fault: None };
    let pieces = stdin_pieces();
    port.report(&mut engine);
    loop {
        let piece = match pieces.recv_timeout(Duration::from_millis(u64::from(IDLE_MS))) {
            Ok(piece) => piece.map_err(|fault| format!("stdin: {fault}"))?,
            Err(RecvTimeoutError::Timeout) => Vec::new(),
            Err(RecvTimeoutError::Disconnected) => return Ok(End::PortClosed),
        };
        settings = if piece.is_empty() { settings } else { Settings::read(&settings_path)? };
        engine.device_mut().apply(&settings);
        // a silence is one packet without bytes
        let packets = piece.chunks(DATA_PACKET_BYTES).chain(piece.is_empty().then_some(&[][..]));
        for packet in packets {
            let mut acting = Acting { engine: &mut engine, pending: None };
            // a reply that is made after the power went never leaves the unit
            let send = |reply: &[u8]| {
                if !power_gone.get() {
                    port.send(reply);
                }
            };
            if packet.is_empty() {
                link.idle(&mut frame_crc, &mut acting, send);
            } else {
                link.receive(packet, &mut frame_crc, &mut acting, send);
            }
            let pending = acting.pending;
            port.received += packet.len() as u64;
            port.check()?;
            if let Some(end) = after_replies(&mut engine, &settings, pending)? {
                // no `served` line: the program takes nothing more, and its last line says why
                tell(&change_lines(engine.device_mut()));
                return Ok(end);
            }
        }
        if !piece.is_empty() {
            port.report(&mut engine);
        }
    }
}

fn main() -> ExitCode {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let dir = match args.as_slice() {
        [flag] if flag == "--info" => {
            println!("{}", image::info(&image::build()));
            return ExitCode::SUCCESS;
        }
        [dir] if !dir.to_string_lossy().starts_with('-') => Path::new(dir),
        _ => {
            eprintln!("{USAGE}");
            return ExitCode::from(2);
        }
    };
    let (text, code) = match serve(dir) {
        Ok(End::PortClosed) => ("end: port closed".into(), ExitCode::SUCCESS),
        Ok(End::Reset) => ("end: reset".into(), ExitCode::SUCCESS),
        Ok(End::PowerOff) => ("end: off".into(), ExitCode::SUCCESS),
        Ok(End::PowerCut) => ("end: power cut".into(), ExitCode::from(POWER_CUT)),
        Err(fault) => (format!("ramloader-host: {fault}"), ExitCode::FAILURE),
    };
    eprintln!("{text}");
    code
}
