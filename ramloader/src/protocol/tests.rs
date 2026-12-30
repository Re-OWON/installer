//! Codec tests: the CRC, the frame layout, every request and reply through encode and decode.

use super::*;

/// The model of the GD32 CRC unit (unreflected, 32 bits per write); the flash side is not used.
pub(super) use crate::crc::SoftUnit as Unit;

/// CRC-32 written down a second time, bit by bit over bytes (zlib).
pub(super) fn zlib(bytes: &[u8]) -> u32 {
    let mut state = u32::MAX;
    for &byte in bytes {
        state ^= u32::from(byte);
        for _ in 0..8 {
            state = (state >> 1) ^ (0xEDB8_8320 & (state & 1).wrapping_neg());
        }
    }
    !state
}

pub(super) fn frame_of(request: &Request, seq: u16) -> Vec<u8> {
    let mut out = [0; MAX_FRAME];
    let len = request.encode(&mut Unit::new(), seq, &mut out).unwrap();
    out[..len].to_vec()
}

/// A frame built by hand with a CRC from `zlib`; its length field says `announced`, whatever the
/// payload is.
pub(super) fn raw_frame(kind: u8, seq: u16, announced: u16, payload: &[u8]) -> Vec<u8> {
    let mut frame = SYNC.to_vec();
    frame.push(kind);
    frame.extend(seq.to_le_bytes());
    frame.extend(announced.to_le_bytes());
    frame.extend(payload);
    frame.extend(zlib(&frame).to_le_bytes());
    frame
}

pub(super) fn parse_one(bytes: &[u8]) -> (u8, u16, Vec<u8>) {
    let mut parser = Parser::new();
    let mut unit = Unit::new();
    let mut found = None;
    for &byte in bytes {
        parser.push(byte);
        if let Some(frame) = parser.poll(&mut unit) {
            assert!(found.is_none(), "two frames in one frame");
            found = Some((frame.kind, frame.seq, frame.payload.to_vec()));
        }
    }
    found.expect("no frame")
}

fn chunk(data: &[u8]) -> Chunk<'_> {
    Chunk {
        area: Area::Drive,
        flags: 0,
        start: 0x1_0000,
        offset: 0x2000,
        total_length: 0x10_0000,
        total_crc: 0xDEAD_BEEF,
        data,
    }
}

#[test]
fn crc_is_zlib_crc32_on_the_chip_model() {
    assert_eq!(Unit::new().crc32(b"123456789"), 0xCBF4_3926);
    let data: Vec<u8> = (0..70u8).map(|i| i.wrapping_mul(37)).collect();
    for len in 0..data.len() {
        assert_eq!(Unit::new().crc32(&data[..len]), zlib(&data[..len]), "length {len}");
    }
}

#[test]
fn hello_frame_has_the_documented_bytes() {
    let frame = frame_of(&Request::Hello { protocol: PROTOCOL_VERSION }, 0x0102);
    assert_eq!(
        frame,
        [0xD5, 0xA5, 0x52, 0x4C, 0x01, 0x02, 0x01, 0x01, 0x00, 0x01, 0x6F, 0xBD, 0xCC, 0x1F]
    );
}

#[test]
fn read_frame_has_the_documented_bytes() {
    let read = Request::Read(Range { area: Area::Drive, offset: 0x1000, length: 0x400 });
    assert_eq!(
        frame_of(&read, 7),
        [
            0xD5, 0xA5, 0x52, 0x4C, 0x03, 0x07, 0x00, 0x09, 0x00, 0x07, 0x00, 0x10, 0x00, 0x00,
            0x00, 0x04, 0x00, 0x00, 0x8E, 0x0A, 0x3B, 0x67
        ]
    );
}

#[test]
fn every_request_round_trips() {
    let data = [0x5A; DATA_MAX];
    let all = [
        Request::Hello { protocol: 1 },
        Request::Crc(Range { area: Area::Internal, offset: 0, length: 0x8_0000 }),
        Request::Read(Range { area: Area::Cal, offset: 4, length: MAX_PAYLOAD as u32 }),
        Request::Check(chunk(&data[..1])),
        Request::Write(chunk(&data)),
        Request::Boot(Chunk { area: Area::Boot, start: 0, ..chunk(&data[..100]) }),
        Request::Commit { length: 0x5F00, crc: 0x1234_5678 },
        Request::Proof { crc: 0xCAFE_BABE },
        Request::Status,
        Request::Reset,
        Request::Off,
        Request::Image,
    ];
    assert_eq!(all.len(), Kind::ALL.len(), "a kind without a round-trip case");
    for request in all {
        let (kind, seq, payload) = parse_one(&frame_of(&request, 0xFFFE));
        assert_eq!((kind, seq), (request.kind().code(), 0xFFFE));
        assert_eq!(Request::decode(kind, &payload), Ok(request));
    }
}

#[test]
fn the_unfreeze_flag_and_a_nonzero_start_round_trip() {
    let data = [0x11; 7];
    // the chunk helper carries start 0x1_0000
    let unfrozen = Chunk { area: Area::FpgaB, flags: UNFREEZE, ..chunk(&data) };
    assert_eq!((unfrozen.start, unfrozen.flags), (0x1_0000, UNFREEZE));
    for request in [Request::Check(unfrozen), Request::Write(unfrozen)] {
        let (kind, _, payload) = parse_one(&frame_of(&request, 1));
        assert_eq!(Request::decode(kind, &payload), Ok(request));
    }
}

fn full_table() -> AreaTable {
    let mut table = AreaTable::new();
    for (i, area) in Area::ALL.iter().enumerate() {
        let access = Access::ALL[i % Access::ALL.len()];
        let n = i as u32;
        table
            .push(AreaInfo {
                area: *area,
                access,
                start: 0x0800_0000 + n,
                length: 1000 + n,
                unit_bytes: 4096,
            })
            .unwrap();
    }
    table
}

#[test]
fn every_reply_round_trips() {
    let data = [0xA5; MAX_PAYLOAD];
    let hello = Hello {
        protocol: 1,
        loader_version: 0x0102,
        battery_mv: 3900,
        chip_id: 0x1234_5678,
        jedec_drive: [0xEF, 0x40, 0x16],
        jedec_fpga: Some([0xC8, 0x40, 0x17]),
        unfinished: {
            let mut set = AreaSet::new();
            set.insert(Area::App);
            set.insert(Area::FpgaB);
            set
        },
        areas: full_table(),
        own_copy: Some(OwnCopy::Begun),
        unreadable: {
            let mut set = AreaSet::new();
            set.insert(Area::Drive);
            set
        },
    };
    let progress = Progress { next_offset: 0x2000, stage: Stage::Done };
    let status = Status {
        phase: Phase::BootReady,
        area: Some(Area::Boot),
        next_offset: 7,
        battery_mv: 3500,
        unfinished: AreaSet::new(),
        jump_record: Some(JumpRecord::Foreign),
    };
    let all = [
        Reply::Hello(hello),
        Reply::Hello(Hello { jedec_fpga: None, ..hello }),
        Reply::Crc { crc: 0x0BAD_CAFE },
        Reply::Read(&data),
        Reply::Read(&data[..1]),
        Reply::Check(progress),
        Reply::Write(Progress { stage: Stage::More, ..progress }),
        Reply::Boot(progress),
        Reply::Committed,
        Reply::Proven,
        Reply::Status(status),
        Reply::Status(Status { area: None, phase: Phase::Idle, ..status }),
        Reply::Reset,
        Reply::Off,
        Reply::Image(RunningImage {
            length: 0x56D8,
            header_crc: 1,
            read_only_length: 0x56C8,
            read_only_crc: 2,
        }),
        Reply::Error { reason: Reason::CrcMismatch, request_kind: Kind::Write.code(), detail: 99 },
    ];
    for reply in all {
        let mut out = [0; MAX_FRAME];
        let len = reply.encode(&mut Unit::new(), 300, &mut out).unwrap();
        let (kind, seq, payload) = parse_one(&out[..len]);
        assert_eq!((kind, seq), (reply.kind_byte(), 300));
        assert_eq!(Reply::decode(kind, &payload), Ok(reply));
    }
    for kind in Kind::ALL {
        let reply_kind = kind.code() | REPLY_FLAG;
        assert!(
            all.iter().any(|reply| reply.kind_byte() == reply_kind),
            "no reply case for {kind:?}"
        );
    }
}

#[test]
fn every_error_reason_round_trips() {
    for reason in Reason::ALL {
        let reply = Reply::Error { reason: *reason, request_kind: 3, detail: 1 };
        let mut out = [0; 64];
        let len = reply.encode(&mut Unit::new(), 0, &mut out).unwrap();
        let (kind, _, payload) = parse_one(&out[..len]);
        assert_eq!(Reply::decode(kind, &payload), Ok(reply));
    }
}

#[test]
fn requests_with_wrong_fields_are_refused_before_use() {
    let area = Area::Drive.code();
    let le = |v: u32| v.to_le_bytes();
    let read = |length: u32| [&[Kind::Read.code()][..], &[area], &le(0), &le(length)].concat();
    // (kind, payload, fault)
    let cases: Vec<(u8, Vec<u8>, Fault)> = vec![
        (0, vec![], Fault::UnknownKind),
        (13, vec![], Fault::UnknownKind),
        (Kind::Image.code(), vec![0], Fault::Length),
        (Kind::Proof.code(), vec![], Fault::Length),
        (Kind::Proof.code(), le(1)[..3].to_vec(), Fault::Length),
        (Kind::Hello.code(), vec![], Fault::Length),
        (Kind::Hello.code(), vec![1, 1], Fault::Length),
        (Kind::Status.code(), vec![0], Fault::Length),
        (Kind::Read.code(), read(1025)[1..].to_vec(), Fault::Length),
        (Kind::Read.code(), read(0)[1..].to_vec(), Fault::Length),
        (Kind::Read.code(), read(u32::MAX)[1..].to_vec(), Fault::Length),
        (Kind::Crc.code(), [&[0][..], &le(0), &le(8)].concat(), Fault::UnknownArea),
        (Kind::Crc.code(), [&[11][..], &le(0), &le(8)].concat(), Fault::UnknownArea),
        (Kind::Crc.code(), [&[area][..], &le(u32::MAX), &le(2)].concat(), Fault::Length),
        (Kind::Crc.code(), [&[area][..], &le(0)].concat(), Fault::Length),
        (Kind::Commit.code(), le(1).to_vec(), Fault::Length),
        // chunk layout: area, flags, start, offset, total_length, total_crc, data
        // a chunk without data, past its total length, wrapping, start+total_length overflow
        (
            Kind::Write.code(),
            [&[area, 0][..], &le(0), &le(0), &le(10), &le(0)].concat(),
            Fault::Length,
        ),
        (
            Kind::Write.code(),
            [&[area, 0][..], &le(0), &le(8), &le(10), &le(0), &[1, 2, 3][..]].concat(),
            Fault::Length,
        ),
        (
            Kind::Write.code(),
            [&[area, 0][..], &le(0), &le(u32::MAX), &le(u32::MAX), &le(0), &[1, 2][..]].concat(),
            Fault::Length,
        ),
        (
            Kind::Write.code(),
            [&[area, 0][..], &le(u32::MAX), &le(0), &le(2), &le(0), &[1, 2][..]].concat(),
            Fault::Length,
        ),
        // an unknown flag bit is a bad value
        (
            Kind::Write.code(),
            [&[area, 4][..], &le(0), &le(0), &le(10), &le(0), &[1][..]].concat(),
            Fault::Value,
        ),
        // a data piece in the wrong area for BOOT
        (
            Kind::Boot.code(),
            [&[area, 0][..], &le(0), &le(0), &le(10), &le(0), &[1][..]].concat(),
            Fault::Value,
        ),
    ];
    for (kind, payload, fault) in cases {
        assert_eq!(
            Request::decode(kind, &payload),
            Err(fault),
            "kind {kind} payload {payload:02x?}"
        );
    }
    let too_much =
        [&[area, 0][..], &le(0), &le(0), &le(100_000), &le(0), &[0; DATA_MAX + 1][..]].concat();
    assert_eq!(Request::decode(Kind::Write.code(), &too_much), Err(Fault::Length));
}

#[test]
fn the_encoder_refuses_what_does_not_fit() {
    let mut unit = Unit::new();
    let mut out = [0; MAX_FRAME];
    let too_long = encode(&mut unit, 1, 0, &mut out, |put| put.bytes(&[0; MAX_PAYLOAD + 1]));
    assert_eq!(too_long, Err(Full));
    let longest = encode(&mut unit, 1, 0, &mut out, |put| put.bytes(&[0; MAX_PAYLOAD]));
    assert_eq!(longest, Ok(MAX_FRAME));
    let mut small = [0; MAX_FRAME - 1];
    assert_eq!(encode(&mut unit, 1, 0, &mut small, |put| put.bytes(&[0; MAX_PAYLOAD])), Err(Full));
    assert_eq!(Request::Status.encode(&mut unit, 0, &mut [0; 12]), Err(Full));
    let mut table = full_table();
    let extra =
        AreaInfo { area: Area::Boot, access: Access::Whole, start: 0, length: 1, unit_bytes: 1 };
    assert_eq!(table.push(extra), Err(Full));
}

#[test]
fn areas_codes_and_sets_are_consistent() {
    assert_eq!(MAX_AREAS, Area::ALL.len());
    for area in Area::ALL {
        assert_eq!(Area::from_code(area.code()), Some(*area));
        let mut set = AreaSet::new();
        set.insert(*area);
        assert!(set.contains(*area));
        assert_eq!(Area::ALL.iter().filter(|other| set.contains(**other)).count(), 1);
    }
    assert_eq!(Area::from_code(0), None);
    assert_eq!(Area::from_code(Area::ALL.len() as u8 + 1), None);
}
