//! The write engine: the state machine behind CHECK and WRITE for APP, DRIVE, FPGA_A and FPGA_B,
//! over the traits in `device`, and behind BOOT and COMMIT (`commit`). HELLO, STATUS, CRC, READ and
//! PROOF are answered here, IMAGE in `image`. Pure code, no hardware, host-tested on flash doubles.
//!
//! The rules it keeps are in `ramloader/README.md` ("Write engine"): WRITE needs a passed CHECK of
//! the same stream, the battery floor, the backup proof, the ids and a quiet SPI1 bus; CHECK proves
//! the whole data arrived (CRC) and the image form; WRITE skips units equal to the flash, erases
//! and programs the rest with retries, reads the range back and writes the validity mark last.

mod commit;
mod device;
mod image;
mod jump_record;
mod own_copy;
mod sign;

#[cfg(not(target_os = "none"))] // host builds: the tests and `ramloader/host`
#[expect(clippy::new_without_default, reason = "a unit ready for a write is no neutral default")]
pub mod double;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod tests_commit;
#[cfg(test)]
mod tests_original;
#[cfg(test)]
mod tests_own_copy;
#[cfg(test)]
mod tests_stream;

pub use device::{BootParts, Device, Environment, FlashFault, Memories};
pub use image::LoaderImage;
pub use own_copy::{HEAD, START_CODE_CRC};

use self::commit::BootImage;

use crate::app_start;
use crate::areas::{self, Geo};
use crate::battery::{self as low_battery, Low};
use crate::crc::Crc;
use crate::flash::ReadFault;
use crate::formats::{self, Layout};
use crate::fpga_image::HELD_LEN;
use crate::layout::{self, Grant, Rule, Space};
use crate::protocol::{
    Area, AreaSet, Handler, Hello, JumpRecord, Phase, Range, Reason, Reply, Request, Status,
};
use crate::spi_flash::{chip_fits, chip_reads};
use crate::swap;

/// The working window: the 4 KB RAM block. A drive sector (4 KB) and two app pages fit; the FPGA
/// 64 KB block is handled in these windows (see the README's confirm-before-erase note).
const WINDOW: usize = 4096;
/// Most windows a stream can have: the whole drive (8 MB / 4 KB).
const MAX_WINDOWS: usize = (layout::DRIVE_BYTES / WINDOW as u32) as usize;
/// Bytes of a flash read / read-back sub-chunk and of a READ reply.
const CHUNK: usize = 1024;
/// Tries per erase and per program before a unit stops the stream.
const TRIES: u8 = 5;

/// Why a request is refused, with the detail of its error reply.
struct Refuse {
    reason: Reason,
    detail: u32,
}

fn refuse(reason: Reason, detail: u32) -> Refuse {
    Refuse { reason, detail }
}

/// The detail of a `FlashFault` over a flash chip the areas do not fit into: one of these, which no
/// address reaches, plus the ID of the chip.
pub const FPGA_CHIP_DETAIL: u32 = 0xF000_0000;
pub const DRIVE_CHIP_DETAIL: u32 = 0xD000_0000;

fn chip_refusal(space: Space, id: [u8; 3]) -> Refuse {
    let chip = if space == Space::Spi1 { FPGA_CHIP_DETAIL } else { DRIVE_CHIP_DETAIL };
    refuse(Reason::FlashFault, chip | u32::from_be_bytes([0, id[0], id[1], id[2]]))
}

impl From<FlashFault> for Refuse {
    fn from(_: FlashFault) -> Refuse {
        // a fault with no address known (a read); a flash op with an address uses `refuse` itself
        refuse(Reason::FlashFault, 0)
    }
}

/// What the last CHECK found per window of its stream, for the WRITE after it: the low 16 bits of
/// the running CRC at the end of the window (WRITE confirms each window against it before it
/// touches the flash: confirm-before-erase) and one bit "its bytes equal the flash" (WRITE may skip
/// the window). An index behind the largest stream is never recorded and never confirmed.
pub struct Windows {
    marks: [u16; MAX_WINDOWS],
    equal: [u64; MAX_WINDOWS / 64],
}

impl Windows {
    const fn new() -> Windows {
        Windows { marks: [0; MAX_WINDOWS], equal: [0; MAX_WINDOWS / 64] }
    }

    /// No window of the last CHECK counts as equal.
    fn forget_equal(&mut self) {
        self.equal.fill(0);
    }

    fn record(&mut self, index: usize, mark: u16, equal: bool) {
        if let Some(slot) = self.marks.get_mut(index) {
            *slot = mark;
            let bit = 1 << (index % 64);
            let word = &mut self.equal[index / 64];
            *word = if equal { *word | bit } else { *word & !bit };
        }
    }

    /// The window's running CRC is the one the CHECK recorded.
    fn confirm(&self, index: usize, mark: u16) -> bool {
        self.marks.get(index) == Some(&mark)
    }

    fn equal(&self, index: usize) -> bool {
        self.equal.get(index / 64).is_some_and(|word| word & (1 << (index % 64)) != 0)
    }
}

/// The shapes of a write, each with its own erase unit and validity mark: the APP image (pages of
/// 2 KB, the record last), the app of the original layout (pages of 2 KB, its two vector words
/// last), the original bootloader with all that lies below its app (pages of 2 KB, page 0 last),
/// the original app over the loader's own copy (pages of 2 KB, those of the copy last), the user
/// drive (sectors of 4 KB, no mark) and an FPGA image (64 KB blocks programmed in 4 KB
/// windows, `HELD_LEN` bytes of its first frame last).
#[derive(Clone, Copy, PartialEq, Eq)]
enum Shape {
    App,
    OriginalApp,
    OriginalBoot,
    OwnCopy,
    Drive,
    Fpga,
}

impl Shape {
    /// The window held in RAM and the unit of the equality bits and the running-CRC marks: a page
    /// (APP), a sector (drive) or a 4 KB slice of a 64 KB block (FPGA).
    fn step(self) -> u32 {
        match self {
            Shape::App | Shape::OriginalApp | Shape::OriginalBoot | Shape::OwnCopy => layout::PAGE,
            Shape::Drive => layout::DRIVE_SECTOR,
            Shape::Fpga => WINDOW as u32,
        }
    }
}

/// A CHECK that passed, kept for the WRITE gate: the same `(area, start, length, crc)` must be
/// written, with the same word on the original firmware. What the CHECK found per window lives
/// in `Windows`, which no request overwrites while this holds.
#[derive(Clone, Copy)]
struct Checked {
    area: Area,
    start: u32,
    length: u32,
    crc: u32,
    original: bool,
}

/// An open CHECK or WRITE stream.
struct Stream {
    writing: bool,
    shape: Shape,
    area: Area,
    spec: Geo,
    start: u32,
    length: u32,
    crc: u32,
    /// The CRC-32 of the bytes consumed so far, on the chip's one CRC unit.
    running: Crc,
    /// Bytes of the stream consumed so far (= the offset the next piece must carry).
    consumed: u32,
    /// Bytes in `buf` of the current window.
    filled: usize,
    /// The current window's offset from `start`.
    window_from: u32,
    /// The current FPGA 64 KB block was erased, so all its windows are programmed.
    block_erased: bool,
    /// A WRITE whose data already equal the flash and whose validity mark is valid for this very
    /// length and CRC: nothing is erased or programmed and the mark stays (README: a re-flash of
    /// the same image touches no flash).
    equal_image: bool,
    /// The host flagged the stream as a part of the original firmware: no header of ours.
    original: bool,
    /// A WRITE of FPGA_B with the permission to change the slot: the jump record follows it.
    jump_record: bool,
    /// Bytes of the first window that are needed at the end: of an FPGA image the header a CHECK
    /// judges or the held bytes a WRITE programs last; of an app its vectors, which are written
    /// last in the original layout.
    kept: [u8; HELD_LEN],
}

impl Stream {
    fn next_offset(&self) -> u32 {
        self.consumed
    }
}

/// The engine's large working memory: the 4 KB window, the 1 KB flash/READ sub-chunk and the
/// tables of the last CHECK. Borrowed
/// by `Engine` as a `&mut Scratch`, taken once as a `&'static mut` at start-up.
pub struct Scratch {
    /// The current window (and a scratch for the proof). A stream of pages fills its lower half;
    /// the upper half keeps page 0 of the original bootloader until it is written last.
    buf: [u8; WINDOW],
    /// A READ reply and the flash sub-chunks of compare and read-back.
    chunk: [u8; CHUNK],
    windows: Windows,
}

impl Scratch {
    pub const fn new() -> Scratch {
        Scratch { buf: [0; WINDOW], chunk: [0; CHUNK], windows: Windows::new() }
    }
}

impl Default for Scratch {
    fn default() -> Scratch {
        Scratch::new()
    }
}

/// The engine: the session state, the borrowed buffers and the device behind the traits.
pub struct Engine<'a, D> {
    device: D,
    image: LoaderImage,
    /// CRC-32 of the read-only bytes of `image` when the loader started.
    image_crc: u32,
    proof_ok: bool,
    /// `is_ours` of the flash, read once per start of the loader (the record is one of its signs,
    /// the first APP erase removes it, so the cached value outlives a HELLO). A finished
    /// bootloader write makes it true: the marker is in the flash then.
    ours: Option<bool>,
    unfinished: AreaSet,
    /// The app of the original layout is whole in the flash: a WRITE of it finished since this
    /// loader started and no APP write erased anything since. The original bootloader is written
    /// behind it only.
    original_app: bool,
    /// The pages of the loader's own copy are being replaced and not all of them are: the flash
    /// starts nothing, and the copy is too broken to show that the original app may go there.
    own_copy_begun: bool,
    /// What the last finished WRITE of FPGA_B found; it describes the flash, so a HELLO keeps it.
    jump_record: Option<JumpRecord>,
    stream: Option<Stream>,
    checked: Option<Checked>,
    boot: BootImage,
    /// The window, the sub-chunk and the tables of the last CHECK.
    scratch: &'a mut Scratch,
}

impl<'a, D: Device> Engine<'a, D> {
    pub fn new(mut device: D, image: LoaderImage, scratch: &'a mut Scratch) -> Engine<'a, D> {
        Engine {
            image_crc: image.crc(device.boot_parts().0),
            image,
            device,
            proof_ok: false,
            ours: None,
            unfinished: AreaSet::new(),
            original_app: false,
            own_copy_begun: false,
            jump_record: None,
            stream: None,
            checked: None,
            boot: BootImage::Empty,
            scratch,
        }
    }

    /// `is_ours` of the flash, read once and cached for the session.
    fn ours(&mut self) -> bool {
        match self.ours {
            Some(ours) => ours,
            None => {
                let ours = self.device.is_ours();
                self.ours = Some(ours);
                ours
            }
        }
    }

    /// Whose layout the flash has. It takes the CRC unit when the layout is not ours, so no stream
    /// may be open. The original layout stays that until its replacement is finished: a fault
    /// leaves BOOT unfinished, a power cut the page 0 that starts the app.
    fn found_layout(&mut self) -> Layout {
        if self.ours() {
            return Layout::Ours;
        }
        if self.boot_begun() || formats::is_original(self.device.boot_parts().0) {
            Layout::Original
        } else {
            Layout::Unknown
        }
    }

    /// A write of the bootloader over another layout has begun: a fault left BOOT unfinished, or
    /// the start code of the original app is in page 0 or, as the sign of such a write, in
    /// `sign::SIGN_PAGE`.
    fn boot_begun(&mut self) -> bool {
        let (chip, _) = self.device.boot_parts();
        let starts_app = |start: [u32; app_start::WORDS]| {
            swap::page_0_starts(chip, &start) || sign::stands(chip, &start)
        };
        self.unfinished.contains(Area::Boot) || app_start::page_0(chip).is_some_and(starts_app)
    }

    /// Whether the loader may switch the unit off by itself. Not while BOOT is unfinished: the unit
    /// may not start again, and the image in RAM would be lost. Not in the last step over the
    /// loader's own copy either.
    pub fn may_switch_off_idle(&self) -> bool {
        !self.unfinished.contains(Area::Boot) && !self.own_copy_begun
    }

    /// The device, for the loader's main loop (power key, watchdog).
    pub fn device_mut(&mut self) -> &mut D {
        &mut self.device
    }

    /// A WRITE needs a new CHECK from here on, and no window counts as equal to the flash.
    fn forget_check(&mut self) {
        self.checked = None;
        self.scratch.windows.forget_equal();
    }

    fn battery_ok(&mut self) -> Result<(), Refuse> {
        let reading = self.device.battery_reading_mv();
        match low_battery::flash_floor(reading) {
            Ok(()) => Ok(()),
            Err(Low::NoReading) => Err(refuse(Reason::BatteryLow, 0)),
            Err(Low::Below(mv)) => Err(refuse(Reason::BatteryLow, mv)),
        }
    }

    /// The chip answers, nobody else drives the bus of the FPGA flash, and the flash chips of
    /// `spaces` hold their areas. A WRITE asks the chip it writes to: a scope with a dead drive
    /// still takes an app. The COMMIT asks both: an install begins with the bootloader, and a scope
    /// whose chips do not take the rest must keep the old one.
    fn chips_ok(&mut self, spaces: &[Space]) -> Result<(), Refuse> {
        if self.device.chip_id() == 0 {
            return Err(refuse(Reason::FlashFault, 0));
        }
        if !self.device.spi1_quiet() {
            return Err(refuse(Reason::BusBusy, 0));
        }
        spaces.iter().try_for_each(|&space| self.chip_ok(space))
    }

    fn chip_ok(&mut self, space: Space) -> Result<(), Refuse> {
        let id = self.device.jedec(space);
        if chip_fits(space, id) { Ok(()) } else { Err(chip_refusal(space, id)) }
    }

    /// The refusal of a read that failed. A drive the loader does not read fails every read, and
    /// its ID says more than the address.
    fn read_refusal(&mut self, space: Space, fault: ReadFault) -> Refuse {
        if space == Space::Spi0 {
            let id = self.device.jedec(space);
            if !chip_reads(space, id) {
                return chip_refusal(space, id);
            }
        }
        fault.into()
    }
}

impl<'a, D: Device> Handler for Engine<'a, D> {
    fn handle(&mut self, request: Request<'_>) -> Reply<'_> {
        let kind = request.kind().code();
        match request {
            Request::Read(range) => self.read(range),
            other => match self.dispatch(other) {
                Ok(reply) => reply,
                Err(Refuse { reason, detail }) => {
                    Reply::Error { reason, request_kind: kind, detail }
                }
            },
        }
    }
}

impl<'a, D: Device> Engine<'a, D> {
    fn dispatch(&mut self, request: Request<'_>) -> Result<Reply<'_>, Refuse> {
        match request {
            Request::Hello { .. } => Ok(self.hello()),
            Request::Status => Ok(self.status()),
            Request::Crc(range) => self.crc(range),
            Request::Proof { crc } => self.proof(crc),
            Request::Image => self.running_image(),
            Request::Check(chunk) => self.piece(chunk, false),
            Request::Write(chunk) => self.piece(chunk, true),
            Request::Boot(chunk) => self.boot_piece(&chunk),
            Request::Commit { length, crc } => self.commit(length, crc),
            Request::Reset => Ok(Reply::Reset),
            Request::Off => Ok(Reply::Off),
            // READ is answered before dispatch; Read here is unreachable.
            Request::Read(_) => Err(refuse(Reason::Internal, 0)),
        }
    }

    /// A HELLO starts a session: the proof, a passed CHECK and an open stream of the one before are
    /// gone. The `unfinished` set and the ownership describe the flash, not the session, and stay.
    fn hello(&mut self) -> Reply<'static> {
        self.proof_ok = false;
        self.checked = None;
        self.stream = None;
        self.boot.end_session();
        let battery_mv = self.device.battery_reading_mv();
        let areas = match self.found_layout() {
            Layout::Ours => areas::table(true),
            Layout::Original => areas::original_table(),
            Layout::Unknown => areas::table(false),
        };
        let own_copy = self.own_copy();
        let jedec_drive = self.device.jedec(Space::Spi0);
        // the FPGA may be loading from its flash: an ID read would cut into that
        let jedec_fpga = self.device.spi1_quiet().then(|| self.device.jedec(Space::Spi1));
        Reply::Hello(Hello {
            protocol: crate::protocol::PROTOCOL_VERSION,
            loader_version: crate::image_header::LOADER_VERSION,
            battery_mv: battery_mv.unwrap_or(0).min(u32::from(u16::MAX)) as u16,
            chip_id: self.device.chip_id(),
            jedec_drive,
            jedec_fpga,
            unfinished: self.unfinished,
            areas,
            unreadable: unreadable(jedec_drive, jedec_fpga),
            own_copy,
        })
    }

    fn status(&mut self) -> Reply<'static> {
        let (area, next_offset) = match (&self.stream, self.boot) {
            (Some(s), _) => (Some(s.area), s.next_offset()),
            (None, BootImage::Receiving { consumed, .. }) => (Some(Area::Boot), consumed),
            _ => (None, 0),
        };
        // the phase is what the session holds, no state of its own
        let phase = match (self.boot, &self.stream, self.checked) {
            (BootImage::Ready { .. } | BootImage::Committed { .. }, ..) => Phase::BootReady,
            (BootImage::Empty, Some(s), _) if s.writing => Phase::Writing,
            (BootImage::Receiving { .. }, ..) | (BootImage::Empty, Some(_), _) => Phase::Checking,
            (BootImage::Empty, None, Some(_)) => Phase::Checked,
            (BootImage::Empty, None, None) => Phase::Idle,
        };
        let battery_mv =
            self.device.battery_reading_mv().unwrap_or(0).min(u32::from(u16::MAX)) as u16;
        Reply::Status(Status {
            phase,
            area,
            next_offset,
            battery_mv,
            unfinished: self.unfinished,
            jump_record: self.jump_record,
        })
    }

    fn read(&mut self, range: Range) -> Reply<'_> {
        let len = range.length as usize;
        if !areas::read_ok(range.area, range.offset, range.length) || len > CHUNK {
            let reason = read_reason(range.area, range.offset, range.length);
            return Reply::Error { reason, request_kind: 3, detail: 0 };
        }
        let geo = areas::geometry(range.area);
        let addr = geo.start + range.offset;
        if let Err(fault) = self.device.read(geo.space, addr, &mut self.scratch.chunk[..len]) {
            let Refuse { reason, detail } = self.read_refusal(geo.space, fault);
            return Reply::Error { reason, request_kind: 3, detail };
        }
        Reply::Read(&self.scratch.chunk[..len])
    }

    fn crc(&mut self, range: Range) -> Result<Reply<'static>, Refuse> {
        // the one CRC accumulator belongs to an open stream
        if self.stream.is_some() {
            return Err(refuse(Reason::WrongPhase, 0));
        }
        if !areas::read_ok(range.area, range.offset, range.length) {
            return Err(refuse(read_reason(range.area, range.offset, range.length), 0));
        }
        let geo = areas::geometry(range.area);
        let crc = self.crc_range(geo.space, geo.start + range.offset, range.length)?;
        Ok(Reply::Crc { crc })
    }

    fn proof(&mut self, crc: u32) -> Result<Reply<'static>, Refuse> {
        // the one CRC unit belongs to an open stream, and an accepted COMMIT writes first
        if self.stream.is_some() || matches!(self.boot, BootImage::Committed { .. }) {
            return Err(refuse(Reason::WrongPhase, 0));
        }
        let internal = areas::geometry(Area::Internal);
        let computed = self.crc_range(internal.space, internal.start, internal.size)?;
        if computed != crc {
            return Err(refuse(Reason::CrcMismatch, computed));
        }
        self.proof_ok = true;
        Ok(Reply::Proven)
    }

    /// CRC-32 over `len` bytes at `addr` of `space`, read in `CHUNK` sub-reads (internal reads are
    /// word-rounded). The one CRC unit must be free.
    fn crc_range(&mut self, space: Space, addr: u32, len: u32) -> Result<u32, Refuse> {
        let mut crc = Crc::start(self.device.boot_parts().0);
        self.feed_range(&mut crc, space, addr, len)?;
        Ok(crc.finish(self.device.boot_parts().0))
    }

    /// Feed `len` bytes at `addr` of `space` to a CRC.
    fn feed_range(
        &mut self,
        crc: &mut Crc,
        space: Space,
        addr: u32,
        len: u32,
    ) -> Result<(), Refuse> {
        let mut at = 0u32;
        while at < len {
            self.device.kick();
            let want = (len - at).min(CHUNK as u32) as usize;
            let read = read_len(space, want);
            if let Err(fault) = self.device.read(space, addr + at, &mut self.scratch.chunk[..read])
            {
                return Err(self.read_refusal(space, fault));
            }
            crc.feed(self.device.boot_parts().0, &self.scratch.chunk[..want]);
            at += want as u32;
        }
        Ok(())
    }
}

/// The areas in flash chips the loader does not read, by the IDs of the chips. Those of an FPGA
/// flash that was not asked are among them.
fn unreadable(drive: [u8; 3], fpga: Option<[u8; 3]>) -> AreaSet {
    let mut set = AreaSet::new();
    for &area in Area::ALL {
        let space = areas::geometry(area).space;
        let id = if space == Space::Spi0 { Some(drive) } else { fpga };
        if space != Space::Internal && !id.is_some_and(|id| chip_reads(space, id)) {
            set.insert(area);
        }
    }
    set
}

/// Read length for a sub-read: whole words for the internal flash.
fn read_len(space: Space, want: usize) -> usize {
    match space {
        Space::Internal => want.next_multiple_of(4),
        _ => want,
    }
}

/// The reason a read is refused: a zero or arithmetically impossible length is malformed, anything
/// else in range is out of range. The area's own `read_ok` (in `areas`) has already said no.
fn read_reason(area: Area, offset: u32, len: u32) -> Reason {
    let size = areas::geometry(area).size;
    if len == 0 || len > size || offset.checked_add(len).is_none() {
        Reason::BadPayload
    } else {
        Reason::OutOfRange
    }
}

/// The refusal of a write the area table forbids: a way the rule never allows (or a layout that is
/// not ours) is `ReadOnly`; anything else left is a range error.
fn write_refusal(rule: Rule, grant: Grant) -> Reason {
    let allowed = match rule {
        Rule::ReadOnly => false,
        Rule::Whole | Rule::Range => grant.ours,
        Rule::RangeUnfrozen => grant.ours && grant.unfreeze,
    };
    if allowed { Reason::OutOfRange } else { Reason::ReadOnly }
}

mod stream;
