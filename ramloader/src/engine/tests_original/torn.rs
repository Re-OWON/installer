//! A power cut inside one of the two erases of page 0 in the last stream of the way back. An erase
//! sets bits in any order, so the reset vector may still start a bootloader while the rest of the
//! page is damaged: such a page 0 looks like a bootloader that is not ours.

use super::boot::{Backup, below_the_app, send};
use super::*;
use crate::engine::sign::SIGN_PAGE;
use crate::engine::tests_commit::{boot, bootloader, commit, holds_bootloader, replace};
use std::string::String;
use std::vec::Vec;

const PAGE_LEN: usize = PAGE as usize;
const DONE: Answer = Ok(Stage::Done);

/// A unit with a whole bootloader of ours and the first two streams written.
fn unit(backup: &Backup) -> Loader {
    let mut eng = ours();
    replace(&mut eng, &bootloader(9 * PAGE - 98, 7));
    send(&mut eng, &backup.streams()[..2]).unwrap();
    restarted(&mut eng)
}

/// The operations of a whole way back that erase page 0.
fn page_0_erases(before: &mut Loader, backup: &Backup) -> [usize; 2] {
    let mut whole = restarted(before);
    send(&mut whole, &backup.streams()).unwrap();
    let ops = &whole.device_mut().ops;
    let page_0 = |at: &usize| ops[*at].kind == OpKind::Erase && ops[*at].addr == FLASH_BASE;
    let found: Vec<usize> = (0..ops.len()).filter(page_0).collect();
    found.try_into().expect("page 0 is erased twice")
}

/// The unit after the power went at an operation of the three streams.
fn cut_at(before: &mut Loader, backup: &Backup, at: usize, torn: Torn) -> Loader {
    let mut eng = restarted(before);
    eng.device_mut().cut = Some((at, torn));
    let _ = send(&mut eng, &backup.streams());
    restarted(&mut eng)
}

pub(super) fn set_page_0(eng: &mut Loader, page: &[u8]) {
    eng.device_mut().set_up_erased(FLASH_BASE);
    eng.device_mut().set_up_bytes(Space::Internal, FLASH_BASE, page).unwrap();
    eng.device_mut().ops.clear();
}

/// The page with these bits of its reset vector set, the bytes behind the vectors erased or kept.
pub(super) fn with_reset(page: &[u8], bits: u16, erased: bool) -> Bytes {
    let mut torn = page.to_vec();
    torn[4] |= bits as u8;
    torn[5] |= (bits >> 8) as u8;
    if erased {
        torn[8..].fill(0xFF);
    }
    torn
}

/// What a cut erase can leave of a page 0, each with a reset vector inside the bootloader.
pub(super) fn torn_pages(page: &[u8]) -> Vec<(String, Bytes)> {
    let mut found =
        std::vec![(String::from("vectors kept, rest erased"), with_reset(page, 0, true))];
    // one bit: behind the vectors, in both words of our marker, in the last byte that is not blank
    let last = page.iter().rposition(|byte| *byte != 0xFF).unwrap();
    for at in [8, 0x40, 0x44, last] {
        if page[at] != 0xFF {
            let mut torn = page.to_vec();
            torn[at] |= 1 << (!torn[at]).trailing_zeros();
            found.push((std::format!("one bit at {at:#x}"), torn));
        }
    }
    for (bits, erased) in
        [(0x200, false), (0x200, true), (0x1000, false), (0x1000, true), (0x7FFE, true)]
    {
        let what = std::format!("reset vector with {bits:#x}, rest erased {erased}");
        found.push((what, with_reset(page, bits, erased)));
    }
    found
}

/// The three streams again end whole, and so does our own bootloader: at once where the layout is
/// known (behind an app of ours where our marker is left), else behind the three streams.
#[test]
fn a_page_0_a_cut_erase_left_with_a_reset_vector_is_written_by_the_same_streams() {
    let backup = Backup::new();
    let own = bootloader(3 * PAGE - 98, 9);
    let mut before = unit(&backup);
    let mut stuck = Vec::new();
    for (nr, at) in page_0_erases(&mut before, &backup).into_iter().enumerate() {
        let mut cut = cut_at(&mut before, &backup, at, Torn::Before);
        let old = internal(&mut cut, FLASH_BASE, PAGE_LEN);
        for (what, page) in torn_pages(&old) {
            set_page_0(&mut cut, &page);
            let mut eng = restarted(&mut cut);
            let answers = backup.streams().map(|sent| sent.check_and_write(&mut eng));
            if answers != [DONE; 3] {
                stuck.push(std::format!("erase {nr}, {what}: streams {answers:?}"));
            } else {
                assert_eq!(below_the_app(&mut eng), backup.boot, "erase {nr}, {what}");
                assert!(holds(&mut eng, &backup.app), "erase {nr}, {what}");
            }
            // our own bootloader without the three streams: a page 0 left of the start code is no
            // known layout
            let mut eng = restarted(&mut cut);
            match boot(&mut eng, &own) {
                Ok(_) => {
                    // with our marker left the layout is ours, where COMMIT wants a valid app first
                    if commit(&mut eng, &own) == Err((Reason::NotReady, 0)) {
                        let app = app_image(PAGE);
                        check(&mut eng, Area::App, 0, &app, zlib(&app)).unwrap();
                        write(&mut eng, Area::App, 0, &app, zlib(&app)).unwrap();
                        assert_eq!(commit(&mut eng, &own), Ok(()), "erase {nr}, {what}");
                    }
                    eng.run_commit();
                    assert!(holds_bootloader(&mut eng, &own), "erase {nr}, {what}");
                }
                Err(refusal) if nr == 1 => assert_eq!(refusal, (Reason::ReadOnly, 0), "{what}"),
                Err(refusal) => stuck.push(std::format!("erase {nr}, {what}: BOOT {refusal:?}")),
            }
        }
    }
    assert!(stuck.is_empty(), "no way out:\n{}", stuck.join("\n"));
}

/// The repeat is cut as well, at each of its operations, and an erase of page 0 or the program of
/// the reset vector of the start code leaves a reset vector again.
#[test]
fn a_cut_in_the_repeat_after_a_torn_page_0_leaves_a_unit_the_streams_end_whole() {
    let backup = Backup::new();
    let mut before = unit(&backup);
    for at in page_0_erases(&mut before, &backup) {
        let mut cut = cut_at(&mut before, &backup, at, Torn::Before);
        let old = internal(&mut cut, FLASH_BASE, PAGE_LEN);
        set_page_0(&mut cut, &with_reset(&old, 0, true));
        let mut whole = restarted(&mut cut);
        send(&mut whole, &backup.streams()).unwrap();
        let ops = whole.device_mut().ops.clone();
        let start_vector =
            ops.iter().position(|op| (op.kind, op.addr) == (OpKind::Program, FLASH_BASE + 4));
        for (nr, op) in ops.iter().enumerate() {
            let erases_page_0 = op.addr == FLASH_BASE && op.kind == OpKind::Erase;
            let mut again = if erases_page_0 {
                let mut again = cut_at(&mut cut, &backup, nr, Torn::Before);
                let page = internal(&mut again, FLASH_BASE, PAGE_LEN);
                set_page_0(&mut again, &with_reset(&page, 0x1000, true));
                restarted(&mut again)
            } else if Some(nr) == start_vector {
                let mut again = cut_at(&mut cut, &backup, nr, Torn::After);
                let page = internal(&mut again, FLASH_BASE, PAGE_LEN);
                set_page_0(&mut again, &with_reset(&page, 0x1000, false));
                restarted(&mut again)
            } else {
                cut_at(&mut cut, &backup, nr, Torn::Half)
            };
            assert_eq!(send(&mut again, &backup.streams()), DONE, "erase {at}, op {nr} {op:?}");
            assert_eq!(below_the_app(&mut again), backup.boot, "erase {at}, op {nr} {op:?}");
        }
    }
}

/// The pages behind page 0 open the write for what a cut left of the start code, not for a page 0
/// with anything else in it, and what is left of the start code opens none before other pages.
#[test]
fn a_page_0_with_other_code_or_before_other_pages_is_read_only() {
    let backup = Backup::new();
    let read_only = Err((Reason::ReadOnly, 0));
    let mut before = unit(&backup);
    let [_, last] = page_0_erases(&mut before, &backup);
    let mut cut = cut_at(&mut before, &backup, last, Torn::Before);
    let start = internal(&mut cut, FLASH_BASE, PAGE_LEN);
    // a bit the start code has set is clear, in the code and behind it
    for at in [8, 0x700] {
        let mut page = start.clone();
        page[at] &= page[at] - 1;
        set_page_0(&mut cut, &page);
        let mut eng = restarted(&mut cut);
        assert_eq!(send(&mut eng, &backup.streams()), read_only, "{at:#x}");
        assert!(eng.device_mut().ops.is_empty(), "{at:#x}");
    }
    set_page_0(&mut cut, &with_reset(&start, 0, true));
    // the first and the last page behind page 0
    for page in [FLASH_BASE + PAGE, ORIGINAL_APP_BASE - PAGE] {
        let mut eng = restarted(&mut cut);
        eng.device_mut().set_up_bytes(Space::Internal, page, &[0]).unwrap();
        assert_eq!(send(&mut eng, &backup.streams()), read_only, "{page:#x}");
    }
}

/// The unit after a COMMIT over the original layout was cut in its last erase of page 0: page 0
/// starts nothing, the layout is not ours, and the pages behind are those of our bootloader.
fn cut_commit(backup: &Backup) -> Loader {
    let mut original = unit(backup);
    send(&mut original, &backup.streams()).unwrap();
    let own = bootloader(3 * PAGE - 98, 9);
    let mut whole = restarted(&mut original);
    replace(&mut whole, &own);
    let is_erase =
        |op: &super::super::double::Op| (op.kind, op.addr) == (OpKind::Erase, FLASH_BASE);
    let last = whole.device_mut().ops.iter().rposition(is_erase).unwrap();
    let mut eng = restarted(&mut original);
    eng.device_mut().cut = Some((last, Torn::After));
    replace(&mut eng, &own);
    let mut cut = restarted(&mut eng);
    assert_eq!(internal(&mut cut, FLASH_BASE, PAGE_LEN), [0xFF; PAGE_LEN]);
    cut
}

/// The way back is cut in the reset vector of the start code, which still starts a bootloader
/// then, and is sent again.
fn ends_whole_after_a_cut_in_the_start_vector(before: &mut Loader, backup: &Backup) {
    let mut whole = restarted(before);
    assert_eq!(send(&mut whole, &backup.streams()), DONE);
    let vector = (OpKind::Program, FLASH_BASE + 4);
    let ops = &whole.device_mut().ops;
    let vector = ops.iter().position(|op| (op.kind, op.addr) == vector).unwrap();
    let mut again = cut_at(before, backup, vector, Torn::After);
    let page = internal(&mut again, FLASH_BASE, PAGE_LEN);
    set_page_0(&mut again, &with_reset(&page, 0x1000, false));
    let mut again = restarted(&mut again);
    assert_eq!(send(&mut again, &backup.streams()), DONE);
    assert_eq!(below_the_app(&mut again), backup.boot);
    assert!(holds(&mut again, &backup.app));
}

/// Page 0 starts nothing and no sign stands, in two states: the way back was cut in its last erase
/// of page 0, after it gave the page of the sign the bytes of the backup; or something else than
/// this loader erased page 0. In the second the pages behind are not those of the stream, so only
/// the sign tells a damaged start code from a foreign page 0.
#[test]
fn a_page_0_that_starts_nothing_gets_the_sign_before_the_start_code() {
    let mut backup = Backup::new();
    backup.boot[0xC000..0xC004].copy_from_slice(&[13, 14, 15, 16]);
    let mut before = unit(&backup);
    let [_, last] = page_0_erases(&mut before, &backup);
    let way_back = (cut_at(&mut before, &backup, last, Torn::After), backup);

    let backup = Backup::new();
    let mut other_pages = cut_commit(&backup);
    other_pages.device_mut().set_up_erased(SIGN_PAGE);
    for (mut cut, backup) in [way_back, (restarted(&mut other_pages), backup)] {
        assert_eq!(internal(&mut cut, FLASH_BASE, PAGE_LEN), [0xFF; PAGE_LEN]);
        let mut whole = restarted(&mut cut);
        assert_eq!(send(&mut whole, &backup.streams()), DONE);
        let first = whole.device_mut().ops[0];
        assert_eq!((first.kind, first.addr), (OpKind::Erase, SIGN_PAGE), "the sign goes first");
        ends_whole_after_a_cut_in_the_start_vector(&mut cut, &backup);
    }
}

/// The sign the COMMIT put opens the write again after a second cut, in the way back.
#[test]
fn a_way_back_cut_in_the_start_code_after_a_cut_commit_ends_whole() {
    let backup = Backup::new();
    ends_whole_after_a_cut_in_the_start_vector(&mut cut_commit(&backup), &backup);
}

/// A sign that does not land is a fault before page 0 is touched.
#[test]
fn a_sign_page_that_cannot_be_written_leaves_our_bootloader() {
    let backup = Backup::new();
    let faults: [fn(&mut Fake); 2] = [
        |unit| unit.fail_erase_addr = Some(SIGN_PAGE),
        |unit| unit.corrupt_addr = Some(SIGN_PAGE + 8),
    ];
    for fault in faults {
        let mut eng = unit(&backup);
        let before = internal(&mut eng, FLASH_BASE, (APP_BASE - FLASH_BASE) as usize);
        fault(eng.device_mut());
        assert_eq!(send(&mut eng, &backup.streams()), Err((Reason::FlashFault, SIGN_PAGE)));
        assert_eq!(internal(&mut eng, FLASH_BASE, before.len()), before);
        // no word goes on a page that was not erased
        let ops = &eng.device_mut().ops;
        assert!(ops.is_empty() || ops[0].kind == OpKind::Erase);
        (eng.device_mut().fail_erase_addr, eng.device_mut().corrupt_addr) = (None, None);
        assert_eq!(send(&mut eng, &backup.streams()), DONE);
        assert_eq!(below_the_app(&mut eng), backup.boot);
    }
}

/// A repeat finds the sign of the stream before it and leaves its page alone.
#[test]
fn a_sign_that_is_there_already_is_not_written_again() {
    let backup = Backup::new();
    let mut before = unit(&backup);
    let [first, _] = page_0_erases(&mut before, &backup);
    let mut eng = cut_at(&mut before, &backup, first, Torn::Before);
    assert_eq!(send(&mut eng, &backup.streams()), DONE);
    let op = eng.device_mut().ops[0];
    assert_eq!((op.kind, op.addr), (OpKind::Erase, FLASH_BASE));
    assert_eq!(below_the_app(&mut eng), backup.boot);
}
