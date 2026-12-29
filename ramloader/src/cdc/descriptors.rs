//! The descriptors of the loader's USB device, as the host reads them: one table.

use super::{COMM_IN, CONTROL_PACKET_BYTES, DATA_IN, DATA_OUT, DATA_PACKET_BYTES};
use super::{COMM_INTERVAL_MS, COMM_PACKET_BYTES, CONFIGURATION};

const DEVICE: u8 = 1;
const CONFIG: u8 = 2;
const STRING: u8 = 3;
const INTERFACE: u8 = 4;
const ENDPOINT: u8 = 5;
const OBJECT_STORE: u8 = 15;
const DEVICE_CAPABILITY: u8 = 16;
/// Class-specific interface descriptor of the CDC class.
const CS_INTERFACE: u8 = 0x24;
const BULK: u8 = 2;
const INTERRUPT: u8 = 3;
/// US English, the one language of the strings.
const LANGUAGE: u16 = 0x0409;
/// All descriptors of the configuration together (wTotalLength).
const CONFIG_BYTES: usize = 67;

/// Descriptor type, index and bytes.
const TABLE: [(u8, u8, &[u8]); 7] = [
    (DEVICE, 0, &DEVICE_DESCRIPTOR),
    (CONFIG, 0, &CONFIG_DESCRIPTORS),
    (OBJECT_STORE, 0, &OBJECT_STORE_DESCRIPTORS),
    (STRING, 0, &[4, STRING, LANGUAGE.to_le_bytes()[0], LANGUAGE.to_le_bytes()[1]]),
    (STRING, 1, &string::<16>("Re:OWON")),
    (STRING, 2, &string::<30>("HDS307S loader")),
    (STRING, 3, &string::<14>("LOADER")),
];

#[rustfmt::skip]
const DEVICE_DESCRIPTOR: [u8; 18] = [
    18, DEVICE,
    0x10, 0x02, // USB 2.1
    0x02, 0, 0, // class CDC
    CONTROL_PACKET_BYTES as u8,
    0x45, 0x53, // vendor 5345
    0x36, 0x12, // product 1236
    0x10, 0x00, // release 0.10
    1, 2, 3,    // strings: manufacturer, product, serial number
    1,          // one configuration
];

#[rustfmt::skip]
const CONFIG_DESCRIPTORS: [u8; CONFIG_BYTES] = [
    9, CONFIG, CONFIG_BYTES as u8, 0, 2, CONFIGURATION, 0,
    0x80, 50, // bus powered, 100 mA
    // interface 0: CDC control, abstract control model
    9, INTERFACE, 0, 0, 1, 0x02, 0x02, 0, 0,
    5, CS_INTERFACE, 0x00, 0x10, 0x01, // header: CDC 1.10
    4, CS_INTERFACE, 0x02, 0,          // abstract control model
    5, CS_INTERFACE, 0x06, 0, 1,       // union: interface 0 controls interface 1
    5, CS_INTERFACE, 0x01, 0, 1,       // call management: data interface 1
    7, ENDPOINT, COMM_IN.address(), INTERRUPT, COMM_PACKET_BYTES as u8, 0, COMM_INTERVAL_MS,
    // interface 1: CDC data
    9, INTERFACE, 1, 0, 2, 0x0a, 0, 0, 0,
    7, ENDPOINT, DATA_IN.address(), BULK, DATA_PACKET_BYTES as u8, 0, 0,
    7, ENDPOINT, DATA_OUT.address(), BULK, DATA_PACKET_BYTES as u8, 0, 0,
];

/// A host asks a USB 2.1 device for it.
#[rustfmt::skip]
const OBJECT_STORE_DESCRIPTORS: [u8; 12] = [
    5, OBJECT_STORE, 12, 0, 1,
    7, DEVICE_CAPABILITY, 2, 0, 0, 0, 0, // USB 2.0 extension: no link power management
];

/// The string descriptor (UTF-16) of an ASCII text; `N` = 2 bytes and 2 per character.
const fn string<const N: usize>(text: &str) -> [u8; N] {
    let text = text.as_bytes();
    assert!(text.is_ascii() && N == 2 + 2 * text.len() && N <= u8::MAX as usize);
    let mut descriptor = [0; N];
    descriptor[0] = N as u8;
    descriptor[1] = STRING;
    let mut i = 0;
    while i < text.len() {
        descriptor[2 + 2 * i] = text[i];
        i += 1;
    }
    descriptor
}

/// The descriptor a GET_DESCRIPTOR request names by wValue and, for a text, the language in wIndex.
pub(super) fn find(value: u16, language: u16) -> Option<&'static [u8]> {
    let [index, kind] = value.to_le_bytes();
    if kind == STRING && index != 0 && language != LANGUAGE {
        return None;
    }
    TABLE.iter().find(|entry| (entry.0, entry.1) == (kind, index)).map(|entry| entry.2)
}
