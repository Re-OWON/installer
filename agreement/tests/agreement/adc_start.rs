//! `installer/common/adc_start.js` against its owner, the start of the ADC in `LvdsLink`
//! (`mcu/fpgamap/src/adc_side/lvds.rs`, its words: `start_frame`). The file is what this module
//! makes of the start; nobody edits it by hand.

use std::collections::BTreeMap;
use std::fmt::Write;
use std::path::Path;

use fpgamap::Bus;
use fpgamap::adc_side::lvds::{LOCK_LIMIT_MS, LvdsLink};
use fpgamap::adc_side::{AdcDown, AdcSide};
use fpgamap::regs::hds2102_ls::{CMD_LANE_CLEAR, LINK_STATUS, link_status};

const FILE: &str = "adc_start.js";
const DELAYS: usize = 8;
const HEAD: &str = r#""use strict";
/* The start of the ADC of the HDS2102 and the HDS310S as the firmware does it (mcu/fpgamap/src/adc_side/lvds.rs), for the lines `REG <register> <value>` of
   the console, once for each first delay of the ADC clock; the second delay is 0. Made from the firmware by installer/agreement/tests/agreement/adc_start.rs,
   never edited by hand: after a change of the firmware its test fails and names the new file.
   A step is [register, value, pause after it in ms]; a value that the delay sets is the list of the values for the delays 0 to 7. */
"#;

/// A register write (`Some`) or read, and its time.
struct Access {
    at_ms: u32,
    register: u8,
    written: Option<u16>,
}

/// The bus of a link that locks at once and whose lanes are never in step: each start fails in
/// the lane check, and the next one has another delay.
#[derive(Default)]
struct Recorder {
    now_ms: u32,
    accesses: Vec<Access>,
}

impl Bus for Recorder {
    fn write_raw(&mut self, register: u8, value: u16) {
        self.accesses.push(Access { at_ms: self.now_ms, register, written: Some(value) });
    }

    fn read_raw(&mut self, register: u8) -> u16 {
        self.accesses.push(Access { at_ms: self.now_ms, register, written: None });
        if register == LINK_STATUS.addr() { link_status::PLL0_LOCKED } else { 0 }
    }
}

/// Register, value, pause after it in ms.
type Step = (u8, u16, u32);

/// The writes of one start for each first delay, 0 to 7.
fn starts() -> Vec<Vec<Step>> {
    let (mut link, mut bus) = (LvdsLink::NEW, Recorder::default());
    let mut starts: BTreeMap<u8, Vec<Step>> = BTreeMap::new();
    let mut accesses = Vec::new();
    while link.down() == Some(AdcDown::Starting) {
        let delay = link.delay().unwrap();
        let now_ms = bus.now_ms;
        link.poll(&mut bus, now_ms);
        bus.now_ms += 1;
        accesses.append(&mut bus.accesses);
        if link.delay() != Some(delay) || link.down() != Some(AdcDown::Starting) {
            // The last start has the delay of the first one again.
            starts.entry(delay).or_insert_with(|| steps(&accesses));
            accesses.clear();
        }
    }
    assert!(starts.keys().copied().eq(0..DELAYS as u8), "one start for each delay");
    starts.into_values().collect()
}

fn steps(accesses: &[Access]) -> Vec<Step> {
    accesses
        .windows(2)
        .filter_map(|pair| {
            Some((pair[0].register, pair[0].written?, pair[1].at_ms - pair[0].at_ms))
        })
        .collect()
}

/// Step `n` of all starts as a line of the file.
fn line(starts: &[Vec<Step>], n: usize) -> String {
    let (register, value, pause_ms) = starts[0][n];
    let values: Vec<u16> = starts.iter().map(|start| start[n].1).collect();
    assert!(starts.iter().all(|start| (start[n].0, start[n].2) == (register, pause_ms)));
    if values.iter().all(|&other| other == value) {
        format!("[{register}, {value}, {pause_ms}]")
    } else {
        format!("[{register}, {values:?}, {pause_ms}]")
    }
}

fn file_text() -> String {
    let starts = starts();
    let last = starts[0].len() - 1;
    assert!(starts.iter().all(|start| start.len() == last + 1));
    assert_eq!(starts[0][last].0, CMD_LANE_CLEAR.addr(), "the lane check is the end of a start");
    let mut text = format!("{HEAD}const RLAdcStart = {{\n  STEPS: [\n");
    for n in 0..last {
        writeln!(text, "    {},", line(&starts, n)).unwrap();
    }
    writeln!(text, "  ],").unwrap();
    writeln!(
        text,
        "  LOCK_LIMIT_MS: {LOCK_LIMIT_MS},    // the lock is waited for so long after the last step"
    )
    .unwrap();
    writeln!(text, "  CHECK: {},       // then the watch over the lanes begins; after the pause its rows are read", line(&starts, last)).unwrap();
    text + "};\nif (typeof module === \"object\") module.exports = RLAdcStart;\n"
}

/// A start of the installer with other words or shorter pauses than the firmware has would call a
/// good delay bad in the report of a tester.
#[test]
fn the_installer_starts_the_adc_as_the_firmware_does_at_all_eight_delays() {
    let committed = Path::new(env!("CARGO_MANIFEST_DIR")).join("../common").join(FILE);
    let made = file_text();
    if std::fs::read_to_string(&committed).ok().as_deref() != Some(made.as_str()) {
        let new = Path::new(env!("CARGO_TARGET_TMPDIR")).join(FILE);
        std::fs::write(&new, made).unwrap();
        panic!(
            "{} is not the start of the firmware: copy {} over it",
            committed.display(),
            new.display()
        );
    }
}
