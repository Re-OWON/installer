//! Stream tests: bad frames, garbage, split reads and sequence numbers through `Link`. "No state
//! change" = the handler was not called, no reply came out and `next_seq` is the same.

use super::tests::{Unit, frame_of, parse_one, raw_frame};
use super::*;

/// A loader double: counts the requests it executes and answers each with a fixed reply.
struct Recorder {
    handled: Vec<Kind>,
    data: [u8; 64],
}

impl Handler for Recorder {
    fn handle(&mut self, request: Request<'_>) -> Reply<'_> {
        self.handled.push(request.kind());
        match request {
            Request::Hello { .. } => Reply::Crc { crc: 0x1111_1111 },
            Request::Read(range) => Reply::Read(&self.data[..range.length as usize % 64]),
            Request::Status => Reply::Crc { crc: 0x2222_2222 },
            _ => Reply::Committed,
        }
    }
}

struct Rig {
    link: Link,
    unit: Unit,
    handler: Recorder,
    replies: Vec<Vec<u8>>,
}

impl Rig {
    fn new() -> Rig {
        Rig {
            link: Link::new(),
            unit: Unit::new(),
            handler: Recorder { handled: vec![], data: [7; 64] },
            replies: vec![],
        }
    }

    /// A rig that has answered HELLO with sequence 0 (the next request is 1).
    fn after_hello() -> Rig {
        let mut rig = Rig::new();
        rig.feed(&hello(0));
        assert_eq!(rig.replies.len(), 1);
        rig
    }

    fn feed(&mut self, bytes: &[u8]) {
        let replies = &mut self.replies;
        self.link.receive(bytes, &mut self.unit, &mut self.handler, |reply| {
            replies.push(reply.to_vec());
        });
    }

    fn idle(&mut self) {
        let replies = &mut self.replies;
        self.link.idle(&mut self.unit, &mut self.handler, |reply| replies.push(reply.to_vec()));
    }

    fn snapshot(&self) -> (usize, usize, Option<u16>) {
        (self.handler.handled.len(), self.replies.len(), self.link.next_seq())
    }

    fn last_reply(&self) -> Reply<'static> {
        let (kind, _, payload) = parse_one(self.replies.last().unwrap());
        match Reply::decode(kind, &payload).unwrap() {
            Reply::Crc { crc } => Reply::Crc { crc },
            Reply::Error { reason, request_kind, detail } => {
                Reply::Error { reason, request_kind, detail }
            }
            Reply::Committed => Reply::Committed,
            other => panic!("unexpected {other:?}"),
        }
    }
}

fn hello(seq: u16) -> Vec<u8> {
    frame_of(&Request::Hello { protocol: PROTOCOL_VERSION }, seq)
}

fn status(seq: u16) -> Vec<u8> {
    frame_of(&Request::Status, seq)
}

fn write_frame(seq: u16) -> Vec<u8> {
    let chunk = Chunk {
        area: Area::Drive,
        flags: 0,
        start: 0,
        offset: 0x1000,
        total_length: 0x2000,
        total_crc: 0xAABB_CCDD,
        data: &[3; 24],
    };
    frame_of(&Request::Write(chunk), seq)
}

fn read_frame(seq: u16) -> Vec<u8> {
    frame_of(&Request::Read(Range { area: Area::Cal, offset: 0, length: 16 }), seq)
}

fn at_text(len: usize) -> Vec<u8> {
    let line = b"AT\r\nATZ\r\nATE0\r\nAT+CGMI\r\nOK\r\n+++\r\nATH\r\nAT+GCAP\r\n";
    line.iter().copied().cycle().take(len).collect()
}

#[test]
fn a_good_frame_is_answered_with_its_sequence_number() {
    let mut rig = Rig::new();
    rig.feed(&hello(0x0102));
    assert_eq!(rig.last_reply(), Reply::Crc { crc: 0x1111_1111 });
    assert_eq!(parse_one(&rig.replies[0]).1, 0x0102);
    assert_eq!(rig.link.next_seq(), Some(0x0103));
}

#[test]
fn each_single_flipped_bit_of_a_frame_changes_nothing() {
    for good in [hello(1), read_frame(1), write_frame(1), status(1)] {
        for bit in 0..good.len() * 8 {
            let mut rig = Rig::after_hello();
            let before = rig.snapshot();
            let mut bad = good.clone();
            bad[bit / 8] ^= 1 << (bit % 8);
            rig.feed(&bad);
            rig.idle();
            assert_eq!(rig.snapshot(), before, "bit {bit} of a {} byte frame", good.len());
            // the next good frame is answered
            rig.feed(&good);
            assert_eq!(rig.snapshot().1, before.1 + 1, "bit {bit}: good frame after the bad one");
        }
    }
}

#[test]
fn a_frame_cut_at_any_byte_changes_nothing_and_the_next_frame_is_answered() {
    for good in [read_frame(1), write_frame(1)] {
        for cut in 0..good.len() {
            for reconnect in [false, true] {
                let mut rig = Rig::after_hello();
                let before = rig.snapshot();
                rig.feed(&good[..cut]);
                assert_eq!(rig.snapshot(), before, "cut {cut}");
                if reconnect {
                    rig.link.reset();
                } else {
                    rig.idle();
                }
                rig.feed(&good);
                assert_eq!(rig.snapshot().1, before.1 + 1, "cut {cut} reconnect {reconnect}");
                assert_eq!(rig.snapshot().0, before.0 + 1);
            }
        }
    }
}

#[test]
fn the_head_of_a_frame_followed_at_once_by_the_next_one_is_resolved_by_the_idle_limit() {
    // Without the idle call the first bytes are a frame in progress that takes the next one in.
    let good = read_frame(1);
    let mut rig = Rig::after_hello();
    rig.feed(&good[..12]);
    rig.feed(&good);
    rig.idle();
    assert_eq!(rig.snapshot().1, 2);
}

#[test]
fn an_idle_call_with_no_byte_held_changes_nothing() {
    // The run loop calls `idle` after every silence, a partial frame or not.
    let mut rig = Rig::after_hello();
    let before = rig.snapshot();
    rig.idle();
    assert_eq!(rig.snapshot(), before);
    rig.feed(&read_frame(1));
    assert_eq!(rig.snapshot(), (before.0 + 1, before.1 + 1, Some(2)));
}

#[test]
fn a_repeated_sequence_number_gets_the_same_reply_without_a_second_execution() {
    let mut rig = Rig::after_hello();
    rig.feed(&read_frame(1));
    let first = rig.replies[1].clone();
    let before = rig.snapshot();
    rig.feed(&read_frame(1));
    assert_eq!(rig.replies[2], first);
    assert_eq!(rig.snapshot(), (before.0, before.1 + 1, before.2));
    // the same number with another command is still only a repeat of the answer
    rig.feed(&status(1));
    assert_eq!(rig.replies[3], first);
    assert_eq!(rig.snapshot().0, before.0);
    rig.feed(&status(2));
    assert_eq!(rig.last_reply(), Reply::Crc { crc: 0x2222_2222 });
    assert_eq!(rig.snapshot().0, before.0 + 1);
}

#[test]
fn a_skipped_sequence_number_is_refused_and_remembers_nothing() {
    let mut rig = Rig::after_hello();
    rig.feed(&status(1));
    let before = rig.snapshot();
    rig.feed(&status(3));
    assert_eq!(
        rig.last_reply(),
        Reply::Error { reason: Reason::BadSequence, request_kind: Kind::Status.code(), detail: 2 }
    );
    assert_eq!(parse_one(rig.replies.last().unwrap()).1, 3);
    assert_eq!((rig.snapshot().0, rig.snapshot().2), (before.0, before.2));
    // an older number than the last one too
    rig.feed(&status(0xFFF0));
    assert_eq!(rig.snapshot().0, before.0);
    // the refusal did not touch the cached reply, the right number goes on
    rig.feed(&status(1));
    assert_eq!(rig.last_reply(), Reply::Crc { crc: 0x2222_2222 });
    rig.feed(&status(2));
    assert_eq!(rig.snapshot().0, before.0 + 1);
}

#[test]
fn nothing_but_hello_is_taken_before_the_first_hello() {
    let mut rig = Rig::new();
    rig.feed(&status(0));
    rig.feed(&write_frame(1));
    assert_eq!(rig.snapshot(), (0, 2, None));
    assert_eq!(
        rig.last_reply(),
        Reply::Error { reason: Reason::NeedHello, request_kind: Kind::Write.code(), detail: 0 }
    );
}

#[test]
fn hello_sets_the_sequence_from_any_number_and_numbers_wrap() {
    let mut rig = Rig::after_hello();
    rig.feed(&status(1));
    rig.feed(&hello(0xFFFF));
    assert_eq!(rig.link.next_seq(), Some(0));
    rig.feed(&status(0));
    assert_eq!(rig.snapshot().0, 4);
    assert_eq!(rig.link.next_seq(), Some(1));
}

#[test]
fn a_valid_frame_that_is_no_command_is_answered_with_an_error() {
    let mut rig = Rig::after_hello();
    rig.feed(&raw_frame(0x42, 1, 0, &[]));
    assert_eq!(
        rig.last_reply(),
        Reply::Error { reason: Reason::UnknownKind, request_kind: 0x42, detail: 0 }
    );
    // Read with length 0 is refused as a payload fault, and the number moves on
    let mut payload = vec![Area::Cal.code(), 0, 0, 0, 0, 0, 0, 0, 0];
    rig.feed(&raw_frame(Kind::Read.code(), 2, payload.len() as u16, &payload));
    assert_eq!(
        rig.last_reply(),
        Reply::Error { reason: Reason::BadPayload, request_kind: Kind::Read.code(), detail: 0 }
    );
    payload[0] = 99;
    rig.feed(&raw_frame(Kind::Crc.code(), 3, payload.len() as u16, &payload));
    assert_eq!(
        rig.last_reply(),
        Reply::Error { reason: Reason::NoSuchArea, request_kind: Kind::Crc.code(), detail: 0 }
    );
    assert_eq!(rig.snapshot().0, 1);
    assert_eq!(rig.link.next_seq(), Some(4));
}

#[test]
fn a_length_field_above_the_limit_is_dropped_at_once() {
    for announced in [MAX_PAYLOAD as u16 + 1, 0x8000, 0xFFFF] {
        let mut rig = Rig::after_hello();
        let before = rig.snapshot();
        // a frame whose CRC is right but whose length is not allowed, with that many payload bytes
        let big = raw_frame(
            Kind::Status.code(),
            1,
            announced,
            &vec![0; usize::from(announced).min(2000)],
        );
        rig.feed(&big);
        assert_eq!(rig.snapshot(), before, "announced {announced}");
        rig.feed(&status(1));
        assert_eq!(rig.snapshot().1, before.1 + 1, "announced {announced}: next frame");
    }
}

#[test]
fn a_false_header_with_the_longest_length_does_not_swallow_the_next_frame() {
    let mut false_header = SYNC.to_vec();
    false_header.extend([Kind::Status.code(), 9, 9]);
    false_header.extend((MAX_PAYLOAD as u16).to_le_bytes());
    // the idle limit ends the wait
    let mut rig = Rig::after_hello();
    rig.feed(&false_header);
    rig.feed(&status(1));
    assert_eq!(rig.snapshot().1, 1, "still waiting for the false frame to end");
    rig.idle();
    assert_eq!(rig.snapshot().1, 2);
    // or the false frame ends by itself, filled up with more bytes
    let mut rig = Rig::after_hello();
    rig.feed(&false_header);
    rig.feed(&status(1));
    rig.feed(&at_text(MAX_FRAME));
    assert_eq!(rig.snapshot().1, 2);
}

#[test]
fn four_kilobytes_of_at_text_change_nothing() {
    let mut rig = Rig::new();
    rig.feed(&at_text(4096));
    assert_eq!(rig.snapshot(), (0, 0, None));
    rig.feed(&hello(0));
    assert_eq!(rig.snapshot(), (1, 1, Some(1)));
    // and in the middle of a session, before and after a frame
    let before = rig.snapshot();
    rig.feed(&at_text(4096));
    rig.feed(&status(1));
    rig.feed(&at_text(4096));
    assert_eq!(rig.snapshot(), (before.0 + 1, before.1 + 1, Some(2)));
}

#[test]
fn garbage_that_looks_like_a_start_word_changes_nothing() {
    let mut rig = Rig::after_hello();
    let before = rig.snapshot();
    let mut noise = vec![];
    for _ in 0..40 {
        noise.extend(&SYNC[..1]);
        noise.extend(&SYNC[..3]);
        noise.extend(SYNC);
        noise.extend([0, 1, 2, 3, 4]);
    }
    rig.feed(&noise);
    rig.idle();
    assert_eq!(rig.snapshot(), before);
    rig.feed(&status(1));
    assert_eq!(rig.snapshot().1, before.1 + 1);
}

#[test]
fn two_frames_in_one_read_are_both_answered_in_order() {
    let mut rig = Rig::after_hello();
    let both = [status(1), read_frame(2), write_frame(3)].concat();
    rig.feed(&both);
    let seqs: Vec<u16> = rig.replies.iter().map(|reply| parse_one(reply).1).collect();
    assert_eq!(seqs, [0, 1, 2, 3]);
    assert_eq!(rig.handler.handled, [Kind::Hello, Kind::Status, Kind::Read, Kind::Write]);
}

#[test]
fn one_byte_per_read_gives_the_same_replies_as_one_read() {
    let stream =
        [at_text(300), hello(5), at_text(10), status(6), write_frame(7), read_frame(7), status(8)]
            .concat();
    let mut whole = Rig::new();
    whole.feed(&stream);
    let mut bytewise = Rig::new();
    for byte in &stream {
        bytewise.feed(std::slice::from_ref(byte));
    }
    assert_eq!(whole.replies.len(), 5);
    assert_eq!(bytewise.replies, whole.replies);
    assert_eq!(bytewise.handler.handled, whole.handler.handled);
}

#[test]
fn a_read_reply_carries_the_bytes_the_handler_gives() {
    let mut rig = Rig::after_hello();
    rig.feed(&frame_of(&Request::Read(Range { area: Area::Cal, offset: 0, length: 40 }), 1));
    let (kind, _, payload) = parse_one(&rig.replies[1]);
    assert_eq!(Reply::decode(kind, &payload), Ok(Reply::Read(&[7; 40])));
}
