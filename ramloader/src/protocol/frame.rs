//! The frame layout, the encoder and the streaming parser. Layout (little endian), see README:
//! `SYNC (4) | kind (1) | seq (2) | length (2) | payload (length) | CRC-32 (4)`, the CRC over
//! everything before it. The kind and the payload are not looked at here.

use super::crc::Crc32;
use super::wire::{Full, Put};

/// Start word. The first byte has the top bit set, so no 7-bit text (AT commands) holds it.
pub const SYNC: [u8; 4] = [0xD5, 0xA5, 0x52, 0x4C];
/// Bytes before the payload: sync, kind, sequence, length.
pub const HEADER_LEN: usize = 9;
const KIND_AT: usize = 4;
const SEQ_AT: usize = 5;
const LENGTH_AT: usize = 7;
const CRC_LEN: usize = 4;
/// Longest payload a frame may announce.
pub const MAX_PAYLOAD: usize = 1024;
pub const MAX_FRAME: usize = HEADER_LEN + MAX_PAYLOAD + CRC_LEN;
/// A frame whose bytes stop coming for this long is given up (`Parser::idle`): the loader calls it
/// after this many milliseconds without a received byte while a frame is incomplete; the host waits
/// at least twice this before it sends a frame again after a missing reply.
pub const IDLE_MS: u32 = 100;

/// A frame the parser found; `payload` points into the parser's buffer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Frame<'a> {
    pub kind: u8,
    pub seq: u16,
    pub payload: &'a [u8],
}

/// Build one frame into `out`; `fill` writes the payload. Returns the frame length. `Full` when the
/// frame does not fit `out` or the payload is above `MAX_PAYLOAD`.
pub fn encode(
    crc: &mut impl Crc32,
    kind: u8,
    seq: u16,
    out: &mut [u8],
    fill: impl FnOnce(&mut Put) -> Result<(), Full>,
) -> Result<usize, Full> {
    let mut put = Put::new(out);
    put.bytes(&SYNC)?;
    put.u8(kind)?;
    put.u16(seq)?;
    put.u16(0)?;
    fill(&mut put)?;
    let payload_len = put.len().checked_sub(HEADER_LEN).ok_or(Full)?;
    if payload_len > MAX_PAYLOAD {
        return Err(Full);
    }
    put.patch_u16(LENGTH_AT, u16::try_from(payload_len).map_err(|_| Full)?)?;
    let check = crc.crc32(put.written());
    put.u32(check)?;
    Ok(put.len())
}

/// Finds frames in a byte stream. It keeps the bytes of one frame in progress. A byte is either
/// part of a frame that verifies or is dropped; a frame that does not verify costs one byte, then
/// the parser looks again at the bytes it holds (the next frame may begin inside a false one). It
/// has no state a bad frame can change beyond the buffer.
pub struct Parser {
    buf: [u8; MAX_FRAME],
    len: usize,
    /// Bytes of the frame handed out last; removed at the next call.
    delivered: usize,
}

impl Default for Parser {
    fn default() -> Parser {
        Parser::new()
    }
}

impl Parser {
    pub const fn new() -> Parser {
        Parser { buf: [0; MAX_FRAME], len: 0, delivered: 0 }
    }

    /// The host side went away (port closed or reopened): forget the partial frame.
    pub fn reset(&mut self) {
        self.len = 0;
        self.delivered = 0;
    }

    /// Add one received byte; call `poll` after it.
    pub fn push(&mut self, byte: u8) {
        self.drain();
        if self.len == MAX_FRAME {
            self.drop_front(1);
        }
        if let Some(slot) = self.buf.get_mut(self.len) {
            *slot = byte;
            self.len += 1;
        }
    }

    /// No byte came for `IDLE_MS`: the frame in progress is given up (its first byte is dropped and
    /// the rest searched again); call `poll` after it until it gives `None`.
    pub fn idle(&mut self) {
        self.drain();
        self.drop_front(1);
    }

    /// The next complete, verified frame among the bytes held, if any. Call until `None` after each
    /// `push` or `idle`.
    pub fn poll(&mut self, crc: &mut impl Crc32) -> Option<Frame<'_>> {
        self.drain();
        let (kind, seq, total) = self.find(crc)?;
        self.delivered = total;
        let payload = self.buf.get(HEADER_LEN..total.checked_sub(CRC_LEN)?)?;
        Some(Frame { kind, seq, payload })
    }

    fn find(&mut self, crc: &mut impl Crc32) -> Option<(u8, u16, usize)> {
        loop {
            self.skip_to_sync();
            if self.len < HEADER_LEN {
                return None;
            }
            let length = usize::from(self.u16_at(LENGTH_AT)?);
            if length > MAX_PAYLOAD {
                self.drop_front(1);
                continue;
            }
            let total = HEADER_LEN + length + CRC_LEN;
            if self.len < total {
                return None;
            }
            let body = self.buf.get(..total - CRC_LEN)?;
            if crc.crc32(body) != self.u32_at(total - CRC_LEN)? {
                self.drop_front(1);
                continue;
            }
            return Some((*self.buf.get(KIND_AT)?, self.u16_at(SEQ_AT)?, total));
        }
    }

    /// Drop leading bytes until the held bytes begin like `SYNC` (a whole one, or a prefix of it
    /// when fewer bytes are held).
    fn skip_to_sync(&mut self) {
        let mut skip = 0;
        while let Some(rest) = self.buf.get(skip..self.len).filter(|r| !r.is_empty()) {
            let n = rest.len().min(SYNC.len());
            if rest.get(..n) == SYNC.get(..n) {
                break;
            }
            skip += 1;
        }
        self.drop_front(skip);
    }

    fn drain(&mut self) {
        self.drop_front(self.delivered);
        self.delivered = 0;
    }

    fn drop_front(&mut self, count: usize) {
        let count = count.min(self.len);
        if count == 0 {
            return; // called for every received byte: the held bytes stay where they are
        }
        self.buf.copy_within(count..self.len, 0);
        self.len -= count;
    }

    fn u16_at(&self, at: usize) -> Option<u16> {
        Some(u16::from_le_bytes(self.buf.get(at..at + 2)?.try_into().ok()?))
    }

    fn u32_at(&self, at: usize) -> Option<u32> {
        Some(u32::from_le_bytes(self.buf.get(at..at + 4)?.try_into().ok()?))
    }
}
