//! `ramloader::image_header` against `settings::loader_image`, the header the starters (the app's
//! console command and the bootloader) read.

use ramloader::image_header as copy;
use settings::loader_image as owner;

#[test]
fn image_header_constants_are_those_of_the_starters() {
    assert_eq!(copy::LEN, owner::LEN);
    assert_eq!(copy::MAGIC, owner::MAGIC);
    assert_eq!(copy::FORMAT, owner::FORMAT);
    assert_eq!(copy::LINK_ADDR, owner::LINK_ADDR);
    assert_eq!(copy::MAX_LEN, owner::MAX_LEN);
    assert_eq!(copy::WORK, owner::WORK);
}

/// The start code in front of the image, as `loader_start.py` writes it into the update file. A
/// loader that expects another one leaves a scope with nothing but the loader read only for ever.
#[test]
fn start_code_is_that_of_the_update_file() {
    let script = include_str!("../../../../toolchain/package/loader_start.py");
    let table = script.split_once("START_CODE = (").unwrap().1;
    let mut words = vec![copy::LINK_ADDR, ramloader::app_start::ORIGINAL_APP_BASE + 9];
    let entries = table.lines().take_while(|line| *line != ")").map(str::trim);
    words.extend(entries.filter_map(|entry| {
        let digits = entry.strip_prefix("0x")?.split_once(',')?.0;
        Some(u32::from_str_radix(digits, 16).unwrap())
    }));
    let bytes: Vec<u8> = words.iter().flat_map(|word| word.to_le_bytes()).collect();
    assert_eq!(bytes.len(), copy::START_CODE_BYTES as usize);
    let crc = ramloader::crc::of_bytes(&mut ramloader::crc::SoftUnit::new(), &bytes);
    assert_eq!(crc, ramloader::engine::START_CODE_CRC);
}
