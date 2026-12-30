//! A flash double for the host tests of the write engine: byte-addressed internal, drive (SPI0)
//! and FPGA (SPI1) memories that answer the `Memories`, `Environment` and `BootParts` traits, an
//! ordered log of every erase and program (so a test can cut a write after any entry), the CRC
//! unit of the GD32 as `crc` drives it, the address guards of the chip as asserts, and switches
//! to inject the faults a test needs (a battery reading, the chip id, the bus, the JEDEC ids, the
//! ownership mark, an erase that always fails at one address, a program that corrupts).

extern crate std;

use super::{BootParts, Environment, FlashFault, LoaderImage, Memories};
use crate::bootwrite::{BOOTLOADER_MAX, loader_boot_writable};
use crate::crc::CrcUnit;
use crate::flash::{BootFlash, ReadFault};
use crate::formats;
use crate::fpga_image;
use crate::layout::{self, Space};
use crate::spi_flash::chip_reads;
use std::boxed::Box;
use std::collections::BTreeMap;
use std::ops::{Deref, DerefMut, Range};
use std::vec::Vec;

/// The block of the first configuration frame: 4 bytes of command and the 488 data bytes. Its
/// CRC-16 follows.
pub const FIRST_FRAME: Range<usize> = 0x128..0x314;

/// The CRC-16 the FPGA expects behind the first frame of `image`: polynomial 0x8005, start value
/// 0, the high bit first.
pub fn first_frame_crc(image: &[u8]) -> [u8; 2] {
    let mut crc = 0u16;
    for byte in &image[FIRST_FRAME] {
        crc ^= u16::from(*byte) << 8;
        for _ in 0..8 {
            crc = if crc & 0x8000 != 0 { crc << 1 ^ 0x8005 } else { crc << 1 };
        }
    }
    crc.to_be_bytes()
}

/// An erase or a program the engine asked the flash to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpKind {
    Erase,
    Program,
}

/// How far an erase or a program got before the power went: nothing of it (`Before`), its first
/// half (`Half`, a half-erased or half-programmed unit) or the whole of it and then the power went
/// (`After`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Torn {
    Before,
    Half,
    After,
}

/// One logged flash operation: what, where and how long (a test can cut after each one).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Op {
    pub kind: OpKind,
    pub space: Space,
    pub addr: u32,
    pub len: u32,
}

/// The three memories as sparse maps (an absent byte reads as erased, `0xFF`), the op log, the
/// CRC unit and the environment switches a test sets.
#[derive(Clone)]
pub struct Flash {
    internal: BTreeMap<u32, u8>,
    drive: BTreeMap<u32, u8>,
    spi1: BTreeMap<u32, u8>,
    pub ops: Vec<Op>,
    /// The data register of the CRC unit as `crc` drives it.
    crc_state: u32,
    pub battery_mv: Option<u32>,
    pub chip_id: u32,
    pub spi1_quiet: bool,
    pub jedec_drive: [u8; 3],
    pub jedec_fpga: [u8; 3],
    /// ID reads of the FPGA flash: each one drives its bus.
    pub fpga_id_reads: u32,
    /// How often `is_ours` was asked of the chip (the engine must read it once per session).
    pub ours_calls: u32,
    /// Calls to `erase` (failed tries included), to prove the retry count.
    pub erase_calls: u32,
    /// Calls to `program`, as `erase_calls`.
    pub program_calls: u32,
    /// An erase at this address always fails (a flash fault).
    pub fail_erase_addr: Option<u32>,
    /// A program at this address always fails and stores nothing (a flash fault the chip reports).
    pub fail_program_addr: Option<u32>,
    /// A read of this space that covers this address fails (a stuck or driven bus).
    pub fail_read: Option<(Space, u32)>,
    /// A program stores the bit-inverse, so a read-back never matches (a flash fault).
    pub corrupt_program: bool,
    /// A program whose start address is this one stores the bit-inverse (a flash fault at one spot,
    /// e.g. the validity mark alone), so only that write fails its read-back.
    pub corrupt_addr: Option<u32>,
    /// An erase of the first address also clears the byte at the second one, in another page (a
    /// flash fault that the read-back of the erased page does not see).
    pub disturb: Option<(u32, u32)>,
    /// The power goes at this operation of the log (0-based, counted over the erases and programs
    /// that run), torn the given way; afterwards every operation fails (`dead`).
    pub cut: Option<(usize, Torn)>,
    dead: bool,
}

/// The device double: the flash and environment, and beside them the RAM for a new bootloader, so
/// the engine can borrow both at once. A test reaches the fields of `Flash` through it.
pub struct Fake {
    flash: Flash,
    image: Box<[u8; BOOTLOADER_MAX as usize]>,
}

impl Deref for Fake {
    type Target = Flash;
    fn deref(&self) -> &Flash {
        &self.flash
    }
}

impl DerefMut for Fake {
    fn deref_mut(&mut self) -> &mut Flash {
        &mut self.flash
    }
}

impl Flash {
    fn new() -> Flash {
        Flash {
            internal: BTreeMap::new(),
            drive: BTreeMap::new(),
            spi1: BTreeMap::new(),
            ops: Vec::new(),
            crc_state: u32::MAX,
            battery_mv: Some(4000),
            chip_id: 0x1234_5678,
            spi1_quiet: true,
            jedec_drive: [0xC8, 0x40, 0x17],
            jedec_fpga: [0xC8, 0x40, 0x15],
            fpga_id_reads: 0,
            ours_calls: 0,
            erase_calls: 0,
            program_calls: 0,
            fail_erase_addr: None,
            fail_program_addr: None,
            fail_read: None,
            corrupt_program: false,
            corrupt_addr: None,
            disturb: None,
            cut: None,
            dead: false,
        }
    }

    fn map(&mut self, space: Space) -> &mut BTreeMap<u32, u8> {
        match space {
            Space::Internal => &mut self.internal,
            Space::Spi0 => &mut self.drive,
            Space::Spi1 => &mut self.spi1,
        }
    }

    /// Log an operation and tell how far it gets before the power fails. `Err` = the power is
    /// already gone (a later try of the same unit, or a later unit): it does nothing and fails.
    fn begin_op(&mut self, op: Op) -> Result<Option<Torn>, ()> {
        if self.dead {
            return Err(());
        }
        self.ops.push(op);
        match self.cut {
            Some((at, torn)) if at == self.ops.len() - 1 => {
                self.dead = true;
                Ok(Some(torn))
            }
            _ => Ok(None),
        }
    }

    fn erase_unit(&mut self, space: Space, addr: u32, unit: u32) -> Result<(), FlashFault> {
        self.erase_calls += 1;
        if self.fail_erase_addr == Some(addr) {
            return Err(FlashFault);
        }
        let torn = self
            .begin_op(Op { kind: OpKind::Erase, space, addr, len: unit })
            .map_err(|()| FlashFault)?;
        // a cut leaves the unit before, half or wholly erased; everything after it stays programmed
        let count = match torn {
            Some(Torn::Before) => 0,
            Some(Torn::Half) => unit / 2,
            _ => unit,
        };
        let map = self.map(space);
        for a in addr..addr + count {
            map.remove(&a);
        }
        if let Some((_, other)) = self.disturb.filter(|(erased, _)| *erased == addr) {
            self.internal.insert(other, 0);
        }
        if torn.is_some() { Err(FlashFault) } else { Ok(()) }
    }

    fn program_bytes(&mut self, space: Space, addr: u32, data: &[u8]) -> Result<(), FlashFault> {
        self.program_calls += 1;
        if self.fail_program_addr == Some(addr) {
            return Err(FlashFault);
        }
        let corrupt = self.corrupt_program || self.corrupt_addr == Some(addr);
        let torn = self
            .begin_op(Op { kind: OpKind::Program, space, addr, len: data.len() as u32 })
            .map_err(|()| FlashFault)?;
        // a cut writes nothing, the first half of the bytes, or all of them before the power goes
        let count = match torn {
            Some(Torn::Before) => 0,
            Some(Torn::Half) => data.len() / 2,
            _ => data.len(),
        };
        let map = self.map(space);
        for (i, &b) in data[..count].iter().enumerate() {
            let at = addr + i as u32;
            let old = map.get(&at).copied().unwrap_or(0xFF);
            // NOR flash: a program only clears bits (old AND new); a corrupt program inverts first.
            let new = if corrupt { b ^ 0xFF } else { b };
            map.insert(at, old & new);
        }
        if torn.is_some() { Err(FlashFault) } else { Ok(()) }
    }
}

impl Fake {
    /// A chip ready for a write: a good battery, a live chip and bus, known JEDEC ids and a page 0
    /// with the marker of our bootloader and vectors that start one (entry of mcu/boot/link.x).
    /// Whether the layout is ours is read from this flash by `formats::is_ours`.
    pub fn new() -> Fake {
        let mut flash = Flash::new();
        let [marker, marker_end] = formats::BOOT_MARKER;
        let marker_at = formats::BOOT_MARKER_AT - layout::FLASH_BASE;
        let vectors = [(0, layout::RAM_END), (4, layout::FLASH_BASE + 0x145)];
        for (at, word) in
            vectors.into_iter().chain([(marker_at, marker), (marker_at + 4, marker_end)])
        {
            let bytes = u32::to_le_bytes(word);
            flash.internal.extend((layout::FLASH_BASE + at..).zip(bytes));
        }
        Fake { flash, image: Box::new([0; BOOTLOADER_MAX as usize]) }
    }

    /// After a power cut the loader's RAM is gone but the flash keeps exactly what landed: a fresh
    /// double over the same three memories, with the op log, the cut, the faults and the CRC
    /// unit cleared for the next run and the environment switches kept (it is the same unit, same
    /// battery).
    pub fn persisted(&self) -> Fake {
        let old = self.flash.clone();
        let flash = Flash {
            internal: old.internal,
            drive: old.drive,
            spi1: old.spi1,
            battery_mv: old.battery_mv,
            chip_id: old.chip_id,
            spi1_quiet: old.spi1_quiet,
            jedec_drive: old.jedec_drive,
            jedec_fpga: old.jedec_fpga,
            ..Flash::new()
        };
        Fake { flash, ..Fake::new() }
    }

    /// A test's set-up, no write of the engine: the internal page at `page` is erased, whatever
    /// the guards of the chip say.
    pub fn set_up_erased(&mut self, page: u32) {
        self.flash.erase_unit(Space::Internal, page, layout::PAGE).unwrap();
    }

    /// A test's set-up, no write of the engine: bytes programmed anywhere, of any length.
    pub fn set_up_bytes(&mut self, space: Space, addr: u32, data: &[u8]) -> Result<(), FlashFault> {
        self.flash.program_bytes(space, addr, data)
    }

    /// The APP record judged by the reader `formats::valid_app` (not a
    /// copy): `Some((len, crc))` only when the flash holds exactly one whole, CRC-matching image.
    pub fn app_valid(&self) -> Option<(u32, u32)> {
        formats::valid_app(&mut self.flash.clone())
    }

    /// The app and everything behind it in the internal flash, the drive and the FPGA flash hold
    /// the same bytes as in `other`.
    pub fn same_outside_the_bootloader(&self, other: &Fake) -> bool {
        let behind = layout::APP_BASE..;
        self.internal.range(behind.clone()).eq(other.internal.range(behind))
            && self.drive == other.drive
            && self.spi1 == other.spi1
    }

    /// Slot A as the FPGA takes it up to its first frame: the header of an own image and a first
    /// frame with a right CRC.
    pub fn fpga_first_frame_is_whole(&self) -> bool {
        let byte = |at: usize| self.spi1.get(&(at as u32)).copied().unwrap_or(0xFF);
        let start: Vec<u8> = (0..FIRST_FRAME.end + 2).map(byte).collect();
        start.first_chunk().is_some_and(fpga_image::is_own_image)
            && start[FIRST_FRAME.end..] == first_frame_crc(&start)
    }
}

impl Memories for Fake {
    fn read(&mut self, space: Space, addr: u32, buf: &mut [u8]) -> Result<(), ReadFault> {
        let covered = addr..addr + buf.len() as u32;
        if space == Space::Spi0 && !chip_reads(space, self.jedec_drive) {
            return Err(ReadFault { address: addr }); // spi_flash.rs `Drive::read`
        }
        if self.fail_read.is_some_and(|(bad, at)| bad == space && covered.contains(&at)) {
            return Err(ReadFault { address: addr });
        }
        let map = self.map(space);
        for (i, slot) in buf.iter_mut().enumerate() {
            *slot = map.get(&(addr + i as u32)).copied().unwrap_or(0xFF);
        }
        Ok(())
    }

    /// The chip refuses an erase its guards do not allow; the engine must never ask for one.
    fn erase(&mut self, space: Space, addr: u32) -> Result<(), FlashFault> {
        let (allowed, unit) = match space {
            Space::Internal => (layout::loader_app_writable(addr), layout::PAGE),
            Space::Spi0 => (
                addr.is_multiple_of(layout::DRIVE_SECTOR) && addr < layout::DRIVE_BYTES,
                layout::DRIVE_SECTOR,
            ),
            Space::Spi1 => (fpga_image::erase_ok(addr), fpga_image::BLOCK),
        };
        assert!(allowed, "erase of {space:?} at {addr:#x}");
        self.flash.erase_unit(space, addr, unit)
    }

    /// As `erase`: a word of the app region, or bytes inside one page of a SPI flash.
    fn program(&mut self, space: Space, addr: u32, data: &[u8]) -> Result<(), FlashFault> {
        let len = data.len() as u32;
        let allowed = match space {
            Space::Internal => len == 4 && layout::loader_app_writable(addr),
            Space::Spi0 => {
                let page = layout::PROGRAM_PAGE;
                len > 0 && addr % page + len <= page && addr + len <= layout::DRIVE_BYTES
            }
            Space::Spi1 => {
                fpga_image::program_ok(addr, len) || fpga_image::is_jump_record(addr, data)
            }
        };
        assert!(allowed, "program of {space:?} at {addr:#x}, {len} bytes");
        self.flash.program_bytes(space, addr, data)
    }
}

impl BootParts for Fake {
    fn boot_parts(
        &mut self,
    ) -> (&mut (impl BootFlash + CrcUnit), &mut [u8; BOOTLOADER_MAX as usize]) {
        (&mut self.flash, &mut self.image)
    }
}

impl Environment for Fake {
    fn battery_reading_mv(&mut self) -> Option<u32> {
        self.battery_mv
    }

    fn kick(&mut self) {}

    fn spi1_quiet(&mut self) -> bool {
        self.spi1_quiet
    }

    fn chip_id(&mut self) -> u32 {
        self.chip_id
    }

    fn jedec(&mut self, space: Space) -> [u8; 3] {
        match space {
            Space::Spi0 => self.jedec_drive,
            Space::Spi1 => {
                self.fpga_id_reads += 1;
                self.jedec_fpga
            }
            Space::Internal => [0; 3],
        }
    }

    fn is_ours(&mut self) -> bool {
        self.ours_calls += 1;
        formats::is_ours(&self.flash)
    }
}

/// The loader image of the tests: 8 bytes of `.data` behind 64 read-only ones.
pub const LOADER_IMAGE: LoaderImage = LoaderImage { length: 72, read_only: &LOADER_BYTES };
const LOADER_BYTES: [u8; 64] = {
    let mut bytes = [0xA5; 64];
    bytes[28] = 0x01;
    bytes
};

/// zlib CRC-32 running state (reflected 0xEDB88320), computed a second way than `crc` on the unit;
/// `state` starts at `u32::MAX` and the finished CRC is `!state`.
fn zlib_feed(mut state: u32, bytes: &[u8]) -> u32 {
    for &byte in bytes {
        state ^= u32::from(byte);
        for _ in 0..8 {
            state = (state >> 1) ^ (0xEDB8_8320 & (state & 1).wrapping_neg());
        }
    }
    state
}

/// zlib CRC-32 of a byte slice (what the host states as the total CRC of a stream).
pub fn zlib(bytes: &[u8]) -> u32 {
    !zlib_feed(u32::MAX, bytes)
}

/// The GD32 CRC unit's table (polynomial 0x04C11DB7, highest bit first, eight bits per step), the
/// unreflected form `crc` drives.
const CRC_UNIT: [u32; 256] = {
    let mut table = [0; 256];
    let mut index = 0;
    while index < 256 {
        let (mut crc, mut bit) = ((index as u32) << 24, 0);
        while bit < 8 {
            crc = (crc << 1) ^ if crc >> 31 == 1 { 0x04C1_1DB7 } else { 0 };
            bit += 1;
        }
        table[index] = crc;
        index += 1;
    }
    table
};

/// The internal flash as `BootFlash`: `swap` writes it through the same
/// log, cut and faults as the engine's own writes, and `formats::valid_app` judges the APP
/// record with its own rule. The CRC unit is the GD32's (`crc`): words go in bit-reversed
/// and the state comes out bit-reversed. It is the one the engine's stream CRC runs on, so its
/// reset loses that one.
impl BootFlash for Flash {
    fn word(&self, address: u32) -> u32 {
        let mut bytes = [0xFFu8; 4];
        for (i, slot) in bytes.iter_mut().enumerate() {
            *slot = self.internal.get(&(address + i as u32)).copied().unwrap_or(0xFF);
        }
        u32::from_le_bytes(bytes)
    }
    fn erase(&mut self, page: u32) -> Result<(), FlashFault> {
        assert!(loader_boot_writable(page), "{page:#x}");
        self.erase_unit(Space::Internal, page, layout::PAGE)
    }
    fn program(&mut self, address: u32, word: u32) -> Result<(), FlashFault> {
        assert!(loader_boot_writable(address), "{address:#x}");
        self.program_bytes(Space::Internal, address, &word.to_le_bytes())
    }
    fn kick(&mut self) {}
}

impl CrcUnit for Flash {
    fn crc_reset(&mut self) {
        self.crc_state = u32::MAX;
    }
    fn crc_word(&mut self, word: u32) {
        self.crc_state = (0..4)
            .fold(self.crc_state ^ word, |crc, _| (crc << 8) ^ CRC_UNIT[(crc >> 24) as usize]);
    }
    fn crc_state(&self) -> u32 {
        self.crc_state
    }
}
