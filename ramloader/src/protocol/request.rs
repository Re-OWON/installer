//! The requests of the host: kinds, payload layouts, encode and decode.

use super::area::{Area, wire_enum};
use super::crc::Crc32;
use super::frame::{MAX_PAYLOAD, encode};
use super::wire::{Full, Get, Put};

/// Set in the kind of a reply: the kind of the request it answers, or `ERROR_KIND`.
pub const REPLY_FLAG: u8 = 0x80;
/// Bytes of a data request before its data: area, flags, stream start, piece offset, total length,
/// total CRC.
pub const CHUNK_HEADER_LEN: usize = 18;
/// Most data bytes one data request carries.
pub const DATA_MAX: usize = MAX_PAYLOAD - CHUNK_HEADER_LEN;

/// Bit of `Chunk::flags`: the host's explicit flag to write the frozen FPGA slot B. Ignored on
/// every other area.
pub const UNFREEZE: u8 = 1;
/// Bit of `Chunk::flags`: the stream is a part of the unit's own backup of the original firmware,
/// which has no header of ours. No other bit than these two is allowed.
pub const ORIGINAL: u8 = 2;

wire_enum! {
    /// The command of a request (the kind byte of the frame).
    pub enum Kind {
        Hello = 1,
        Crc = 2,
        Read = 3,
        Check = 4,
        Write = 5,
        Boot = 6,
        Commit = 7,
        Status = 8,
        Reset = 9,
        Off = 10,
        /// The host's proof of a backup: the CRC-32 it read over the whole internal flash.
        Proof = 11,
        /// Which loader image runs.
        Image = 12,
    }
}

/// Why a payload is not a request; each maps to a reason of the error reply.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Fault {
    UnknownKind,
    /// A payload shorter or longer than its layout, or a length / offset out of order.
    Length,
    UnknownArea,
    /// A field holds a value the layout does not know.
    Value,
}

/// An area, an offset in it and a number of bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Range {
    pub area: Area,
    pub offset: u32,
    pub length: u32,
}

/// One piece of a data stream (CHECK, WRITE, BOOT). Every piece repeats what the whole stream is
/// (area, stream start, total length, total CRC-32), so the loader can tell a piece of another
/// stream. A stream covers the area bytes `[start, start + total_length)`; it need not begin at 0,
/// so a part of the drive can be written (`flags` carries the FPGA unfreeze flag).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Chunk<'a> {
    pub area: Area,
    /// `UNFREEZE`, `ORIGINAL`, both or 0.
    pub flags: u8,
    /// Where the whole stream begins in the area (a multiple of the erase unit is the engine's
    /// rule; the codec only keeps `start + total_length` from overflowing).
    pub start: u32,
    /// Where `data` belongs, counted from `start`.
    pub offset: u32,
    pub total_length: u32,
    pub total_crc: u32,
    pub data: &'a [u8],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Request<'a> {
    /// The protocol version the host speaks (`PROTOCOL_VERSION`).
    Hello {
        protocol: u8,
    },
    Crc(Range),
    /// `length` is at most `MAX_PAYLOAD`.
    Read(Range),
    Check(Chunk<'a>),
    Write(Chunk<'a>),
    /// The area is `Area::Boot`.
    Boot(Chunk<'a>),
    /// The commit of the BOOT image: its length and CRC-32 once more.
    Commit {
        length: u32,
        crc: u32,
    },
    /// The CRC-32 the host read over the whole internal flash, a proof it holds a backup. The
    /// loader accepts it only when it equals the CRC it computes itself; it must be presented
    /// before the first erase of a session.
    Proof {
        crc: u32,
    },
    Status,
    Reset,
    Off,
    Image,
}

impl<'a> Request<'a> {
    pub fn kind(&self) -> Kind {
        match self {
            Request::Hello { .. } => Kind::Hello,
            Request::Crc(_) => Kind::Crc,
            Request::Read(_) => Kind::Read,
            Request::Check(_) => Kind::Check,
            Request::Write(_) => Kind::Write,
            Request::Boot(_) => Kind::Boot,
            Request::Commit { .. } => Kind::Commit,
            Request::Proof { .. } => Kind::Proof,
            Request::Status => Kind::Status,
            Request::Reset => Kind::Reset,
            Request::Off => Kind::Off,
            Request::Image => Kind::Image,
        }
    }

    /// The request in a frame with sequence number `seq`; returns the frame length.
    pub fn encode(&self, crc: &mut impl Crc32, seq: u16, out: &mut [u8]) -> Result<usize, Full> {
        encode(crc, self.kind().code(), seq, out, |put| self.put(put))
    }

    fn put(&self, put: &mut Put) -> Result<(), Full> {
        match self {
            Request::Hello { protocol } => put.u8(*protocol),
            Request::Crc(range) | Request::Read(range) => {
                put.u8(range.area.code())?;
                put.u32(range.offset)?;
                put.u32(range.length)
            }
            Request::Check(chunk) | Request::Write(chunk) | Request::Boot(chunk) => {
                put.u8(chunk.area.code())?;
                put.u8(chunk.flags)?;
                put.u32(chunk.start)?;
                put.u32(chunk.offset)?;
                put.u32(chunk.total_length)?;
                put.u32(chunk.total_crc)?;
                put.bytes(chunk.data)
            }
            Request::Commit { length, crc } => {
                put.u32(*length)?;
                put.u32(*crc)
            }
            Request::Proof { crc } => put.u32(*crc),
            Request::Status | Request::Reset | Request::Off | Request::Image => Ok(()),
        }
    }

    /// The request in a verified frame of `kind` with `payload`. Nothing is trusted: lengths and
    /// areas are checked before any value is used.
    pub fn decode(kind: u8, payload: &'a [u8]) -> Result<Request<'a>, Fault> {
        let kind = Kind::from_code(kind).ok_or(Fault::UnknownKind)?;
        let mut get = Get::new(payload);
        let request = match kind {
            Kind::Hello => Request::Hello { protocol: get.u8().ok_or(Fault::Length)? },
            Kind::Crc => Request::Crc(range(&mut get)?),
            Kind::Read => {
                let range = range(&mut get)?;
                let in_frame = usize::try_from(range.length).is_ok_and(|n| n <= MAX_PAYLOAD);
                if !in_frame {
                    return Err(Fault::Length);
                }
                Request::Read(range)
            }
            Kind::Check => Request::Check(chunk(&mut get)?),
            Kind::Write => Request::Write(chunk(&mut get)?),
            Kind::Boot => {
                let chunk = chunk(&mut get)?;
                if chunk.area != Area::Boot {
                    return Err(Fault::Value);
                }
                Request::Boot(chunk)
            }
            Kind::Commit => Request::Commit {
                length: get.u32().ok_or(Fault::Length)?,
                crc: get.u32().ok_or(Fault::Length)?,
            },
            Kind::Proof => Request::Proof { crc: get.u32().ok_or(Fault::Length)? },
            Kind::Status => Request::Status,
            Kind::Reset => Request::Reset,
            Kind::Off => Request::Off,
            Kind::Image => Request::Image,
        };
        if get.is_empty() { Ok(request) } else { Err(Fault::Length) }
    }
}

fn area(get: &mut Get) -> Result<Area, Fault> {
    Area::from_code(get.u8().ok_or(Fault::Length)?).ok_or(Fault::UnknownArea)
}

fn range(get: &mut Get) -> Result<Range, Fault> {
    let area = area(get)?;
    let offset = get.u32().ok_or(Fault::Length)?;
    let length = get.u32().ok_or(Fault::Length)?;
    if length == 0 || offset.checked_add(length).is_none() {
        return Err(Fault::Length);
    }
    Ok(Range { area, offset, length })
}

fn chunk<'a>(get: &mut Get<'a>) -> Result<Chunk<'a>, Fault> {
    let area = area(get)?;
    let flags = get.u8().ok_or(Fault::Length)?;
    let start = get.u32().ok_or(Fault::Length)?;
    let offset = get.u32().ok_or(Fault::Length)?;
    let total_length = get.u32().ok_or(Fault::Length)?;
    let total_crc = get.u32().ok_or(Fault::Length)?;
    let data = get.rest();
    let end = u32::try_from(data.len()).ok().and_then(|n| offset.checked_add(n));
    // an unknown flag bit is a bad value; everything else is a bad length / order
    if flags & !(UNFREEZE | ORIGINAL) != 0 {
        return Err(Fault::Value);
    }
    // a piece past its total, or a stream whose end overflows the area address space
    if data.is_empty()
        || data.len() > DATA_MAX
        || end.is_none_or(|end| end > total_length)
        || start.checked_add(total_length).is_none()
    {
        return Err(Fault::Length);
    }
    Ok(Chunk { area, flags, start, offset, total_length, total_crc, data })
}
