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
