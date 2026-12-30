//! The unit of the engine: the flash double of its tests, every change of which goes to the files
//! before the engine goes on, so the program can be stopped at any time.

use crate::files::ChipFiles;
use crate::settings::{ImageBytes, Settings};
use ramloader::bootwrite::BOOTLOADER_MAX;
use ramloader::crc::{self, CrcUnit, SoftUnit};
use ramloader::engine::double::{Fake, Op, OpKind};
use ramloader::engine::{BootParts, Environment, FlashFault, LoaderImage, Memories};
use ramloader::flash::{BootFlash, ReadFault};
use ramloader::layout::{FLASH_BASE, PAGE, Space};
use std::cell::Cell;
use std::path::Path;
use std::rc::Rc;

/// The chips and the CRC unit.
struct Chips {
    fake: Fake,
    files: ChipFiles,
    /// Entries of the log of `fake` that are in the files.
    stored: usize,
    file_fault: Option<String>,
    /// The cut of the settings has happened.
    power_gone: Rc<Cell<bool>>,
    /// What was erased and programmed since the last report; neighbours are one entry.
    changes: Vec<Op>,
    /// From this operation of `fake` on, each one is a flash fault.
    fault_at: Option<usize>,
    /// The page of the internal flash that takes nothing.
    page_fault: Option<u32>,
    /// The state of the CRC unit after the read-only bytes of the loader image.
    image_state: u32,
    image: ImageBytes,
}

pub struct HostUnit {
    chips: Chips,
    /// The RAM for a new bootloader.
    boot_ram: Box<[u8; BOOTLOADER_MAX as usize]>,
}

impl Chips {
    fn note(&mut self, op: Op) {
        match self.changes.last_mut() {
            Some(last)
                if (last.kind, last.space, last.addr + last.len)
                    == (op.kind, op.space, op.addr) =>
            {
                last.len += op.len;
            }
            _ => self.changes.push(op),
        }
    }

    /// Whether the settings ask for a flash fault at `addr` now. It stays: the engine tries a page
    /// again.
    fn faulty(&self, space: Space, addr: u32) -> bool {
        let of_the_page = space == Space::Internal && self.page_fault == Some(addr & !(PAGE - 1));
        of_the_page || self.fault_at.is_some_and(|at| at <= self.fake.ops.len())
    }

    /// Puts what the engine changed into the files. Without the file write it is a flash fault, so
    /// no reply says that something is stored that is not.
    fn store(&mut self, done: Result<(), FlashFault>) -> Result<(), FlashFault> {
        while let Some(op) = self.fake.ops.get(self.stored).copied() {
            self.stored += 1;
            self.note(op);
            let mut bytes = vec![0; op.len as usize];
            let written = Memories::read(&mut self.fake, op.space, op.addr, &mut bytes)
                .map_err(|fault| format!("{fault:?}"))
                .and_then(|()| self.files.write(op.space, op.addr, &bytes));
            if let Err(fault) = written {
                self.file_fault.get_or_insert(fault);
            }
        }
        let cut = self.fake.cut.is_some_and(|(at, _)| at < self.stored);
        self.power_gone.set(self.power_gone.get() || cut);
        if self.file_fault.is_some() { Err(FlashFault) } else { done }
    }
}

impl HostUnit {
    pub fn open(dir: &Path, image: LoaderImage) -> Result<HostUnit, String> {
        let mut fake = Fake::new();
        fake.set_up_erased(FLASH_BASE);
        let files = ChipFiles::open(dir, |space, start, content| {
            for (page, bytes) in (start..).step_by(PAGE as usize).zip(content.chunks(PAGE as usize))
            {
                // the double reads an absent byte as erased
                if bytes.iter().any(|&byte| byte != 0xFF) {
                    fake.set_up_bytes(space, page, bytes).map_err(|fault| format!("{fault:?}"))?;
                }
            }
            Ok(())
        })?;
        fake.ops.clear();
        let mut crc_unit = SoftUnit::new();
        crc::of_bytes(&mut crc_unit, image.read_only);
        let chips = Chips {
            fake,
            files,
            stored: 0,
            file_fault: None,
            power_gone: Rc::default(),
            changes: Vec::new(),
            fault_at: None,
            page_fault: None,
            image_state: crc_unit.crc_state(),
            image: ImageBytes::Intact,
        };
        Ok(HostUnit { chips, boot_ram: Box::new([0; BOOTLOADER_MAX as usize]) })
    }

    pub fn apply(&mut self, settings: &Settings) {
        self.chips.fake.battery_mv = settings.battery_mv;
        self.chips.fake.chip_id = settings.chip_id;
        self.chips.image = settings.image;
        self.chips.page_fault = settings.page_fault;
        let done = self.chips.fake.ops.len();
        let cut = settings.cut.filter(|cut| done <= cut.operation);
        self.chips.fake.cut = cut.map(|cut| (cut.operation, cut.torn));
    }

    /// The flash fails from an operation on, counted from now.
    pub fn plan_fault(&mut self, fault: Option<usize>) {
        let done = self.chips.fake.ops.len();
        self.chips.fault_at = fault.map(|operation| done + operation);
    }

    /// What the flash did since the last call: `erase` or `program`, the space, address, length.
    pub fn take_changes(&mut self) -> impl Iterator<Item = String> + use<'_> {
        self.chips.changes.drain(..).map(|op| {
            let kind = match op.kind {
                OpKind::Erase => "erase",
                OpKind::Program => "program",
            };
            let space = match op.space {
                Space::Internal => "internal",
                Space::Spi0 => "drive",
                Space::Spi1 => "fpga",
            };
            format!("{kind} {space} {:#x} {}", op.addr, op.len)
        })
    }

    /// Whether the power went. It is shared, so it can be asked while a reply borrows the engine.
    pub fn power_gone(&self) -> Rc<Cell<bool>> {
        Rc::clone(&self.chips.power_gone)
    }

    pub fn check_files(&mut self) -> Result<(), String> {
        self.chips.file_fault.take().map_or(Ok(()), Err)
    }
}

impl BootFlash for Chips {
    fn word(&self, address: u32) -> u32 {
        self.fake.word(address)
    }
    fn erase(&mut self, page: u32) -> Result<(), FlashFault> {
        if self.faulty(Space::Internal, page) {
            return Err(FlashFault);
        }
        let done = BootFlash::erase(&mut *self.fake, page);
        self.store(done)
    }
    fn program(&mut self, address: u32, word: u32) -> Result<(), FlashFault> {
        if self.faulty(Space::Internal, address) {
            return Err(FlashFault);
        }
        let done = BootFlash::program(&mut *self.fake, address, word);
        self.store(done)
    }
    fn kick(&mut self) {}
}

/// The CRC unit of the double. For the bytes of the loader image it answers wrong while the
/// settings call them changed.
impl CrcUnit for Chips {
    fn crc_reset(&mut self) {
        self.fake.crc_reset();
    }
    fn crc_word(&mut self, word: u32) {
        self.fake.crc_word(word);
    }
    fn crc_state(&self) -> u32 {
        let state = self.fake.crc_state();
        let changed = self.image == ImageBytes::Changed && state == self.image_state;
        if changed { !state } else { state }
    }
}

impl Memories for HostUnit {
    /// The content of the files is the content of the double (`Chips::store`); the double holds
    /// its bytes one by one, which is slow for a whole chip.
    fn read(&mut self, space: Space, addr: u32, buf: &mut [u8]) -> Result<(), ReadFault> {
        match self.chips.files.read(space, addr, buf.len()) {
            Some(bytes) => buf.copy_from_slice(bytes),
            None => self.chips.fake.read(space, addr, buf)?,
        }
        Ok(())
    }
    fn erase(&mut self, space: Space, addr: u32) -> Result<(), FlashFault> {
        if self.chips.faulty(space, addr) {
            return Err(FlashFault);
        }
        let done = Memories::erase(&mut self.chips.fake, space, addr);
        self.chips.store(done)
    }
    fn program(&mut self, space: Space, addr: u32, data: &[u8]) -> Result<(), FlashFault> {
        if self.chips.faulty(space, addr) {
            return Err(FlashFault);
        }
        let done = Memories::program(&mut self.chips.fake, space, addr, data);
        self.chips.store(done)
    }
}

impl BootParts for HostUnit {
    fn boot_parts(
        &mut self,
    ) -> (&mut (impl BootFlash + CrcUnit), &mut [u8; BOOTLOADER_MAX as usize]) {
        (&mut self.chips, &mut self.boot_ram)
    }
}

impl Environment for HostUnit {
    fn battery_reading_mv(&mut self) -> Option<u32> {
        self.chips.fake.battery_reading_mv()
    }
    fn kick(&mut self) {}
    fn spi1_quiet(&mut self) -> bool {
        self.chips.fake.spi1_quiet()
    }
    fn chip_id(&mut self) -> u32 {
        self.chips.fake.chip_id()
    }
    fn jedec(&mut self, space: Space) -> [u8; 3] {
        self.chips.fake.jedec(space)
    }
    fn is_ours(&mut self) -> bool {
        self.chips.fake.is_ours()
    }
}
