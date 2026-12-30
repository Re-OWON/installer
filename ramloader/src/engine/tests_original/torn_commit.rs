//! A power cut inside one of the two erases of page 0 while a COMMIT replaces the original
//! bootloader: what such an erase can leave, and the two ways on from there, the install sent again
//! and the three streams of the way back.

use super::boot::{Backup, behind_the_app, below_the_app, send};
use super::torn::{set_page_0, torn_pages, with_reset};
use super::*;
use crate::engine::sign::SIGN_PAGE;
use crate::engine::tests_commit::{boot, bootloader, commit, holds_bootloader, replace};
use crate::formats::ORIGINAL_CODE_BYTES;
use crate::image_header::LINK_ADDR;
use crate::layout::RAM_END;
use crate::tests_layout::{original_bootloader, with_original_crc};
use std::string::String;
use std::vec::Vec;

const PAGE_LEN: usize = PAGE as usize;
const DONE: Answer = Ok(Stage::Done);

/// A backup whose page 0 is full of code; the pages behind it hold few words, as in `Backup::new`.
pub(super) fn full_page_0() -> Backup {
    let mut backup = Backup::new();
    let end = ORIGINAL_CODE_BYTES as usize;
    let mut code = backup.boot[..end - 4].to_vec();
    code[..PAGE_LEN].copy_from_slice(&original_bootloader()[..PAGE_LEN]);
    backup.boot[..end].copy_from_slice(&with_original_crc(code));
    backup
}

/// A unit with its original firmware, all as the backup has it.
pub(super) fn original(backup: &Backup) -> Loader {
    let mut device = Fake::new();
    device.set_up_erased(FLASH_BASE);
    device.set_up_bytes(Space::Internal, FLASH_BASE, &backup.boot).unwrap();
    device.set_up_bytes(Space::Internal, ORIGINAL_APP_BASE, &backup.app).unwrap();
    device.set_up_bytes(Space::Spi1, 0, &backup.fpga).unwrap();
    let mut eng = Engine::new(device, LOADER_IMAGE, Box::leak(Box::default()));
    restarted(&mut eng)
}

/// What the host sends to install: our app first on our own layout, where a COMMIT wants a valid
/// one, else behind the COMMIT, which makes the area writable.
fn install(eng: &mut Loader, own: &[u8], app: &[u8]) -> Answer {
    let write_app = |eng: &mut Loader| {
        check(eng, Area::App, 0, app, zlib(app))?;
        write(eng, Area::App, 0, app, zlib(app)).map(|_| ())
    };
    let app_first = eng.ours();
    if app_first {
        write_app(eng)?;
    }
    boot(eng, own)?;
    commit(eng, own)?;
    eng.run_commit();
    if !app_first {
        write_app(eng)?;
    }
    DONE
}

/// The operations of a whole COMMIT that erase page 0.
pub(super) fn page_0_erases(before: &mut Loader, own: &[u8]) -> [usize; 2] {
    let mut whole = restarted(before);
    replace(&mut whole, own);
    let ops = &whole.device_mut().ops;
    let page_0 = |at: &usize| ops[*at].kind == OpKind::Erase && ops[*at].addr == FLASH_BASE;
    let found: Vec<usize> = (0..ops.len()).filter(page_0).collect();
    found.try_into().expect("page 0 is erased twice")
}

/// The unit after the power went at an operation of the COMMIT.
pub(super) fn cut_at(before: &mut Loader, own: &[u8], at: usize, torn: Torn) -> Loader {
    let mut eng = restarted(before);
    eng.device_mut().cut = Some((at, torn));
    replace(&mut eng, own);
    restarted(&mut eng)
}

/// The torn pages of `torn` and those whose reset vector starts nothing.
fn states(page: &[u8]) -> Vec<(String, Bytes)> {
    let mut found = torn_pages(page);
    for erased in [false, true] {
        let mut torn = with_reset(page, 0, erased);
        torn[6] |= 1;
        found.push((std::format!("reset vector outside, rest erased {erased}"), torn));
    }
    found.push((String::from("all erased"), std::vec![0xFF; PAGE_LEN]));
    found
}

#[test]
fn a_page_0_a_cut_erase_of_a_commit_left_takes_the_install_again_and_the_way_back() {
    let backup = full_page_0();
    let (own, app) = (bootloader(3 * PAGE - 98, 9), app_image(PAGE));
    let mut before = original(&backup);
    let mut stuck = Vec::new();
    for (nr, at) in page_0_erases(&mut before, &own).into_iter().enumerate() {
        let mut cut = cut_at(&mut before, &own, at, Torn::Before);
        let old = internal(&mut cut, FLASH_BASE, PAGE_LEN);
        for (what, page) in states(&old) {
            set_page_0(&mut cut, &page);
            let mut eng = restarted(&mut cut);
            let again = install(&mut eng, &own, &app);
            if again == DONE {
                assert!(holds_bootloader(&mut eng, &own), "erase {nr}, {what}");
                assert!(eng.device_mut().app_valid().is_some(), "erase {nr}, {what}");
            }
            let mut eng = restarted(&mut cut);
            let back = send(&mut eng, &backup.streams());
            if back == DONE {
                assert_eq!(below_the_app(&mut eng), backup.boot, "erase {nr}, {what}");
                assert!(holds(&mut eng, &backup.app), "erase {nr}, {what}");
            }
            if (again, back) != (DONE, DONE) {
                stuck.push(std::format!("erase {nr}, {what}: install {again:?}, back {back:?}"));
            }
        }
    }
    assert!(stuck.is_empty(), "refused:\n{}", stuck.join("\n"));
}

/// A bootloader of ours with few words a page, so a test can cut every operation.
pub(super) fn sparse_bootloader() -> Bytes {
    let mut own = bootloader(3 * PAGE - 98, 9);
    let vectors_and_marker = 0x48;
    for (at, byte) in own.iter_mut().enumerate().skip(vectors_and_marker) {
        if at % 0x200 >= 4 {
            *byte = 0xFF;
        }
    }
    own
}

/// Both ways on from a cut end whole.
fn ends_whole(cut: &mut Loader, own: &[u8], backup: &Backup, what: &str) {
    let mut eng = restarted(cut);
    let app = app_image(PAGE);
    assert_eq!(install(&mut eng, own, &app), DONE, "{what}");
    assert!(holds_bootloader(&mut eng, own), "{what}");
    assert_eq!(eng.device_mut().app_valid(), Some((PAGE, zlib(&app))), "{what}");
    let mut eng = restarted(cut);
    assert_eq!(send(&mut eng, &backup.streams()), DONE, "{what}");
    assert_eq!(below_the_app(&mut eng), backup.boot, "{what}");
    assert!(holds(&mut eng, &backup.app), "{what}");
}

/// The repeat is cut as well, at each of its operations; an erase of page 0 and the program of a
/// reset vector leave a page 0 with a damaged one.
#[test]
fn a_cut_in_the_repeated_commit_after_a_torn_page_0_leaves_a_unit_both_ways_end_whole() {
    let backup = full_page_0();
    let own = sparse_bootloader();
    let mut before = original(&backup);
    for at in page_0_erases(&mut before, &own) {
        let mut cut = cut_at(&mut before, &own, at, Torn::Before);
        let old = internal(&mut cut, FLASH_BASE, PAGE_LEN);
        set_page_0(&mut cut, &with_reset(&old, 0x1000, true));
        let mut whole = restarted(&mut cut);
        replace(&mut whole, &own);
        assert!(holds_bootloader(&mut whole, &own));
        let ops = whole.device_mut().ops.clone();
        assert!(ops.iter().all(|op| op.addr < APP_BASE), "the sign stands");
        for (nr, op) in ops.iter().enumerate() {
            let what = std::format!("erase {at}, op {nr} {op:?}");
            let torn = match (op.kind, op.addr) {
                (OpKind::Erase, FLASH_BASE) => Some((Torn::Before, true)),
                (OpKind::Program, addr) if addr == FLASH_BASE + 4 => Some((Torn::After, false)),
                _ => None,
            };
            let mut again = cut_at(&mut cut, &own, nr, torn.map_or(Torn::Half, |(way, _)| way));
            if let Some((_, erased)) = torn {
                let page = internal(&mut again, FLASH_BASE, PAGE_LEN);
                set_page_0(&mut again, &with_reset(&page, 0x1000, erased));
            }
            ends_whole(&mut again, &own, &backup, &what);
        }
    }
}

/// The original bootloader is whole for as long as the sign is written, and a part of a sign does
/// not stop the next COMMIT.
#[test]
fn a_cut_in_the_write_of_the_sign_leaves_the_original_firmware_and_takes_the_install_again() {
    let backup = full_page_0();
    let own = sparse_bootloader();
    let mut before = original(&backup);
    let [first, _] = page_0_erases(&mut before, &own);
    for at in 0..first {
        for torn in [Torn::Before, Torn::Half, Torn::After] {
            let mut eng = cut_at(&mut before, &own, at, torn);
            let low = below_the_app(&mut eng);
            let sign_at = (SIGN_PAGE - FLASH_BASE) as usize;
            assert_eq!(low[..sign_at], backup.boot[..sign_at], "{at} {torn:?}");
            // the repeat meets its own torn page 0 with a whole sign
            let [again, _] = page_0_erases(&mut eng, &own);
            let mut cut = cut_at(&mut eng, &own, again, Torn::Before);
            let old = internal(&mut cut, FLASH_BASE, PAGE_LEN);
            set_page_0(&mut cut, &with_reset(&old, 0, true));
            ends_whole(&mut cut, &own, &backup, &std::format!("{at} {torn:?}"));
        }
    }
}

/// The words of a whole sign, from the page a cut COMMIT left.
fn sign_page(backup: &Backup) -> Bytes {
    let own = sparse_bootloader();
    let mut before = original(backup);
    let [first, _] = page_0_erases(&mut before, &own);
    internal(&mut cut_at(&mut before, &own, first, Torn::Before), SIGN_PAGE, PAGE_LEN)
}

pub(super) fn set_sign_page(eng: &mut Loader, page: &[u8]) {
    eng.device_mut().set_up_erased(SIGN_PAGE);
    eng.device_mut().set_up_bytes(Space::Internal, SIGN_PAGE, page).unwrap();
    eng.device_mut().ops.clear();
}

/// The sign may cost no byte that is not the loader's: such a unit keeps its firmware. The sign of
/// an app with another stack pointer is the loader's, left by a cut before that app was replaced.
#[test]
fn a_commit_that_finds_other_bytes_in_the_page_of_the_sign_is_refused_before_any_operation() {
    let backup = full_page_0();
    let own = sparse_bootloader();
    let sign = sign_page(&backup);
    let mut blank_but_last = std::vec![0xFF; PAGE_LEN];
    blank_but_last[PAGE_LEN - 1] = 0xFE;
    let mut one_bit_off = sign.clone();
    one_bit_off[8] &= one_bit_off[8] - 1;
    // no address in the RAM: neither a stack pointer nor what a cut leaves of one
    let mut first_word = std::vec![0xFF; PAGE_LEN];
    first_word[..4].copy_from_slice(&[13, 14, 15, 16]);
    let foreign = [blank_but_last, one_bit_off, first_word, pattern(PAGE)];
    for (nr, page) in foreign.into_iter().enumerate() {
        let mut eng = original(&backup);
        set_sign_page(&mut eng, &page);
        boot(&mut eng, &own).unwrap();
        assert_eq!(commit(&mut eng, &own), Err((Reason::NotReady, SIGN_PAGE)), "{nr}");
        eng.run_commit();
        assert!(eng.device_mut().ops.is_empty(), "{nr}");
        assert_eq!(internal(&mut eng, SIGN_PAGE, PAGE_LEN), page, "{nr}");
    }
    let mut other_stack = sign;
    other_stack[0] ^= 0x18;
    let mut eng = original(&backup);
    set_sign_page(&mut eng, &other_stack);
    assert_eq!(install(&mut eng, &own, &app_image(PAGE)), DONE);
    assert!(holds_bootloader(&mut eng, &own));
}

/// The power goes while the loader's own copy is the app, and the owner puts the original app back
/// before the next install. The part of a sign holds the stack pointer of the copy: a refusal would
/// close the way to our firmware until that page is erased.
#[test]
fn a_part_of_a_sign_put_for_the_loaders_copy_takes_the_install_behind_the_original_app() {
    let mut backup = full_page_0();
    let own = sparse_bootloader();
    let mut unit_with = |stack: u32| {
        backup.app[..4].copy_from_slice(&stack.to_le_bytes());
        original(&backup)
    };
    let mut copy = unit_with(LINK_ADDR);
    let mut later = unit_with(RAM_END - 0x218);
    let [first, _] = page_0_erases(&mut copy, &own);
    for at in 0..first {
        // a cut after an operation is the one before the next
        for torn in [Torn::Before, Torn::Half] {
            let page = internal(&mut cut_at(&mut copy, &own, at, torn), SIGN_PAGE, PAGE_LEN);
            let mut eng = restarted(&mut later);
            set_sign_page(&mut eng, &page);
            assert_eq!(install(&mut eng, &own, &app_image(PAGE)), DONE, "{at} {torn:?}");
            assert!(holds_bootloader(&mut eng, &own), "{at} {torn:?}");
        }
    }
}

/// Only a whole sign opens a unit with an unknown page 0.
#[test]
fn a_part_of_a_sign_beside_an_unknown_bootloader_opens_nothing() {
    let backup = full_page_0();
    let own = sparse_bootloader();
    let sign = sign_page(&backup);
    let end = sign.iter().rposition(|byte| *byte != 0xFF).unwrap() + 1;
    for words in [1, 2, end / 4 - 1] {
        let mut eng = original(&backup);
        let mut page_0 = backup.boot[..PAGE_LEN].to_vec();
        page_0[0x200] ^= 1;
        set_page_0(&mut eng, &page_0);
        set_sign_page(&mut eng, &sign[..words * 4]);
        assert_eq!(boot(&mut eng, &own).map(|_| ()), Err((Reason::ReadOnly, 0)), "{words}");
        let back = send(&mut eng, &backup.streams());
        assert_eq!(back, Err((Reason::ReadOnly, 0)), "{words}");
        assert!(eng.device_mut().ops.is_empty(), "{words}");
    }
}

/// The way back gives the page of the sign the bytes of the backup, also after a cut at any
/// operation from there on.
#[test]
fn a_finished_way_back_leaves_the_bytes_of_the_backup_in_the_page_of_the_sign() {
    let mut backup = Backup::new();
    backup.boot[0xC000..0xC004].copy_from_slice(&[13, 14, 15, 16]);
    let mut before = behind_the_app(&backup);
    let mut whole = restarted(&mut before);
    assert_eq!(send(&mut whole, &backup.streams()), DONE);
    assert_eq!(below_the_app(&mut whole), backup.boot);
    let ops = whole.device_mut().ops.clone();
    let rewritten = ops.iter().rposition(|op| (op.kind, op.addr) == (OpKind::Erase, SIGN_PAGE));
    for at in rewritten.unwrap()..ops.len() {
        let mut eng = restarted(&mut before);
        eng.device_mut().cut = Some((at, Torn::Half));
        let _ = send(&mut eng, &backup.streams());
        let mut eng = restarted(&mut eng);
        assert_eq!(send(&mut eng, &backup.streams()), DONE, "{at}");
        assert_eq!(below_the_app(&mut eng), backup.boot, "{at}");
    }
}
