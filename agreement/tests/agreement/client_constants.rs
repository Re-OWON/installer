//! The constants of the JavaScript client (`installer/common/rl_wire.js`, `rl_session.js`,
//! `rl_rescue.js`) against
//! `ramloader::protocol`, `image_header`, `app_start` and `layout`. Its waits, resends, baud rate
//! and file names are its own: the loader has no such value.

use std::fmt::Debug;

use ramloader::app_start::ORIGINAL_APP_BASE;
use ramloader::crc::SoftUnit;
use ramloader::engine::{DRIVE_CHIP_DETAIL, FPGA_CHIP_DETAIL};
use ramloader::image_header;
use ramloader::layout::PAGE;
use ramloader::protocol::{
    Access, Area, AreaInfo, AreaSet, AreaTable, CHUNK_HEADER_LEN, DATA_MAX, ERROR_KIND, HEADER_LEN,
    Hello, IDLE_MS, Kind, MAX_FRAME, MAX_PAYLOAD, ORIGINAL, OWN_COPY_APP, OwnCopy, PROTOCOL_VERSION,
    REPLY_FLAG, Reason, Reply, RunningImage, SYNC, UNFREEZE,
};

use crate::client::{assert_entries, entries};

const WIRE: &str = "rl_wire.js";
const SESSION: &str = "rl_session.js";
const RESCUE: &str = "rl_rescue.js";
const CRC_LEN: usize = MAX_FRAME - MAX_PAYLOAD - HEADER_LEN;

/// `FpgaA` as `fpga_a`: the client's spelling of a name of the loader.
fn snake(name: impl Debug) -> String {
    let mut out = String::new();
    for letter in format!("{name:?}").chars() {
        if letter.is_ascii_uppercase() && !out.is_empty() {
            out.push('_');
        }
        out.push(letter.to_ascii_lowercase());
    }
    out
}

fn upper(name: impl Debug) -> String {
    snake(name).to_uppercase()
}

fn keys(file: &str, name: &str) -> Vec<String> {
    entries(file, name).into_iter().map(|(key, _)| key).collect()
}

fn sorted(names: impl Iterator<Item = String>) -> Vec<String> {
    let mut names: Vec<_> = names.collect();
    names.sort();
    names
}

/// The payload of a reply, cut out of its frame.
fn payload(reply: &Reply) -> Vec<u8> {
    let mut frame = [0; MAX_FRAME];
    let length = reply.encode(&mut SoftUnit::new(), 0, &mut frame).unwrap();
    frame[HEADER_LEN..length - CRC_LEN].to_vec()
}

#[test]
fn client_request_kinds_are_those_of_the_loader() {
    assert_entries(WIRE, "KINDS", Kind::ALL.iter().map(|&kind| (upper(kind), kind.code())));
    let kinds = sorted(Kind::ALL.iter().map(upper));
    assert_eq!(keys(WIRE, "DOING"), kinds, "the client's words for each request");
    for (_, kind) in entries(WIRE, "WRITE_KINDS") {
        assert!(kinds.contains(&kind), "{kind} of WRITE_KINDS is no request");
    }
}

#[test]
fn client_areas_are_those_of_the_loader() {
    assert_entries(WIRE, "AREAS", Area::ALL.iter().map(|&area| (snake(area), area.code())));
    assert_eq!(keys(SESSION, "AREA_LABEL"), sorted(Area::ALL.iter().map(snake)));
}

#[test]
fn client_access_codes_are_those_of_the_loader() {
    let name = |access| match access {
        Access::UnitsWithFlag => "UNITS_FLAG".to_owned(),
        other => upper(other),
    };
    assert_entries(WIRE, "ACCESS", Access::ALL.iter().map(|&code| (name(code), code.code())));
}

#[test]
fn client_refusal_reasons_are_those_of_the_loader() {
    let name = |reason: &Reason| format!("{reason:?}");
    assert_entries(WIRE, "REASONS", Reason::ALL.iter().map(|code| (code.code(), name(code))));
    assert_eq!(keys(WIRE, "SENTENCES"), sorted(Reason::ALL.iter().map(name)));
}

#[test]
fn client_frame_constants_are_those_of_the_loader() {
    assert_entries(WIRE, "SYNC", SYNC.iter().enumerate());
    assert_entries(WIRE, "ORIGINAL_FLAG", [("", ORIGINAL)]);
    // the client's own choices: its clock slack, its resend time and its piece size
    let (own, shared): (Vec<_>, Vec<_>) = entries(WIRE, "WIRE")
        .into_iter()
        .partition(|(key, _)| ["TICK_S", "SILENCE_S", "PIECE_BYTES"].contains(&key.as_str()));
    let mut owner = [
        ("HEADER_LEN", HEADER_LEN.to_string()),
        ("MAX_PAYLOAD", MAX_PAYLOAD.to_string()),
        ("CRC_LEN", CRC_LEN.to_string()),
        ("PROTOCOL", PROTOCOL_VERSION.to_string()),
        ("REPLY_FLAG", REPLY_FLAG.to_string()),
        ("ERROR_KIND", ERROR_KIND.to_string()),
        ("IDLE_S", (f64::from(IDLE_MS) / 1000.0).to_string()),
        ("CHUNK_HEADER", CHUNK_HEADER_LEN.to_string()),
        ("READ_BYTES", MAX_PAYLOAD.to_string()),
        ("UNFREEZE", UNFREEZE.to_string()),
    ]
    .map(|(key, value)| (key.to_owned(), value));
    owner.sort();
    assert_eq!(shared, owner, "WIRE of {WIRE} (left) against the loader (right)");
    let piece = own.iter().find(|(key, _)| key == "PIECE_BYTES").unwrap();
    assert!((1..=DATA_MAX).contains(&piece.1.parse().unwrap()), "{piece:?}, at most {DATA_MAX}");
}

#[test]
fn client_image_limits_are_those_of_the_loader() {
    assert_entries(
        WIRE,
        "LOADER_LIMITS",
        [("HEADER_LEN", image_header::LEN), ("MAX_LEN", image_header::MAX_LEN)],
    );
}

/// The address that the detail of a NotReady names: the page below the original app.
#[test]
fn client_start_code_page_is_that_of_the_loader() {
    assert_entries(WIRE, "START_CODE_PAGE", [("", ORIGINAL_APP_BASE - PAGE)]);
}

/// The marks in the detail of a FlashFault that name a flash chip.
#[test]
fn client_chip_details_are_those_of_the_loader() {
    let marks = [("FPGA", FPGA_CHIP_DETAIL), ("DRIVE", DRIVE_CHIP_DETAIL)];
    assert_entries(WIRE, "CHIP_DETAIL", marks);
}

/// The words of an IMAGE reply: each field alone is set, so its place in the payload shows.
#[test]
fn client_reads_the_image_reply_in_the_order_of_the_loader() {
    let none = RunningImage { length: 0, header_crc: 0, read_only_length: 0, read_only_crc: 0 };
    let words = payload(&Reply::Image(none)).len() / 4;
    let place = |image| payload(&Reply::Image(image)).iter().position(|&byte| byte == 1).unwrap();
    let fields = [
        ("image_length", RunningImage { length: 1, ..none }),
        ("header_crc", RunningImage { header_crc: 1, ..none }),
        ("read_only_length", RunningImage { read_only_length: 1, ..none }),
        ("read_only_crc", RunningImage { read_only_crc: 1, ..none }),
    ];
    assert_eq!(words, fields.len());
    assert_entries(WIRE, "IMAGE_FIELDS", fields.map(|(name, image)| (place(image) / 4, name)));
}

#[test]
fn client_hello_layout_is_that_of_the_loader() {
    let none = Hello {
        protocol: PROTOCOL_VERSION,
        loader_version: 0,
        battery_mv: 0,
        chip_id: 0,
        jedec_drive: [0; 3],
        jedec_fpga: None,
        unfinished: AreaSet::new(),
        areas: AreaTable::new(),
        unreadable: AreaSet::new(),
        own_copy: None,
    };
    // a field alone is set, so its place shows; with no rows the first one of the trailer ends the head
    let base = payload(&Reply::Hello(none));
    let place = |hello| {
        let bytes = payload(&Reply::Hello(hello));
        bytes.iter().zip(&base).position(|(byte, old)| byte != old).unwrap()
    };
    let mut internal = AreaSet::new();
    internal.insert(Area::Internal);
    let head = place(Hello { unreadable: internal, ..none });
    let id_read = place(Hello { jedec_fpga: Some([0xFF; 3]), ..none });
    assert_entries(SESSION, "HELLO_HEAD", [("", head)]);
    assert_entries(SESSION, "ROW_BYTES", [("", AreaInfo::WIRE_LEN)]);
    // The bytes behind the ID mark: the state, then the three words of the one stream. The words of
    // the reply itself say which of them is the start, the length and the CRC-32.
    let state = |own_copy| payload(&Reply::Hello(Hello { own_copy: Some(own_copy), ..none }));
    let open = state(OwnCopy::Whole);
    let own_copy = id_read + 1;
    let [start, length, crc] = OWN_COPY_APP;
    let place = |value: u32| {
        let mut words = (own_copy + 1..open.len()).step_by(4);
        words.find(|&at| open[at..at + 4] == value.to_le_bytes()).unwrap() - head
    };
    let trailer = [
        ("UNREADABLE", 0),
        ("FPGA_ID_READ", id_read - head),
        ("LENGTH", own_copy - head),
        ("OWN_COPY", own_copy - head),
        ("OWN_COPY_START", place(start)),
        ("OWN_COPY_LENGTH", place(length)),
        ("OWN_COPY_CRC", place(crc)),
        ("OWN_COPY_END", open.len() - head),
    ];
    let states = [("OPEN", open[own_copy]), ("REPEAT", state(OwnCopy::Begun)[own_copy])];
    assert_entries(WIRE, "OWN_COPY", states);
    let app = [("start", start), ("length", length), ("crc32", crc)];
    assert_entries(RESCUE, "ORIGINAL_APP", app);
    assert_entries(WIRE, "HELLO_TRAILER", trailer);
}
