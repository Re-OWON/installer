//! The FPGA configuration flash (SPI1) as the loader sees it: the slots, which blocks may be
//! erased, where a program may land, and the header that tells an own image from the factory
//! image. Must agree with `fpgamap::image` and the constants of `regs` (generated from the
//! register map); a host test of the agreement compares them.

/// Erase unit: a 64 KiB block (command 0xD8).
pub const BLOCK: u32 = 0x1_0000;
/// Program unit: one page (command 0x02); a program never crosses a page end.
pub const PAGE: u32 = 0x100;
/// Size of the configuration flash = the end of slot B.
pub const SPI1_SIZE: u32 = 0x20_0000;
/// End of slot A (exclusive): the power-on image ends below it.
pub const SLOT_A_END: u32 = 0x0C_0000;
/// Start of slot B, the restore image.
pub const SLOT_B: u32 = 0x10_0000;
pub const SLOT_B_END: u32 = SPI1_SIZE;

/// Place of the dual-boot jump record: with it the FPGA loads slot B when slot A does not
/// configure. Its block is never erased.
pub const JUMP_RECORD_AT: u32 = 0x0D_0000;
/// The record that leads to slot B, in the format of TD's `merge_dualboot_bit`: eight erased bytes,
/// the preamble, the command 0xC9, the command 0x03 with the address, and the CRC-16 (polynomial
/// 0x8005) of the two commands. Source: the recorded images of the configuration flash that hold
/// it; the CRC-32 of its first 16 bytes, 0x9B11_A660, was read back on a scope, and the CRC-16 rule
/// gives that of a file TD wrote (docs/developer/18-fpga-multiboot.md, "Flash layout").
pub const JUMP_RECORD: [u8; 22] = [
    0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xCC, 0x55, 0xAA, 0x33, 0xC9, 0x00, 0x00, 0x06,
    0x03, 0x10, 0x00, 0x00, 0x2E, 0xCD,
];

/// A 64 KiB block erase at `addr`: any block of the chip (slot A included: the bundle writes the
/// one image at 0) but the one of the jump record.
pub const fn erase_ok(addr: u32) -> bool {
    addr.is_multiple_of(BLOCK) && addr < SPI1_SIZE && addr != JUMP_RECORD_AT
}

/// `len` bytes from `addr` lie in [lo, hi) and inside one page.
const fn page_in(addr: u32, len: u32, lo: u32, hi: u32) -> bool {
    len > 0
        && len <= PAGE
        && addr >= lo
        && addr < hi
        && hi - addr >= len
        && addr % PAGE + len <= PAGE
}

/// A program of `len` bytes at `addr` stays inside one page of slot A [0, SLOT_A_END) or slot B
/// [SLOT_B, SLOT_B_END). In the gap only `is_jump_record` is programmed.
pub const fn program_ok(addr: u32, len: u32) -> bool {
    page_in(addr, len, 0, SLOT_A_END) || page_in(addr, len, SLOT_B, SLOT_B_END)
}

/// The one program outside the slots: the whole jump record at its place.
pub fn is_jump_record(addr: u32, data: &[u8]) -> bool {
    addr == JUMP_RECORD_AT && data == JUMP_RECORD
}

/// The bytes a WRITE of a slot programs last, inside the data of the first configuration frame
/// (0x12C..0x314). Until then the slot has its preamble and a first frame with a wrong CRC, which
/// sends the FPGA to slot B; a slot without a preamble does not.
pub const HELD_AT: usize = 0x180;
pub const HELD_LEN: usize = 0x80;
pub const HELD_END: usize = HELD_AT + HELD_LEN;

/// The bytes `is_own_image` judges.
pub const HEADER_BYTES: usize = 0x40;

/// `head` starts a bitstream with a multiboot trigger: the preamble, then bit 0 of the
/// configuration word 0xC3. The images of this project have the trigger, the factory image has
/// none.
pub fn is_own_image(head: &[u8; HEADER_BYTES]) -> bool {
    head[0x20..0x24] == [0xCC, 0x55, 0xAA, 0x33]
        && head[0x38..0x3C] == [0xC3, 0, 0, 6]
        && head[0x3F] & 1 != 0
}
