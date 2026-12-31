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

/// The loader looks for itself so many bytes behind the start of the original app. Were the start
/// code of the update file longer or shorter, it would not find itself, and a scope with a
/// bootloader it does not know would keep the loader for ever.
#[test]
fn start_code_is_as_long_as_that_of_the_update_file() {
    let script = include_str!("../../../firmware/toolchain/package/loader_start.py");
    let table = script.split_once("START_CODE = (\n").unwrap().1;
    let words = table.lines().take_while(|line| *line != ")").count();
    assert_eq!(4 * words, copy::START_CODE_BYTES as usize);
}
