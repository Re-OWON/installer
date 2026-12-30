//! The header of the loader's own image and the RAM it holds: the constants `build.rs` puts into
//! the link script (it includes this file) and `bootwrite` derives its regions from. Must agree
//! with `settings::loader_image` (the starters' reader of the header): the app's console command
//! and the bootloader check magic, format, length and CRC, put the image at `LINK_ADDR` and
//! branch into it.

/// Bytes of the header.
pub const LEN: usize = 32;
/// The first word of the image: the text `RLDR` with the top bit of its last byte set (bytes
/// `0x52 0x4C 0x44 0xD2`), so the word is no 7-bit text.
pub const MAGIC: u32 = u32::from_le_bytes(*b"RLDR") | 0x8000_0000;
/// The header format.
pub const FORMAT: u16 = 1;
/// Version of the loader, in the header field of that name and in the HELLO reply.
pub const LOADER_VERSION: u16 = 1;
/// Where the image is linked: above the statics of the bootloader, below its stack.
pub const LINK_ADDR: u32 = 0x2000_2000;
/// Most loaded bytes of an image, header included. Both starters hold this much in one piece, and
/// both keep the RAM up to `LINK_ADDR + MAX_LEN` free.
pub const MAX_LEN: usize = 24 * 1024;
/// Bytes of the start code in front of the image where the image is the app of the original layout
/// (`toolchain/package/loader_start.py`).
pub const START_CODE_BYTES: u32 = 128;
/// The loader's working memory, zeroed or filled by the loader itself: above its buffer for a whole
/// bootloader, below the fault record of the app and the bootloader (`mcu/fw/memory.x`, PRESERVED).
pub const WORK: core::ops::Range<u32> = 0x2000_D800..0x2000_FF00;
