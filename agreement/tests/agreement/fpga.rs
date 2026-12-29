//! `ramloader::fpga_image` against `fpgamap::image`: the slots and the header check of an image;
//! and the loader's own erase and program rules over the whole chip and its edges.

use fpgamap::image as owner;
use ramloader::fpga_image as copy;
use ramloader::fpga_image::{
    BLOCK, PAGE, SLOT_A_END, SLOT_B, SLOT_B_END, SPI1_SIZE, erase_ok, program_ok,
};

#[test]
fn fpga_flash_constants_are_those_of_the_fpga_crate() {
    assert_eq!(copy::BLOCK, owner::BLOCK);
    assert_eq!(copy::PAGE, owner::PAGE);
    assert_eq!(copy::SPI1_SIZE, owner::SPI1_SIZE);
    assert_eq!(copy::SLOT_A_END, owner::SLOT_A_END);
    assert_eq!(copy::SLOT_B, owner::SLOT_B);
    assert_eq!(copy::SLOT_B_END, owner::SLOT_B_END);
    assert_eq!(copy::HEADER_BYTES, owner::HEADER_BYTES);
    assert_eq!(copy::HELD_AT, owner::HELD_AT as usize);
    assert_eq!(copy::HELD_LEN, owner::HELD_LEN);
}

/// Every 64 KiB block of the chip erases (slot A at 0 included), nothing past the chip
/// end or unaligned.
#[test]
fn erase_any_block_of_spi1_but_the_jump_record() {
    for a in (0..SPI1_SIZE).step_by(BLOCK as usize) {
        assert_eq!(erase_ok(a), a != 0x0D_0000, "erase {a:#x}");
    }
    assert!(erase_ok(0) && erase_ok(0x0C_0000) && erase_ok(SLOT_B) && erase_ok(SPI1_SIZE - BLOCK));
    assert!(!erase_ok(SPI1_SIZE));
    assert_eq!(
        (SLOT_B, SLOT_B_END),
        (0x10_0000, SPI1_SIZE),
        "slot B = the old bounds, ends at the chip end"
    );
    assert!(!erase_ok(0x1000), "not block aligned");
    assert!(!erase_ok(SLOT_B + 0x8000));
    assert!(!erase_ok(u32::MAX - BLOCK + 1));
}

/// Pages program in slot A [0, 0x0C0000) and slot B [0x100000, 0x200000), one page at
/// most, never across a page end; nothing in the gap (jump record 0x0D0000) or past the chip
/// end.
#[test]
fn program_slot_a_and_slot_b_pages_only() {
    for a in (0..SPI1_SIZE).step_by(PAGE as usize) {
        let in_a = a < SLOT_A_END;
        let in_b = (SLOT_B..SLOT_B_END).contains(&a);
        assert_eq!(program_ok(a, PAGE), in_a || in_b, "program {a:#x}");
    }
    assert!(program_ok(0, PAGE) && program_ok(0, 1) && program_ok(SLOT_A_END - PAGE, PAGE));
    assert!(program_ok(0x10, 0xF0) && !program_ok(0x10, 0xF1), "crosses the page end");
    assert!(!program_ok(SLOT_A_END - 1, 2), "straddles the slot A end");
    assert!(!program_ok(SLOT_A_END, 1));
    assert!(!program_ok(0x0D_0000, 1), "jump record never written");
    assert!(!program_ok(SLOT_B - 1, 2) && !program_ok(SLOT_B - 128, 128));
    assert!(
        program_ok(SLOT_B, PAGE)
            && program_ok(SLOT_B_END - PAGE, PAGE)
            && program_ok(SLOT_B + 0x10, 0xF0)
    );
    assert!(!program_ok(SLOT_B + 0x10, 0xF1));
    assert!(!program_ok(SLOT_B_END - 1, 2) && !program_ok(SLOT_B_END, 1));
    assert!(
        !program_ok(0, 0)
            && !program_ok(0, PAGE + 1)
            && !program_ok(SLOT_B, 0)
            && !program_ok(SLOT_B, PAGE + 1)
    );
    assert!(!program_ok(u32::MAX, 1) && !program_ok(u32::MAX - 255, 256));
}

fn own_header() -> [u8; copy::HEADER_BYTES] {
    let mut head = [0x11; copy::HEADER_BYTES];
    head[0x20..0x24].copy_from_slice(&[0xCC, 0x55, 0xAA, 0x33]);
    head[0x38..0x3C].copy_from_slice(&[0xC3, 0, 0, 6]);
    head[0x3F] |= 1;
    head
}

#[test]
fn fpga_header_check_gives_the_answer_of_the_fpga_crate() {
    let good = own_header();
    assert!(copy::is_own_image(&good) && owner::is_own_image(&good));
    assert!(!copy::is_own_image(&[0xFF; copy::HEADER_BYTES]));
    assert!(!copy::is_own_image(&[0; copy::HEADER_BYTES]));
    let mut seen = [0; 2];
    for at in 0..copy::HEADER_BYTES {
        for value in 0..=255u8 {
            let mut head = good;
            head[at] = value;
            let mine = copy::is_own_image(&head);
            assert_eq!(mine, owner::is_own_image(&head), "byte {at:#x} = {value:#x}");
            seen[usize::from(mine)] += 1;
        }
    }
    assert!(seen[0] > 0 && seen[1] > 0);
}
