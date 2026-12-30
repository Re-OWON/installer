//! COMMIT over the original bootloader: page 0 starts the app that is there while the pages behind
//! it are written and read back. A power cut at every flash operation, faults at every page, the
//! same COMMIT again, and the APP WRITE that follows in the same session.

use super::*;
use crate::app_start::{self, ORIGINAL_APP_BASE};
use crate::engine::sign::{self, SIGN_PAGE};
use crate::formats::is_ours;
use crate::protocol::Access;
use crate::tests_layout::original_bootloader;

/// A stack pointer and a reset vector of an app of the original layout.
const APP_VECTORS: [u32; 2] = [layout::RAM_END - 0x218, ORIGINAL_APP_BASE + 0x145];

/// A unit with the original layout whose app begins with these two words.
fn original_unit(app_vectors: [u32; 2]) -> Fake {
    let mut device = unit(&original_bootloader(), None);
    let mut app = pattern(3 * PAGE);
    app[..8].copy_from_slice(&only(app_vectors));
    device.set_up_bytes(Space::Internal, ORIGINAL_APP_BASE, &app).unwrap();
    device.persisted()
}

fn original() -> Loader {
    loader(original_unit(APP_VECTORS))
}

fn new_bootloader() -> Bytes {
    bootloader(BOOTLOADER_MAX - 98, 7)
}

/// HELLO: the areas that may be written.
fn writable(eng: &mut Loader) -> Vec<Area> {
    match eng.handle(Request::Hello { protocol: crate::protocol::PROTOCOL_VERSION }) {
        Reply::Hello(hello) => {
            let rows = hello.areas.iter().filter(|row| row.access != Access::ReadOnly);
            rows.map(|row| row.area).collect()
        }
        other => panic!("hello {other:?}"),
    }
}

/// Outside the bootloader nothing changed but the page of the sign, which holds a sign or what a
/// cut in its write leaves.
fn only_the_sign_changed(eng: &mut Loader, before: &Fake) -> bool {
    let start = app_start::page_0(&**eng.device_mut()).expect("the app is still there");
    let page = internal(eng, SIGN_PAGE, PAGE);
    let with_page = |unit: &Fake| {
        let mut unit = unit.persisted();
        unit.set_up_erased(SIGN_PAGE);
        unit.set_up_bytes(Space::Internal, SIGN_PAGE, &page).unwrap();
        unit
    };
    let unit = eng.device_mut();
    sign::page_is_free(&**unit, &start)
        && with_page(unit).same_outside_the_bootloader(&with_page(before))
}

/// Page 0 holds the start code of the app and nothing else.
fn page_0_starts_the_app(eng: &mut Loader) -> bool {
    let start = app_start::page_0(&**eng.device_mut()).expect("the app is still there");
    let page = internal(eng, FLASH_BASE, PAGE);
    let words = start.map(u32::to_le_bytes).concat();
    page[..words.len()] == words && page[words.len()..].iter().all(|byte| *byte == 0xFF)
}

#[test]
fn boot_is_the_one_writable_area_and_a_commit_replaces_the_original_bootloader() {
    let mut eng = unproven(original_unit(APP_VECTORS));
    let before = eng.device_mut().persisted();
    assert_eq!(writable(&mut eng), [Area::Boot]);
    let img = new_bootloader();
    boot(&mut eng, &img).unwrap();
    assert_eq!(commit(&mut eng, &img), Err((Reason::NotReady, 0)), "no backup proof");
    nothing_written(&mut eng);
    prove(&mut eng);
    replace(&mut eng, &img);
    assert!(holds_bootloader(&mut eng, &img));
    assert!(only_the_sign_changed(&mut eng, &before));
    let sign_page = (SIGN_PAGE - FLASH_BASE) / PAGE;
    let pages: Vec<u32> = [sign_page].into_iter().chain(0..PAGES).chain([0]).collect();
    assert_eq!(erased(&mut eng), pages, "the sign first, then page 0 first and last");
    let end = status(&mut eng);
    assert!(end.unfinished.is_empty() && end.phase == Phase::Idle);
}

#[test]
fn a_commit_over_an_app_without_plausible_vectors_is_not_ready() {
    let [stack, reset] = APP_VECTORS;
    let bad = [
        [layout::RAM_END + 4, reset],
        [stack, reset - 1],
        [stack, ORIGINAL_APP_BASE - 1],
        [stack, layout::APP_BASE + layout::APP_MAX + 1],
        BLANK,
    ];
    for app_vectors in bad {
        let mut eng = loader(original_unit(app_vectors));
        let img = new_bootloader();
        boot(&mut eng, &img).unwrap();
        assert_eq!(commit(&mut eng, &img), Err((Reason::NotReady, 0)), "{app_vectors:x?}");
        nothing_written(&mut eng);
    }
}

/// Our marker with an invalid app stays `NotReady`, whatever code and app lie below and above.
#[test]
fn our_layout_with_an_invalid_app_never_takes_the_way_of_the_original_one() {
    let mut start = original_bootloader();
    for (at, marker) in [0, 4].into_iter().zip(formats::BOOT_MARKER) {
        set_word(&mut start, formats::BOOT_MARKER_AT - FLASH_BASE + at, marker);
    }
    let mut device = original_unit(APP_VECTORS);
    device.set_up_erased(FLASH_BASE);
    let page_0 = &start[..PAGE as usize];
    device.set_up_bytes(Space::Internal, FLASH_BASE, page_0).unwrap();
    assert!(is_ours(&*device) && app_start::page_0(&*device).is_some());
    let mut eng = loader(device.persisted());
    let img = new_bootloader();
    boot(&mut eng, &img).unwrap();
    assert_eq!(commit(&mut eng, &img), Err((Reason::NotReady, 0)));
    nothing_written(&mut eng);
}

/// The finished write makes the layout ours at once: no HELLO and no new proof between.
#[test]
fn an_app_write_is_accepted_after_the_commit_in_the_same_session() {
    let mut eng = original();
    // it reaches the page of the sign
    let new = app(SIGN_PAGE + PAGE - layout::APP_BASE, 0x100);
    let before = check(&mut eng, Area::App, 0, &new, zlib(&new))
        .and_then(|_| write(&mut eng, Area::App, 0, &new, zlib(&new)));
    assert_eq!(before.unwrap_err(), (Reason::ReadOnly, 0));
    replace(&mut eng, &new_bootloader());
    assert_eq!(write_app(&mut eng, &new), Ok(Stage::Done));
    assert_eq!(eng.device_mut().app_valid(), Some((new.len() as u32, zlib(&new))));
    let last_page = &new[new.len() - PAGE as usize..];
    assert_eq!(internal(&mut eng, SIGN_PAGE, PAGE), last_page);
}

// --- power cuts -------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Class {
    Original,
    Nothing,
    Jump,
    Marker,
}

/// What a reset starts, by the bytes in the flash alone.
fn class(eng: &mut Loader, img: &[u8]) -> Class {
    let old = original_bootloader();
    if page_0_starts_the_app(eng) {
        Class::Jump
    } else if internal(eng, FLASH_BASE, old.len() as u32) == old {
        Class::Original
    } else if holds_bootloader(eng, img) {
        assert!(is_ours(&**eng.device_mut()));
        Class::Marker
    } else {
        Class::Nothing
    }
}

#[test]
fn a_cut_at_every_operation_leaves_nothing_that_starts_only_inside_the_two_page_0_writes() {
    let img = bootloader(2 * PAGE - 98, 7);
    let before = original_unit(APP_VECTORS);
    let mut whole = loader(before.persisted());
    replace(&mut whole, &img);
    let ops = whole.device_mut().ops.clone();
    let swaps: Vec<usize> = (0..ops.len())
        .filter(|at| ops[*at].kind == OpKind::Erase && ops[*at].addr == FLASH_BASE)
        .collect();
    let [first, last] = swaps[..] else { panic!("page 0 is erased twice: {swaps:?}") };
    // the sign comes before: an erase and the words of the start code
    assert_eq!(first, 1 + app_start::WORDS);
    assert!(ops[..first].iter().all(|op| (SIGN_PAGE..SIGN_PAGE + PAGE).contains(&op.addr)));
    // then the erase and one program per word, the reset vector last
    let interim_end = first + app_start::WORDS;
    assert_eq!((ops[interim_end].addr, ops[ops.len() - 1].addr), (FLASH_BASE + 4, FLASH_BASE + 4));
    let mut counts = [0; 4];
    for at in 0..ops.len() {
        // a cut after an operation is the one before the next
        let ways = [Torn::Before, Torn::Half, Torn::After];
        for torn in ways.into_iter().take(if at + 1 == ops.len() { 3 } else { 2 }) {
            let mut device = before.persisted();
            device.cut = Some((at, torn));
            let mut eng = loader(device);
            replace(&mut eng, &img);
            let mut eng = loader(eng.device_mut().persisted());
            let half = torn == Torn::Half;
            let expected = match at + usize::from(torn == Torn::After) {
                done if done < first || (done == first && !half) => Class::Original,
                done if done <= interim_end => Class::Nothing,
                done if done < last || (done == last && !half) => Class::Jump,
                done if done < ops.len() => Class::Nothing,
                _ => Class::Marker,
            };
            let found = class(&mut eng, &img);
            assert_eq!(found, expected, "{at} {torn:?} {:?}", ops[at]);
            counts[found as usize] += 1;
            assert!(only_the_sign_changed(&mut eng, &before), "{at} {torn:?}");
        }
    }
    assert!(counts.iter().all(|count| *count > 0), "{counts:?}");
}

/// Our marker is in page 0 long before its reset vector: a unit that starts nothing, has no app of
/// ours and counts as our layout. The same install goes on from there, also when nothing else of
/// page 0 but its vectors is missing.
#[test]
fn a_cut_at_every_word_of_the_last_page_0_takes_the_same_commit_again() {
    let img = bootloader(2 * PAGE - 98, 7);
    let before = original_unit(APP_VECTORS);
    let mut whole = loader(before.persisted());
    replace(&mut whole, &img);
    let ops = whole.device_mut().ops.clone();
    let last = ops.iter().rposition(|op| op.kind == OpKind::Erase).unwrap();
    assert_eq!((ops[last].addr, ops.len() - last), (FLASH_BASE, 1 + PAGE as usize / 4));
    let mut marker_alone = 0;
    for at in last..ops.len() {
        // a cut after an operation is the one before the next; after the last one all is written
        for torn in [Torn::Before, Torn::Half] {
            let mut device = before.persisted();
            device.cut = Some((at, torn));
            let mut eng = loader(device);
            replace(&mut eng, &img);
            let mut eng = loader(eng.device_mut().persisted());
            marker_alone += u32::from(is_ours(&**eng.device_mut()));
            replace(&mut eng, &img);
            assert!(holds_bootloader(&mut eng, &img), "{at} {torn:?}");
            let same = eng.device_mut().same_outside_the_bootloader(whole.device_mut());
            assert!(same, "{at} {torn:?}");
        }
    }
    assert!(marker_alone > 0);
}

/// The app starts after the cut, and a loader started from it recognises the page 0 it left.
#[test]
fn a_loader_started_after_a_cut_finishes_the_write() {
    let img = new_bootloader();
    for at in [2 * (app_start::WORDS + 1), 700, 3000] {
        let mut device = original_unit(APP_VECTORS);
        device.cut = Some((at, Torn::Half));
        let mut eng = loader(device);
        replace(&mut eng, &img);
        let mut eng = unproven(eng.device_mut().persisted());
        assert!(page_0_starts_the_app(&mut eng), "{at}");
        assert_eq!(writable(&mut eng), [Area::Boot], "{at}");
        prove(&mut eng);
        replace(&mut eng, &img);
        assert!(holds_bootloader(&mut eng, &img), "{at}");
    }
}

/// One bit off in the start code or behind it is no page 0 of this loader.
#[test]
fn a_page_0_that_differs_from_the_start_code_is_unknown() {
    let start = app_start::page_0(&*original_unit(APP_VECTORS)).unwrap();
    for at in [2 * 4, app_start::WORDS * 4 - 1, PAGE as usize - 1] {
        let mut page = start.map(u32::to_le_bytes).concat();
        page.resize(PAGE as usize, 0xFF);
        for changed in [false, true] {
            page[at] ^= u8::from(changed);
            let mut device = original_unit(APP_VECTORS);
            device.set_up_erased(FLASH_BASE);
            device.set_up_bytes(Space::Internal, FLASH_BASE, &page).unwrap();
            let areas = writable(&mut loader(device.persisted()));
            assert_eq!(areas.is_empty(), changed, "{at}");
        }
    }
}

// --- faults -----------------------------------------------------------------------------------

/// After a fault BOOT is unfinished, page 0 starts the app if `jump`, and the same COMMIT works
/// again without the fault: at once, or with a new BOOT after a HELLO.
fn fault_then_again(set: impl Fn(&mut Fake), jump: bool, what: &str) {
    let img = new_bootloader();
    for hello in [false, true] {
        let mut eng = original();
        let before = eng.device_mut().persisted();
        set(eng.device_mut());
        replace(&mut eng, &img);
        let after = status(&mut eng);
        assert!(after.unfinished.contains(Area::Boot) && after.phase == Phase::BootReady, "{what}");
        assert_eq!(page_0_starts_the_app(&mut eng), jump, "{what}");
        assert!(only_the_sign_changed(&mut eng, &before), "{what}");
        let device = eng.device_mut();
        (device.fail_erase_addr, device.corrupt_addr, device.disturb) = (None, None, None);
        if hello {
            assert_eq!(writable(&mut eng), [Area::Boot], "{what}");
            prove(&mut eng);
            boot(&mut eng, &img).unwrap();
        }
        assert_eq!(commit(&mut eng, &img), Ok(()), "{what}, hello {hello}");
        eng.run_commit();
        assert!(holds_bootloader(&mut eng, &img), "{what}, hello {hello}");
        assert!(status(&mut eng).unfinished.is_empty(), "{what}");
    }
}

#[test]
fn a_fault_at_any_page_keeps_the_app_starting_and_the_same_commit_works_again() {
    for page in 1..PAGES {
        let at = FLASH_BASE + page * PAGE;
        fault_then_again(
            |device| device.fail_erase_addr = Some(at),
            true,
            &format!("erase {page}"),
        );
    }
    // the final page 0 does not read back: the start code of the app comes back
    let at = FLASH_BASE + 0x200;
    fault_then_again(|device| device.corrupt_addr = Some(at), true, "final page 0");
    // page 0 takes no reset vector: nothing starts, the loader lives on
    let at = FLASH_BASE + 4;
    fault_then_again(|device| device.corrupt_addr = Some(at), false, "reset vector");
    // the sign does not land: page 0 is not touched, its page is free for the next COMMIT
    fault_then_again(|device| device.fail_erase_addr = Some(SIGN_PAGE), false, "sign, erase");
    let at = SIGN_PAGE + 8;
    fault_then_again(|device| device.corrupt_addr = Some(at), false, "sign, program");
}

#[test]
fn a_page_that_changes_after_it_was_written_is_found_before_the_app_start_is_removed() {
    for victim in 1..PAGES - 1 {
        // the erase of the last page takes a byte of an earlier one with it
        let pair = (FLASH_BASE + (PAGES - 1) * PAGE, FLASH_BASE + victim * PAGE + 77);
        fault_then_again(|device| device.disturb = Some(pair), true, &format!("page {victim}"));
    }
}
