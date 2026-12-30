//! A power cut in the last write of page 0 while a COMMIT replaces the original bootloader. Our
//! marker can stand there before the reset vector does: nothing starts, the layout counts as ours,
//! and our app is not there yet. The sign tells that the same COMMIT goes on.

use super::boot::{below_the_app, send};
use super::torn::set_page_0;
use super::torn_commit::{
    cut_at, full_page_0, original, page_0_erases, set_sign_page, sparse_bootloader,
};
use super::*;
use crate::engine::sign::SIGN_PAGE;
use crate::engine::tests_commit::{boot, commit, holds_bootloader, replace};
use crate::formats::{APP_MAGIC, is_ours};

const PAGE_LEN: usize = PAGE as usize;
const WAYS: [Torn; 3] = [Torn::Before, Torn::Half, Torn::After];

/// Every chip holds what the COMMIT without a cut left in `whole`.
fn ends_as(eng: &mut Loader, whole: &mut Loader, own: &[u8]) -> bool {
    holds_bootloader(eng, own) && eng.device_mut().same_outside_the_bootloader(whole.device_mut())
}

/// Whether a reset finds a stack pointer and a Thumb reset vector in the flash.
fn starts(eng: &mut Loader) -> bool {
    let page = internal(eng, FLASH_BASE, 8);
    let [stack, reset] = [0, 4].map(|at| u32::from_le_bytes(page[at..at + 4].try_into().unwrap()));
    (layout::RAM_START..=layout::RAM_END).contains(&stack)
        && reset & 1 == 1
        && (FLASH_BASE..layout::RECORD).contains(&reset)
}

/// The unit after the power went between the marker and the reset vector of the last write.
fn marker_alone(before: &mut Loader, own: &[u8]) -> Loader {
    let [_, last] = page_0_erases(before, own);
    let mut whole = restarted(before);
    replace(&mut whole, own);
    let end = whole.device_mut().ops.len() - 1;
    assert!(end > last);
    let mut cut = cut_at(before, own, end, Torn::Before);
    assert!(is_ours(&**cut.device_mut()) && !starts(&mut cut));
    cut
}

/// Both ways on from the second cut end whole, and outside of the writes of page 0 the unit starts.
#[test]
fn a_second_cut_in_the_repeated_commit_takes_the_commit_again_and_the_way_back() {
    let backup = full_page_0();
    let own = sparse_bootloader();
    let mut before = original(&backup);
    let mut cut = marker_alone(&mut before, &own);
    let mut whole = restarted(&mut cut);
    replace(&mut whole, &own);
    let ops = whole.device_mut().ops.clone();
    assert_eq!((ops[0].kind, ops[0].addr), (OpKind::Erase, FLASH_BASE), "the sign stands");
    for (nr, op) in ops.iter().enumerate() {
        for torn in WAYS {
            let what = std::format!("{nr} {op:?} {torn:?}");
            let mut again = cut_at(&mut cut, &own, nr, torn);
            if op.addr >= FLASH_BASE + PAGE {
                assert!(starts(&mut again), "{what}");
            }
            let mut eng = restarted(&mut again);
            if !holds_bootloader(&mut eng, &own) {
                replace(&mut eng, &own);
            }
            assert!(ends_as(&mut eng, &mut whole, &own), "{what}");
            let mut eng = restarted(&mut again);
            assert_eq!(send(&mut eng, &backup.streams()), Ok(Stage::Done), "{what}");
            assert_eq!(below_the_app(&mut eng), backup.boot, "{what}");
            assert!(holds(&mut eng, &backup.app), "{what}");
        }
    }
}

/// The marker is gone after the first erase of the repeat, and the loader has seen it before.
#[test]
fn a_fault_in_the_repeated_commit_takes_the_same_commit_again() {
    let own = sparse_bootloader();
    let mut before = original(&full_page_0());
    let mut cut = marker_alone(&mut before, &own);
    let faults: [fn(&mut Fake); 3] = [
        |device| device.fail_erase_addr = Some(FLASH_BASE),
        |device| device.corrupt_addr = Some(FLASH_BASE + 4),
        |device| device.corrupt_addr = Some(FLASH_BASE + 0x200), // the start code comes back
    ];
    for (nr, set) in faults.into_iter().enumerate() {
        let mut eng = restarted(&mut cut);
        set(eng.device_mut());
        replace(&mut eng, &own);
        assert!(!holds_bootloader(&mut eng, &own), "{nr}");
        (eng.device_mut().fail_erase_addr, eng.device_mut().corrupt_addr) = (None, None);
        assert_eq!(commit(&mut eng, &own), Ok(()), "{nr}");
        eng.run_commit();
        assert!(holds_bootloader(&mut eng, &own), "{nr}");
    }
}

fn refused(eng: &mut Loader, own: &[u8], what: &str) {
    let mut eng = restarted(eng);
    boot(&mut eng, own).unwrap();
    assert_eq!(commit(&mut eng, own), Err((Reason::NotReady, 0)), "{what}");
    eng.run_commit();
    assert!(eng.device_mut().ops.is_empty(), "{what}");
}

/// Our marker alone opens nothing: the sign must be whole, page 0 must start nothing and the
/// original app must have its vectors.
#[test]
fn a_commit_over_our_marker_without_a_valid_app_is_refused_when_one_sign_of_the_cut_is_missing() {
    let backup = full_page_0();
    let own = sparse_bootloader();
    let mut before = original(&backup);
    let sign = internal(&mut marker_alone(&mut before, &own), SIGN_PAGE, PAGE_LEN);

    let mut eng = marker_alone(&mut before, &own);
    set_sign_page(&mut eng, &[]);
    refused(&mut eng, &own, "no sign");

    let end = sign.iter().rposition(|byte| *byte != 0xFF).unwrap() + 1;
    for at in (0..end).step_by(4).chain([PAGE_LEN - 1]) {
        let mut damaged = sign.clone();
        damaged[at] ^= 1;
        set_sign_page(&mut eng, &damaged);
        refused(&mut eng, &own, &std::format!("sign damaged at {at:#x}"));
    }

    // page 0 starts a bootloader, then the app of our layout, which its record calls invalid
    let mut eng = marker_alone(&mut before, &own);
    set_page_0(&mut eng, &own[..PAGE_LEN]);
    refused(&mut eng, &own, "page 0 starts our bootloader");
    let vectors = &app_image(PAGE)[..8];
    let record = [APP_MAGIC, PAGE, 0].map(u32::to_le_bytes).concat();
    set_page_0(&mut eng, vectors);
    eng.device_mut().set_up_erased(APP_BASE);
    eng.device_mut().set_up_bytes(Space::Internal, APP_BASE, vectors).unwrap();
    eng.device_mut().set_up_bytes(Space::Internal, layout::RECORD, &record).unwrap();
    refused(&mut eng, &own, "page 0 starts our app");

    let mut eng = marker_alone(&mut before, &own);
    eng.device_mut().set_up_erased(ORIGINAL_APP_BASE);
    refused(&mut eng, &own, "no vectors of the original app");
}
