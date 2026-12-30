//! The two flash chips over a double of the chip and its bus: the exact bytes of every command,
//! what is refused before the bus moves, and the bounds of every wait.

use super::*;
use std::cell::{Cell, RefCell};
use std::collections::BTreeMap;
use std::rc::Rc;
use std::vec::Vec;

const GD25Q64: [u8; 3] = [0xC8, 0x40, 0x17];
/// Cycles a status poll takes on the double.
const POLL_CYCLES: u32 = 1_000_000;

/// What happened on the bus, in order.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Event {
    /// The bytes sent between chip select low and high.
    Command(Vec<u8>),
    Kick,
    Claim,
    Release,
    Sample,
}
use Event::{Claim, Command, Kick, Release, Sample};

/// A NOR chip with the cells that are not 0xFF, and its faults.
struct Chip {
    id: [u8; 3],
    cells: RefCell<BTreeMap<u32, u8>>,
    events: RefCell<Vec<Event>>,
    sent: RefCell<Vec<u8>>,
    write_enabled: Cell<bool>,
    /// Status polls that read busy after an erase or a program.
    busy_polls: Cell<u32>,
    busy_left: Cell<u32>,
    cycles: Cell<u32>,
    protected: Cell<bool>,
    weak: Cell<bool>,
    /// Bytes until the bus is stuck.
    stuck_after: Cell<Option<u32>>,
    last_byte_stays: Cell<bool>,
    quiet: Cell<bool>,
}

type Bus = Rc<Chip>;

fn chip(id: [u8; 3]) -> Bus {
    Rc::new(Chip {
        id,
        cells: RefCell::default(),
        events: RefCell::default(),
        sent: RefCell::default(),
        write_enabled: Cell::new(false),
        busy_polls: Cell::new(0),
        busy_left: Cell::new(0),
        // the counter wraps inside the first wait
        cycles: Cell::new(u32::MAX - POLL_CYCLES / 2),
        protected: Cell::new(false),
        weak: Cell::new(false),
        stuck_after: Cell::new(None),
        last_byte_stays: Cell::new(false),
        quiet: Cell::new(true),
    })
}

impl Chip {
    fn log(&self, event: Event) {
        self.events.borrow_mut().push(event);
    }

    /// The events since the last call.
    fn events(&self) -> Vec<Event> {
        self.events.take()
    }

    fn cell(&self, address: u32) -> u8 {
        self.cells.borrow().get(&address).copied().unwrap_or(0xFF)
    }

    /// The answer to the byte at `index` of the command `sent`.
    fn answer(&self, sent: &[u8], index: usize) -> u8 {
        match (sent[0], index) {
            (0x9F, 1..=3) => self.id[index - 1],
            (0x05, 1) => {
                self.cycles.set(self.cycles.get().wrapping_add(POLL_CYCLES));
                let left = self.busy_left.get();
                self.busy_left.set(left.saturating_sub(1));
                u8::from(left > 0) | u8::from(self.write_enabled.get()) << 1
            }
            (0x03, 4..) => self.cell(address(sent) + index as u32 - 4),
            _ => 0xA5,
        }
    }

    fn execute(&self, sent: &[u8]) {
        match sent[0] {
            0x06 => self.write_enabled.set(!self.protected.get()),
            0x20 | 0xD8 => {
                assert!(self.write_enabled.replace(false) && sent.len() == 4);
                let unit = if sent[0] == 0x20 { 0x1000 } else { 0x1_0000 };
                let start = address(sent) / unit * unit;
                self.cells.borrow_mut().retain(|&at, _| !(start..start + unit).contains(&at));
                self.busy_left.set(self.busy_polls.get());
            }
            0x02 => {
                assert!(self.write_enabled.replace(false));
                let start = address(sent);
                for (at, &byte) in (start..).zip(&sent[4..]) {
                    let at = start / 256 * 256 + at % 256;
                    let held = self.cell(at);
                    let byte = if self.weak.get() { byte | 1 } else { byte };
                    self.cells.borrow_mut().insert(at, held & byte);
                }
                self.busy_left.set(self.busy_polls.get());
            }
            _ => {}
        }
    }
}

fn address(sent: &[u8]) -> u32 {
    u32::from_be_bytes([0, sent[1], sent[2], sent[3]])
}

impl NorBus for Bus {
    fn select(&mut self) {
        assert!(self.sent.borrow().is_empty(), "a command inside a command");
    }

    fn exchange(&mut self, byte: u8) -> Option<u8> {
        if let Some(left) = self.stuck_after.get() {
            self.stuck_after.set(Some(left.checked_sub(1)?));
        }
        self.sent.borrow_mut().push(byte);
        let sent = self.sent.borrow();
        Some(self.answer(&sent, sent.len() - 1))
    }

    fn deselect(&mut self) -> bool {
        let sent = self.sent.take();
        if !sent.is_empty() && self.stuck_after.get() != Some(0) {
            self.execute(&sent);
        }
        self.log(Command(sent));
        !self.last_byte_stays.get()
    }

    fn now_cycles(&self) -> u32 {
        self.cycles.get()
    }

    fn kick(&self) {
        self.log(Kick);
    }
}

impl SharedBus for Bus {
    fn claim(&mut self) {
        self.log(Claim);
    }

    fn release(&mut self) {
        self.log(Release);
    }

    fn is_quiet(&mut self) -> bool {
        self.log(Sample);
        self.quiet.get()
    }
}

fn drive() -> (Drive<Bus>, Bus) {
    let bus = chip(GD25Q64);
    let drive = Drive::open(bus.clone());
    bus.events();
    (drive, bus)
}

fn fpga() -> (FpgaFlash<Bus, Bus>, Bus) {
    let bus = chip(GD25Q64);
    (FpgaFlash::new(bus.clone(), bus.clone()), bus)
}

fn command(bytes: &[u8]) -> Event {
    Command(bytes.to_vec())
}

#[test]
fn a_drive_of_another_type_is_read_when_it_is_large_enough_and_never_written() {
    let refused = Err(FlashFault);
    for (id, read, write) in [
        (GD25Q64, Ok(()), Ok(())),
        ([0xC2, 0x20, 0x17], Ok(()), Ok(())),
        ([0xEF, 0x40, 0x17], Ok(()), refused),
        ([0xEF, 0x40, 0x18], Ok(()), refused),
        ([0xC8, 0x40, 0x16], refused, refused),
        // no size code
        ([0xEF, 0x40, 0x20], refused, refused),
        ([0; 3], refused, refused),
        ([0xFF; 3], refused, refused),
    ] {
        let bus = chip(id);
        bus.cells.borrow_mut().insert(0x7F_FFFF, 0x5A);
        let mut drive = Drive::open(bus.clone());
        assert_eq!(bus.events(), [command(&[0x9F, 0, 0, 0])]);
        assert_eq!(drive.id(), id);
        let mut buf = [0];
        assert_eq!(drive.read(0x7F_FFFF, &mut buf), read, "{id:02X?}");
        assert_eq!(buf[0] == 0x5A, read.is_ok(), "{id:02X?}");
        bus.events();
        assert_eq!(drive.erase_sector(0), write, "{id:02X?}");
        assert_eq!(drive.program_page(0, &[1]), write, "{id:02X?}");
        assert_eq!(bus.events().is_empty(), write.is_err(), "refused before the bus moves");
    }
}

#[test]
fn a_drive_sector_erase_enables_erases_and_polls_with_a_kick_per_busy_poll() {
    let (mut drive, bus) = drive();
    bus.busy_polls.set(2);
    bus.cells.borrow_mut().extend([(0x12_2FFF, 1), (0x12_3000, 2), (0x12_3FFF, 3), (0x12_4000, 4)]);
    assert_eq!(drive.erase_sector(0x12_3000), Ok(()));
    let status = || command(&[0x05, 0]);
    assert_eq!(
        bus.events(),
        [
            command(&[0x06]),
            status(),
            command(&[0x20, 0x12, 0x30, 0x00]),
            status(),
            Kick,
            status(),
            Kick,
            status()
        ]
    );
    assert_eq!(bus.cells.borrow().keys().copied().collect::<Vec<_>>(), [0x12_2FFF, 0x12_4000]);
}

#[test]
fn a_drive_program_sends_the_page_and_reads_it_back() {
    let (mut drive, bus) = drive();
    assert_eq!(drive.program_page(0x7F_FFFD, &[1, 2, 3]), Ok(()));
    assert_eq!(
        bus.events(),
        [
            command(&[0x06]),
            command(&[0x05, 0]),
            command(&[0x02, 0x7F, 0xFF, 0xFD, 1, 2, 3]),
            command(&[0x05, 0]),
            command(&[0x03, 0x7F, 0xFF, 0xFD, 0, 0, 0]),
        ]
    );
    let mut back = [0; 3];
    assert_eq!(drive.read(0x7F_FFFD, &mut back), Ok(()));
    assert_eq!(back, [1, 2, 3]);
    bus.weak.set(true);
    assert_eq!(drive.program_page(0x1000, &[2]), Err(FlashFault), "a bit that did not program");
}

#[test]
fn the_drive_refuses_what_leaves_the_chip_a_sector_or_a_page_before_the_bus_moves() {
    let (mut drive, bus) = drive();
    let mut buf = [0; 2];
    assert_eq!(drive.read(0x7F_FFFF, &mut buf), Err(FlashFault));
    assert_eq!(drive.read(u32::MAX, &mut buf), Err(FlashFault));
    for address in [1, 0x100, 0xFFF, 0x80_0000, 0xFFFF_F000] {
        assert_eq!(drive.erase_sector(address), Err(FlashFault), "{address:#x}");
    }
    for (address, len) in [(0xFF, 2), (1, 256), (0, 257), (0x80_0000, 1), (0xFFFF_FFFF, 1)] {
        assert_eq!(drive.program_page(address, &[0; 257][..len]), Err(FlashFault), "{address:#x}");
    }
    assert_eq!(bus.events(), []);
    assert_eq!(drive.program_page(0x100, &[0; 256]), Ok(()), "a whole page");
}

#[test]
fn a_chip_that_takes_no_write_enable_is_not_written() {
    let (mut drive, bus) = drive();
    bus.protected.set(true);
    assert_eq!(drive.erase_sector(0), Err(FlashFault));
    assert_eq!(drive.program_page(0, &[0]), Err(FlashFault));
    let refused = [command(&[0x06]), command(&[0x05, 0])];
    assert_eq!(bus.events(), [refused.clone(), refused].concat());
}

#[test]
fn a_chip_that_stays_busy_ends_the_wait_at_its_bound() {
    // polls until more than the bound has passed: 3 s for the drive, 6 s for the FPGA flash
    let (mut drive, bus) = drive();
    bus.busy_polls.set(u32::MAX);
    assert_eq!(drive.erase_sector(0), Err(FlashFault));
    let kicks = |bus: &Bus| bus.events().iter().filter(|e| **e == Kick).count() as u32;
    assert_eq!(kicks(&bus), 360_000_000 / POLL_CYCLES + 1);

    let (mut fpga, bus) = fpga();
    bus.busy_polls.set(u32::MAX);
    assert_eq!(fpga.erase_block(0), Err(FlashFault));
    assert_eq!(kicks(&bus), 720_000_000 / POLL_CYCLES + 1);
}

#[test]
fn a_stuck_bus_fails_the_command_moves_no_more_byte_and_the_next_command_starts_again() {
    let (mut drive, bus) = drive();
    let mut buf = [0; 4];
    bus.stuck_after.set(Some(5));
    assert_eq!(drive.read(0, &mut buf), Err(FlashFault));
    assert_eq!(bus.events(), [command(&[0x03, 0, 0, 0, 0])]);
    bus.stuck_after.set(None);
    assert_eq!(drive.read(0, &mut buf), Ok(()));
    bus.last_byte_stays.set(true);
    assert_eq!(drive.read(0, &mut buf), Err(FlashFault));

    let (mut fpga, bus) = fpga();
    bus.stuck_after.set(Some(0));
    assert_eq!(fpga.read_id(), [0xFF; 3], "as with no chip");
    bus.events();
    assert_eq!(fpga.erase_block(0), Err(FlashFault));
    assert!(!bus.events().contains(&command(&[0x06])));
}

#[test]
fn an_fpga_flash_write_samples_the_bus_reads_the_id_and_holds_the_bus_per_operation() {
    let (mut fpga, bus) = fpga();
    let cleared = [Sample, Claim, command(&[0x9F, 0, 0, 0]), Release];
    assert_eq!(fpga.erase_block(0x10_0000), Ok(()));
    let erase = [
        Claim,
        command(&[0x06]),
        command(&[0x05, 0]),
        command(&[0xD8, 0x10, 0, 0]),
        command(&[0x05, 0]),
        Release,
    ];
    assert_eq!(bus.events(), [&cleared[..], &erase].concat());
    assert_eq!(fpga.program_page(0x10_00FE, &[7, 8]), Ok(()));
    let program = [
        Claim,
        command(&[0x06]),
        command(&[0x05, 0]),
        command(&[0x02, 0x10, 0, 0xFE, 7, 8]),
        command(&[0x05, 0]),
        Release,
    ];
    assert_eq!(bus.events(), [&cleared[..], &program].concat());
    let mut back = [0; 2];
    assert_eq!(fpga.read(0x10_00FE, &mut back), Ok(()));
    assert_eq!(back, [7, 8]);
    let read = [Claim, command(&[0x03, 0x10, 0, 0xFE, 0, 0]), Release];
    assert_eq!(bus.events(), [&cleared[..], &read].concat());
}

#[test]
fn an_fpga_flash_read_fails_on_a_stuck_bus_a_driven_bus_and_without_a_chip() {
    let mut buf = [0; 4];
    // stuck from the start, in the ID, in the read command and in its data
    for bytes in [0, 2, 4, 6, 9] {
        let (mut fpga, bus) = fpga();
        bus.stuck_after.set(Some(bytes));
        assert_eq!(fpga.read(0, &mut buf), Err(FlashFault), "stuck after {bytes} bytes");
        bus.stuck_after.set(None);
        assert_eq!(fpga.read(0, &mut buf), Ok(()));
    }
    let (mut fpga, bus) = fpga();
    bus.quiet.set(false);
    assert_eq!(fpga.read(0, &mut buf), Err(FlashFault));
    assert_eq!(bus.events(), [Sample], "a driven bus is left alone");
    for id in [[0; 3], [0xFF; 3]] {
        let bus = chip(id);
        let mut fpga = FpgaFlash::new(bus.clone(), bus.clone());
        assert_eq!(fpga.read(0, &mut buf), Err(FlashFault), "{id:?}");
    }
}

#[test]
fn fpga_flash_reads_going_up_share_one_sample_per_64_kb() {
    let (mut fpga, bus) = fpga();
    let samples = |bus: &Bus| bus.events().iter().filter(|e| **e == Sample).count();
    let mut buf = [0; 1024];
    for address in (0..0x10_0000).step_by(buf.len()) {
        assert_eq!(fpga.read(address, &mut buf), Ok(()));
    }
    assert_eq!(samples(&bus), 16, "1 MB");
    // the same bytes again, a step back and the first read after a write
    assert_eq!(fpga.read(0x1_0000, &mut buf), Ok(()));
    assert_eq!(fpga.read(0x1_0000, &mut buf), Ok(()));
    assert_eq!(fpga.read(0, &mut buf), Ok(()));
    assert_eq!(samples(&bus), 3);
    assert_eq!(fpga.program_page(0, &[0]), Ok(()));
    assert_eq!(fpga.read(1024, &mut buf), Ok(()));
    assert_eq!(samples(&bus), 2);
}

#[test]
fn a_bus_driven_in_mid_backup_fails_the_next_sample_and_every_read_until_it_is_quiet() {
    let (mut fpga, bus) = fpga();
    let mut buf = [0; 1024];
    assert_eq!(fpga.read(0, &mut buf), Ok(()));
    bus.quiet.set(false);
    let fault = (0..0x10_0000).step_by(1024).skip(1).find(|&at| fpga.read(at, &mut buf).is_err());
    assert_eq!(fault, Some(0x1_0000));
    assert_eq!(fpga.read(0x1_0400, &mut buf), Err(FlashFault));
    assert_eq!(fpga.read(0x400, &mut buf), Err(FlashFault), "the old sample clears nothing");
    bus.quiet.set(true);
    assert_eq!(fpga.read(0x1_0000, &mut buf), Ok(()));
}

#[test]
fn an_fpga_flash_write_is_refused_on_a_driven_bus_and_without_a_chip() {
    let (mut fpga, bus) = fpga();
    bus.quiet.set(false);
    assert!(!fpga.is_bus_quiet());
    bus.events();
    assert_eq!(fpga.erase_block(0), Err(FlashFault));
    assert_eq!(fpga.program_page(0, &[0]), Err(FlashFault));
    assert_eq!(bus.events(), [Sample, Sample]);
    for id in [[0; 3], [0xFF; 3]] {
        let bus = chip(id);
        let mut fpga = FpgaFlash::new(bus.clone(), bus.clone());
        assert_eq!(fpga.erase_block(0), Err(FlashFault));
        assert_eq!(fpga.program_page(0, &[0]), Err(FlashFault));
        let refused = [Sample, Claim, command(&[0x9F, 0, 0, 0]), Release];
        assert_eq!(bus.events(), [refused.clone(), refused].concat());
    }
}

#[test]
fn the_fpga_flash_refuses_what_its_map_does_not_allow_before_the_bus_moves() {
    let (mut fpga, bus) = fpga();
    for address in [1, 0x1000, 0x0D_0000, 0x20_0000] {
        assert_eq!(fpga.erase_block(address), Err(FlashFault), "{address:#x}");
    }
    for (address, len) in [(0xFF, 2), (0, 0), (0x0C_0000, 1), (0x0D_0000, 256), (0x20_0000, 1)] {
        assert_eq!(fpga.program_page(address, &[0; 256][..len]), Err(FlashFault), "{address:#x}");
    }
    assert_eq!(bus.events(), []);
}
