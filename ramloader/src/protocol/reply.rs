//! The replies of the loader: payload layouts, encode and decode. The kind of a reply is the kind
//! of its request with `REPLY_FLAG` set; an error reply has kind `ERROR_KIND`.

use super::area::{Area, AreaInfo, AreaSet, AreaTable, wire_enum};
use super::crc::Crc32;
use super::frame::{MAX_PAYLOAD, encode};
use super::request::{Fault, Kind, REPLY_FLAG};
use super::wire::{Full, Get, Put};
use crate::app_start::ORIGINAL_APP_BASE;
use crate::formats::{ORIGINAL_APP_BYTES, ORIGINAL_APP_CRC};
use crate::layout::APP_BASE;

/// Kind of the error reply.
pub const ERROR_KIND: u8 = 0xFF;

wire_enum! {
    /// Why a request was refused. `detail` of the error reply says more where noted.
    pub enum Reason {
        /// The kind byte is no command.
        UnknownKind = 1,
        /// The payload is too short, too long or out of order for its command.
        BadPayload = 2,
        NoSuchArea = 3,
        /// The sequence number is neither the expected one nor the last one; detail = expected.
        BadSequence = 4,
        /// A request other than HELLO before the first HELLO.
        NeedHello = 5,
        /// The area, or the way asked for, is not writable.
        ReadOnly = 6,
        OutOfRange = 7,
        /// WRITE without a CHECK of the same (area, offset, length, CRC) in this session.
        NotChecked = 8,
        /// The CRC of the data differs from the stated one; detail = the CRC the loader computed.
        CrcMismatch = 9,
        BatteryLow = 10,
        /// The command does not fit the state of the session (STATUS names it).
        WrongPhase = 11,
        /// Flash or chip fault; detail = the address.
        FlashFault = 12,
        /// A data piece is not the next one of its stream; detail = the offset expected.
        BadOffset = 13,
        /// A condition of the command is not met (BOOT commit: an area unfinished, no valid app).
        NotReady = 14,
        /// The loader could not build its reply.
        Internal = 15,
        /// The loader's own code in RAM differs from its start; detail = its CRC-32 now.
        ImageChanged = 16,
        /// WRITE while another master drives the SPI1 bus; only a power-on with Save held ends that.
        BusBusy = 17,
    }
}

impl From<Fault> for Reason {
    fn from(fault: Fault) -> Reason {
        match fault {
            Fault::UnknownKind => Reason::UnknownKind,
            Fault::UnknownArea => Reason::NoSuchArea,
            Fault::Length | Fault::Value => Reason::BadPayload,
        }
    }
}

wire_enum! {
    /// What the session is doing, as STATUS reports it.
    pub enum Phase {
        Idle = 0,
        /// A CHECK stream is open.
        Checking = 1,
        /// A CHECK passed; a WRITE of the same stream is allowed.
        Checked = 2,
        Writing = 3,
        /// The BOOT image is whole in RAM and its CRC confirmed; COMMIT may follow.
        BootReady = 4,
    }
}

wire_enum! {
    /// Where a data stream stands after a piece.
    pub enum Stage {
        More = 0,
        /// The last piece is in and the stream's check is passed (CHECK: CRC equal; WRITE: written
        /// and read back; BOOT: whole in RAM, CRC confirmed).
        Done = 1,
    }
}

wire_enum! {
    /// What the last finished WRITE of FPGA_B found at the place of the jump record.
    pub enum JumpRecord {
        /// Erased bytes: the loader programmed the record and read it back.
        Written = 1,
        /// The record stood there.
        Present = 2,
        /// Other bytes: nothing was written.
        Foreign = 3,
    }
}

wire_enum! {
    /// The app in the flash is this loader itself: the original app may take its place.
    pub enum OwnCopy {
        /// The copy starts the loader at a power-on.
        Whole = 1,
        /// Its pages are being replaced and nothing starts: the host repeats the write.
        Begun = 2,
    }
}

/// The answer to a data piece.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Progress {
    /// The offset the next piece must start at.
    pub next_offset: u32,
    pub stage: Stage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hello {
    pub protocol: u8,
    pub loader_version: u16,
    pub battery_mv: u16,
    /// The chip's device id.
    pub chip_id: u32,
    /// JEDEC id (manufacturer, type, capacity) of the SPI flash of the drive.
    pub jedec_drive: [u8; 3],
    /// The same of the FPGA flash; `None` when another master drove the bus, so nobody asked it.
    pub jedec_fpga: Option<[u8; 3]>,
    /// Areas whose write was started and not finished.
    pub unfinished: AreaSet,
    pub areas: AreaTable,
    /// Areas whose flash chip the loader does not read: a backup leaves them out.
    pub unreadable: AreaSet,
    /// `None`: no image is taken over a copy of the loader.
    pub own_copy: Option<OwnCopy>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Status {
    pub phase: Phase,
    /// The area of the open stream.
    pub area: Option<Area>,
    pub next_offset: u32,
    pub battery_mv: u16,
    pub unfinished: AreaSet,
    /// `None` until a WRITE of FPGA_B finishes.
    pub jump_record: Option<JumpRecord>,
}

/// Which loader image runs, as IMAGE reports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RunningImage {
    /// All loaded bytes.
    pub length: u32,
    /// The CRC-32 word of the image header.
    pub header_crc: u32,
    /// Bytes from the start of the image that nothing writes, and their CRC-32 at the request.
    pub read_only_length: u32,
    pub read_only_crc: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reply<'a> {
    Hello(Hello),
    Crc {
        crc: u32,
    },
    /// The bytes asked for.
    Read(&'a [u8]),
    Check(Progress),
    Write(Progress),
    Boot(Progress),
    Committed,
    /// The backup proof was accepted (the internal-flash CRC matched).
    Proven,
    Status(Status),
    /// Sent before the loader resets.
    Reset,
    /// Sent before the loader switches the unit off.
    Off,
    Image(RunningImage),
    Error {
        reason: Reason,
        request_kind: u8,
        detail: u32,
    },
}

impl<'a> Reply<'a> {
    pub fn kind_byte(&self) -> u8 {
        let request = match self {
            Reply::Hello(_) => Kind::Hello,
            Reply::Crc { .. } => Kind::Crc,
            Reply::Read(_) => Kind::Read,
            Reply::Check(_) => Kind::Check,
            Reply::Write(_) => Kind::Write,
            Reply::Boot(_) => Kind::Boot,
            Reply::Committed => Kind::Commit,
            Reply::Proven => Kind::Proof,
            Reply::Status(_) => Kind::Status,
            Reply::Reset => Kind::Reset,
            Reply::Off => Kind::Off,
            Reply::Image(_) => Kind::Image,
            Reply::Error { .. } => return ERROR_KIND,
        };
        request.code() | REPLY_FLAG
    }

    /// The reply in a frame with sequence number `seq`; returns the frame length.
    pub fn encode(&self, crc: &mut impl Crc32, seq: u16, out: &mut [u8]) -> Result<usize, Full> {
        encode(crc, self.kind_byte(), seq, out, |put| self.put(put))
    }

    fn put(&self, put: &mut Put) -> Result<(), Full> {
        match self {
            Reply::Hello(hello) => put_hello(hello, put),
            Reply::Crc { crc } => put.u32(*crc),
            Reply::Read(data) => put.bytes(data),
            Reply::Check(progress) | Reply::Write(progress) | Reply::Boot(progress) => {
                put.u32(progress.next_offset)?;
                put.u8(progress.stage.code())
            }
            Reply::Status(status) => {
                put.u8(status.phase.code())?;
                put.u8(status.area.map_or(0, Area::code))?;
                put.u32(status.next_offset)?;
                put.u16(status.battery_mv)?;
                status.unfinished.put(put)?;
                put.u8(status.jump_record.map_or(0, JumpRecord::code))
            }
            Reply::Image(image) => {
                put.u32(image.length)?;
                put.u32(image.header_crc)?;
                put.u32(image.read_only_length)?;
                put.u32(image.read_only_crc)
            }
            Reply::Error { reason, request_kind, detail } => {
                put.u8(reason.code())?;
                put.u8(*request_kind)?;
                put.u32(*detail)
            }
            Reply::Committed | Reply::Proven | Reply::Reset | Reply::Off => Ok(()),
        }
    }

    /// The reply in a verified frame (the host side and the tests). `Fault::UnknownKind` when
    /// `kind` is no reply kind.
    pub fn decode(kind: u8, payload: &'a [u8]) -> Result<Reply<'a>, Fault> {
        let mut get = Get::new(payload);
        let reply = if kind == ERROR_KIND {
            Reply::Error {
                reason: Reason::from_code(get.u8().ok_or(Fault::Length)?).ok_or(Fault::Value)?,
                request_kind: get.u8().ok_or(Fault::Length)?,
                detail: get.u32().ok_or(Fault::Length)?,
            }
        } else {
            let request = kind.checked_sub(REPLY_FLAG).and_then(Kind::from_code);
            decode_answer(request.ok_or(Fault::UnknownKind)?, &mut get)?
        };
        if get.is_empty() { Ok(reply) } else { Err(Fault::Length) }
    }
}

fn decode_answer<'a>(kind: Kind, get: &mut Get<'a>) -> Result<Reply<'a>, Fault> {
    Ok(match kind {
        Kind::Hello => Reply::Hello(get_hello(get)?),
        Kind::Crc => Reply::Crc { crc: get.u32().ok_or(Fault::Length)? },
        Kind::Read => {
            let data = get.rest();
            if data.len() > MAX_PAYLOAD {
                return Err(Fault::Length);
            }
            Reply::Read(data)
        }
        Kind::Check => Reply::Check(get_progress(get)?),
        Kind::Write => Reply::Write(get_progress(get)?),
        Kind::Boot => Reply::Boot(get_progress(get)?),
        Kind::Commit => Reply::Committed,
        Kind::Proof => Reply::Proven,
        Kind::Status => Reply::Status(get_status(get)?),
        Kind::Reset => Reply::Reset,
        Kind::Off => Reply::Off,
        Kind::Image => Reply::Image(RunningImage {
            length: get.u32().ok_or(Fault::Length)?,
            header_crc: get.u32().ok_or(Fault::Length)?,
            read_only_length: get.u32().ok_or(Fault::Length)?,
            read_only_crc: get.u32().ok_or(Fault::Length)?,
        }),
    })
}

/// What a HELLO names beside `OwnCopy`: start in the area APP, length and CRC-32 of the one image.
pub const OWN_COPY_APP: [u32; 3] =
    [ORIGINAL_APP_BASE - APP_BASE, ORIGINAL_APP_BYTES, ORIGINAL_APP_CRC];

fn put_hello(hello: &Hello, put: &mut Put) -> Result<(), Full> {
    put.u8(hello.protocol)?;
    put.u16(hello.loader_version)?;
    put.u16(hello.battery_mv)?;
    put.u32(hello.chip_id)?;
    put.bytes(&hello.jedec_drive)?;
    put.bytes(&hello.jedec_fpga.unwrap_or([0xFF; 3]))?;
    hello.unfinished.put(put)?;
    put.u8(u8::try_from(hello.areas.iter().count()).map_err(|_| Full)?)?;
    hello.areas.iter().try_for_each(|info| info.put(put))?;
    hello.unreadable.put(put)?;
    put.u8(u8::from(hello.jedec_fpga.is_some()))?;
    put.u8(hello.own_copy.map_or(0, OwnCopy::code))?;
    let open = hello.own_copy.map_or([0; 3], |_| OWN_COPY_APP);
    open.into_iter().try_for_each(|word| put.u32(word))
}

fn get_hello(get: &mut Get) -> Result<Hello, Fault> {
    let protocol = get.u8().ok_or(Fault::Length)?;
    let loader_version = get.u16().ok_or(Fault::Length)?;
    let battery_mv = get.u16().ok_or(Fault::Length)?;
    let chip_id = get.u32().ok_or(Fault::Length)?;
    let jedec_drive = get.array().ok_or(Fault::Length)?;
    let fpga_id = get.array().ok_or(Fault::Length)?;
    let unfinished = AreaSet::get(get).ok_or(Fault::Value)?;
    let count = get.u8().ok_or(Fault::Length)?;
    let mut areas = AreaTable::new();
    for _ in 0..count {
        let info = AreaInfo::get(get).ok_or(Fault::Value)?;
        areas.push(info).map_err(|_| Fault::Length)?;
    }
    let unreadable = AreaSet::get(get).ok_or(Fault::Value)?;
    let jedec_fpga = match get.u8().ok_or(Fault::Length)? {
        0 => None,
        1 => Some(fpga_id),
        _ => return Err(Fault::Value),
    };
    let own_copy = match get.u8().ok_or(Fault::Length)? {
        0 => None,
        code => Some(OwnCopy::from_code(code).ok_or(Fault::Value)?),
    };
    let open = own_copy.map_or([0; 3], |_| OWN_COPY_APP);
    for word in open {
        if get.u32().ok_or(Fault::Length)? != word {
            return Err(Fault::Value);
        }
    }
    Ok(Hello {
        protocol,
        loader_version,
        battery_mv,
        chip_id,
        jedec_drive,
        jedec_fpga,
        unfinished,
        areas,
        unreadable,
        own_copy,
    })
}

fn get_progress(get: &mut Get) -> Result<Progress, Fault> {
    Ok(Progress {
        next_offset: get.u32().ok_or(Fault::Length)?,
        stage: Stage::from_code(get.u8().ok_or(Fault::Length)?).ok_or(Fault::Value)?,
    })
}

fn get_status(get: &mut Get) -> Result<Status, Fault> {
    let phase = Phase::from_code(get.u8().ok_or(Fault::Length)?).ok_or(Fault::Value)?;
    let area = match get.u8().ok_or(Fault::Length)? {
        0 => None,
        code => Some(Area::from_code(code).ok_or(Fault::Value)?),
    };
    Ok(Status {
        phase,
        area,
        next_offset: get.u32().ok_or(Fault::Length)?,
        battery_mv: get.u16().ok_or(Fault::Length)?,
        unfinished: AreaSet::get(get).ok_or(Fault::Value)?,
        jump_record: match get.u8().ok_or(Fault::Length)? {
            0 => None,
            code => Some(JumpRecord::from_code(code).ok_or(Fault::Value)?),
        },
    })
}
