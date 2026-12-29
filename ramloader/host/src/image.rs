//! The loader image this program names: a header of the image form in front of a byte pattern. No
//! code of it runs; the host tools compare its length and CRCs with their pin.

use crate::sha256;
use ramloader::crc::{self, SoftUnit};
use ramloader::engine::LoaderImage;
use ramloader::image_header::{FORMAT, LEN, LINK_ADDR, LOADER_VERSION, MAGIC};

/// All bytes of the image. It has no `.data`, so the read-only part is the whole of it.
const IMAGE_BYTES: usize = 4096;
/// Where the code begins, with the Thumb bit; behind the header and the vectors.
const ENTRY_OFFSET: u32 = 0x201;
/// The CRC-32 word ends the header.
const CRC_AT: usize = LEN - 4;

pub fn build() -> LoaderImage {
    let mut bytes = Vec::with_capacity(IMAGE_BYTES);
    // the field order of the header in link.x
    bytes.extend(MAGIC.to_le_bytes());
    bytes.extend(FORMAT.to_le_bytes());
    bytes.extend((LEN as u16).to_le_bytes());
    bytes.extend(LINK_ADDR.to_le_bytes());
    bytes.extend(ENTRY_OFFSET.to_le_bytes());
    bytes.extend((IMAGE_BYTES as u32).to_le_bytes());
    bytes.extend(LOADER_VERSION.to_le_bytes());
    bytes.resize(LEN, 0);
    bytes.extend((LEN..IMAGE_BYTES).map(|at| (at * 7 + at / 256) as u8));
    let header_crc = crc::of_bytes(&mut SoftUnit::new(), &bytes);
    bytes[CRC_AT..LEN].copy_from_slice(&header_crc.to_le_bytes());
    LoaderImage { length: IMAGE_BYTES as u32, read_only: bytes.leak() }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// The image, its addresses and its pin as one JSON object; `pin` has the fields and the form of
/// the pin the host tools read.
pub fn info(image: &LoaderImage) -> String {
    let bytes = image.read_only;
    let header_crc =
        bytes[CRC_AT..LEN].iter().rev().fold(0, |word, &byte| word << 8 | u32::from(byte));
    let read_only_crc = crc::of_bytes(&mut SoftUnit::new(), bytes);
    format!(
        concat!(
            r#"{{"image": "{}", "link_address": {}, "start_address": {}, "pin": "#,
            r#"{{"sha256": "{}", "image_length": {}, "header_crc": "{:08x}", "#,
            r#""read_only_length": {}, "read_only_crc": "{:08x}"}}}}"#
        ),
        hex(bytes),
        LINK_ADDR,
        LINK_ADDR + ENTRY_OFFSET,
        hex(&sha256::digest(bytes)),
        image.length,
        header_crc,
        bytes.len(),
        read_only_crc,
    )
}
