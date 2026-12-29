//! `Link`: the parser plus the sequence rules and the cached last reply. One request is answered at
//! a time; a bad frame changes nothing.
//!
//! Rules (README, "Sequence numbers"): HELLO is accepted with any sequence number and sets the next
//! expected one to `seq + 1`. Any other request must carry the expected number, is answered once
//! and advances it. A request with the number of the last answered one gets that reply again, byte
//! for byte, and the handler is not called. Any other number gets an error reply that is not
//! remembered.

use super::crc::Crc32;
use super::frame::{Frame, HEADER_LEN, MAX_FRAME, Parser};
use super::reply::{Reason, Reply};
use super::request::{Kind, Request};

/// The loader's side of the commands: executes one request and says what to answer. The reply may
/// borrow from the handler (READ data).
pub trait Handler {
    fn handle(&mut self, request: Request<'_>) -> Reply<'_>;
}

/// An error reply: header, reason, request kind, detail, CRC.
const REFUSAL_LEN: usize = HEADER_LEN + 6 + 4;

/// Which buffer holds the reply to send, and how long it is.
enum Sent {
    Last(usize),
    Refusal(usize),
}

struct Session {
    /// The sequence number the next request must carry; none before the first HELLO.
    next_seq: Option<u16>,
    /// The reply to the last request, kept for a repeat. Its length.
    last_len: Option<usize>,
    last: [u8; MAX_FRAME],
    refusal: [u8; REFUSAL_LEN],
}

impl Session {
    fn answer(
        &mut self,
        frame: Frame<'_>,
        crc: &mut impl Crc32,
        handler: &mut impl Handler,
    ) -> Sent {
        let is_hello = frame.kind == Kind::Hello.code();
        if !is_hello && self.next_seq != Some(frame.seq) {
            return match (self.next_seq, self.last_len) {
                (Some(next), Some(len)) if frame.seq == next.wrapping_sub(1) => Sent::Last(len),
                (Some(next), _) => self.refuse(Reason::BadSequence, frame, u32::from(next), crc),
                (None, _) => self.refuse(Reason::NeedHello, frame, 0, crc),
            };
        }
        self.next_seq = Some(frame.seq.wrapping_add(1));
        let reply = match Request::decode(frame.kind, frame.payload) {
            Ok(request) => handler.handle(request),
            Err(fault) => {
                Reply::Error { reason: fault.into(), request_kind: frame.kind, detail: 0 }
            }
        };
        let len = reply.encode(crc, frame.seq, &mut self.last).unwrap_or_else(|_| {
            let internal =
                Reply::Error { reason: Reason::Internal, request_kind: frame.kind, detail: 0 };
            internal.encode(crc, frame.seq, &mut self.last).unwrap_or(0)
        });
        self.last_len = Some(len);
        Sent::Last(len)
    }

    fn refuse(
        &mut self,
        reason: Reason,
        frame: Frame<'_>,
        detail: u32,
        crc: &mut impl Crc32,
    ) -> Sent {
        let reply = Reply::Error { reason, request_kind: frame.kind, detail };
        Sent::Refusal(reply.encode(crc, frame.seq, &mut self.refusal).unwrap_or(0))
    }
}

pub struct Link {
    parser: Parser,
    session: Session,
}

impl Default for Link {
    fn default() -> Link {
        Link::new()
    }
}

impl Link {
    pub const fn new() -> Link {
        Link {
            parser: Parser::new(),
            session: Session {
                next_seq: None,
                last_len: None,
                last: [0; MAX_FRAME],
                refusal: [0; REFUSAL_LEN],
            },
        }
    }

    /// The sequence number the next request must carry (none before the first HELLO).
    pub fn next_seq(&self) -> Option<u16> {
        self.session.next_seq
    }

    /// The port was closed or reopened: forget a partial frame. The sequence state stays; the host
    /// starts again with HELLO.
    pub fn reset(&mut self) {
        self.parser.reset();
    }

    /// Add one received byte; then call `serve` until it gives `None`.
    pub fn push(&mut self, byte: u8) {
        self.parser.push(byte);
    }

    /// The next reply to send, if a complete request is among the bytes held. The slice is valid
    /// until the next call.
    pub fn serve(&mut self, crc: &mut impl Crc32, handler: &mut impl Handler) -> Option<&[u8]> {
        let frame = self.parser.poll(crc)?;
        let sent = self.session.answer(frame, crc, handler);
        let (buf, len) = match sent {
            Sent::Last(len) => (self.session.last.as_slice(), len),
            Sent::Refusal(len) => (self.session.refusal.as_slice(), len),
        };
        buf.get(..len).filter(|reply| !reply.is_empty())
    }

    /// Feed received bytes; every reply that results goes to `send`, in order.
    pub fn receive(
        &mut self,
        bytes: &[u8],
        crc: &mut impl Crc32,
        handler: &mut impl Handler,
        mut send: impl FnMut(&[u8]),
    ) {
        for &byte in bytes {
            self.push(byte);
            while let Some(reply) = self.serve(crc, handler) {
                send(reply);
            }
        }
    }

    /// No byte came for `IDLE_MS`: give an incomplete frame up and answer what the bytes held still
    /// hold. With no byte held it does nothing, so the caller need not ask.
    pub fn idle(
        &mut self,
        crc: &mut impl Crc32,
        handler: &mut impl Handler,
        mut send: impl FnMut(&[u8]),
    ) {
        self.parser.idle();
        while let Some(reply) = self.serve(crc, handler) {
            send(reply);
        }
    }
}
