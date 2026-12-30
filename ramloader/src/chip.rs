//! The flash and chip hardware behind the RAM loader's write engine on the GD32F303, as one `Chips`
//! struct for the engine's `Memories`, `Environment` and `BootParts` traits: the internal flash
//! (read, page erase, word program, CRC unit), the user drive on SPI0, the FPGA configuration
//! flash on SPI1, the battery ADC and the layout check.
//!
//! `crate::fmc` holds the register steps of the flash controller; this file is its only user.
//! Every internal erase and program first guards the address: `layout::loader_app_writable` for
//! the engine, `bootwrite::loader_boot_writable` for `swap`.

use crate::adc::BatteryAdc;
use crate::clock::{CYCLES_PER_MS, Clock};
use crate::fmc::{BUSY_TIMEOUT_MS, Fmc};
use crate::spi::{FpgaBus, SpiBus};
use gd32f3::gd32f303 as pac;
use ramloader::bootwrite::{BOOT_BUFFER, BOOTLOADER_MAX, loader_boot_writable};
use ramloader::crc::CrcUnit;
use ramloader::engine::{BootParts, Environment, Memories};
use ramloader::flash::{BootFlash, FlashFault, ReadFault};
use ramloader::formats;
use ramloader::layout::{self, Space};
use ramloader::spi_flash::{Drive, FpgaFlash};

/// Chip identifier reported in HELLO: the DBGMCU IDCODE register.
const DBGMCU_IDCODE: *const u32 = 0xE004_2000 as *const u32;

/// `BUSY_TIMEOUT_MS` in cycles of the core clock.
const BUSY_TIMEOUT_CYCLES: u32 = BUSY_TIMEOUT_MS * CYCLES_PER_MS;

/// The RAM for a whole new bootloader.
type BootBuffer = [u8; BOOTLOADER_MAX as usize];

/// The internal flash and the GD32 CRC unit: a `BootFlash` and `CrcUnit` so the loader's
/// `formats::is_ours`, `crc::Crc` and `swap` run over it (its erase and program
/// reach the bootloader only), plus the page erase and word program of the app region the engine
/// drives through `Memories`.
pub struct Internal {
    fmc: Fmc,
    crc: pac::CRC,
    clock: Clock,
}

impl Internal {
    pub fn new(fmc: pac::FMC, crc: pac::CRC, rcu: &pac::RCU, clock: Clock) -> Self {
        rcu.ahben.modify(|_, w| w.crcen().set_bit());
        // Reset the CRC unit: its CTL reset bit clears the data register to all ones, the state a
        // fresh CRC pass expects (there is no RCU reset line for it).
        crc.ctl.write(|w| w.rst().set_bit());
        Internal { fmc: Fmc::new(fmc), crc, clock }
    }

    /// Wait for the FMC operation, kicking the watchdog on every poll, then lock again and report
    /// the result. A page erase takes up to 800 ms; the time-out only bounds an FMC that never
    /// finishes.
    fn finish(&mut self) -> Result<(), FlashFault> {
        let start = self.clock.now_cycles();
        let mut status = self.fmc.status();
        while status.busy() && self.clock.now_cycles().wrapping_sub(start) < BUSY_TIMEOUT_CYCLES {
            self.clock.kick();
            status = self.fmc.status();
        }
        self.fmc.close();
        if status.busy() || status.failed() {
            return Err(FlashFault);
        }
        Ok(())
    }

    /// Erase the page at `page` if `writable` allows it. The two guards are
    /// `layout::loader_app_writable` (the engine) and `loader_boot_writable` (`swap`).
    fn erase_guarded(&mut self, page: u32, writable: fn(u32) -> bool) -> Result<(), FlashFault> {
        if !writable(page) {
            return Err(FlashFault);
        }
        self.clock.kick();
        self.fmc.open();
        self.fmc.start_erase(page);
        self.finish()
    }

    /// Program one erased word at `address` if `writable` allows it.
    fn program_guarded(
        &mut self,
        address: u32,
        word: u32,
        writable: fn(u32) -> bool,
    ) -> Result<(), FlashFault> {
        if !writable(address) {
            return Err(FlashFault);
        }
        self.fmc.open();
        // SAFETY: a word start in flash that the loader may change, checked by `writable` above.
        unsafe { self.fmc.program(address, word) };
        self.finish()
    }

    /// Copy `buf.len()` bytes from the flash at `address` (whole words; the engine reads internal
    /// ranges word-rounded).
    fn read_words(&self, address: u32, buf: &mut [u8]) {
        for (index, chunk) in buf.chunks_mut(4).enumerate() {
            let word = self.word(address + index as u32 * 4).to_le_bytes();
            chunk.copy_from_slice(&word[..chunk.len()]);
        }
    }
}

impl BootFlash for Internal {
    fn word(&self, address: u32) -> u32 {
        // SAFETY: a `readable` address by the trait's contract; the engine's area map allows only
        // mapped flash and the option/info block, all aligned.
        unsafe { core::ptr::read_volatile(address as *const u32) }
    }

    fn erase(&mut self, page: u32) -> Result<(), FlashFault> {
        self.erase_guarded(page, loader_boot_writable)
    }

    fn program(&mut self, address: u32, word: u32) -> Result<(), FlashFault> {
        self.program_guarded(address, word, loader_boot_writable)
    }

    fn kick(&mut self) {
        self.clock.kick();
    }
}

impl CrcUnit for Internal {
    fn crc_reset(&mut self) {
        self.crc.ctl.write(|w| w.rst().set_bit());
    }

    fn crc_word(&mut self, word: u32) {
        // SAFETY: any word is valid input to the CRC data register.
        self.crc.data.write(|w| unsafe { w.bits(word) });
    }

    fn crc_state(&self) -> u32 {
        self.crc.data.read().bits()
    }
}

/// Every memory and sensor the engine reaches, behind the three engine traits. The drive and the
/// ADC are `Option`: a missing chip answers `FlashFault` or no battery reading, never a panic.
pub struct Chips<'a> {
    internal: Internal,
    drive: Result<Drive<SpiBus>, [u8; 3]>,
    fpga: FpgaFlash<SpiBus, FpgaBus>,
    adc: Option<BatteryAdc>,
    clock: Clock,
    boot_buffer: &'a mut BootBuffer,
}

impl<'a> Chips<'a> {
    /// Called once: it takes the RAM of `BOOT_BUFFER`.
    pub fn new(
        internal: Internal,
        drive: Result<Drive<SpiBus>, [u8; 3]>,
        fpga: FpgaFlash<SpiBus, FpgaBus>,
        adc: Option<BatteryAdc>,
        clock: Clock,
    ) -> Chips<'a> {
        Chips {
            internal,
            drive,
            fpga,
            adc,
            clock,
            // SAFETY: RAM between the loader's image and its working memory (compile-time assert
            // beside `BOOT_BUFFER`), so no section of the loader lies in it. `internal` holds the
            // one FMC peripheral, so this runs once and the borrow is the only one. Any byte is a
            // valid `u8`, and only what a BOOT stream stored is used.
            boot_buffer: unsafe { &mut *(BOOT_BUFFER.start as *mut BootBuffer) },
        }
    }
}

impl Memories for Chips<'_> {
    fn read(&mut self, space: Space, addr: u32, buf: &mut [u8]) -> Result<(), ReadFault> {
        let result = match space {
            Space::Internal => {
                self.internal.read_words(addr, buf);
                Ok(())
            }
            Space::Spi0 => {
                self.drive.as_mut().map_err(|_| FlashFault).and_then(|d| d.read(addr, buf))
            }
            Space::Spi1 => self.fpga.read(addr, buf),
        };
        result.map_err(|FlashFault| ReadFault { address: addr })
    }

    fn erase(&mut self, space: Space, addr: u32) -> Result<(), FlashFault> {
        match space {
            Space::Internal => self.internal.erase_guarded(addr, layout::loader_app_writable),
            Space::Spi0 => self.drive.as_mut().map_err(|_| FlashFault)?.erase_sector(addr),
            Space::Spi1 => self.fpga.erase_block(addr),
        }
    }

    fn program(&mut self, space: Space, addr: u32, data: &[u8]) -> Result<(), FlashFault> {
        match space {
            Space::Internal => {
                // The engine programs the internal flash one word at a time.
                if data.len() != 4 {
                    return Err(FlashFault);
                }
                let word = u32::from_le_bytes([data[0], data[1], data[2], data[3]]);
                self.internal.program_guarded(addr, word, layout::loader_app_writable)
            }
            Space::Spi0 => self.drive.as_mut().map_err(|_| FlashFault)?.program_page(addr, data),
            Space::Spi1 => self.fpga.program_page(addr, data),
        }
    }
}

impl BootParts for Chips<'_> {
    fn boot_parts(&mut self) -> (&mut (impl BootFlash + CrcUnit), &mut BootBuffer) {
        (&mut self.internal, self.boot_buffer)
    }
}

impl Environment for Chips<'_> {
    fn battery_reading_mv(&mut self) -> Option<u32> {
        // A failed reading counts as no reading (too low); `battery` owns the floor.
        self.adc.as_ref().and_then(BatteryAdc::reading_mv)
    }

    fn kick(&mut self) {
        self.clock.kick();
    }

    fn spi1_quiet(&mut self) -> bool {
        self.fpga.is_bus_quiet()
    }

    fn chip_id(&mut self) -> u32 {
        // SAFETY: the DBGMCU IDCODE register is always readable.
        unsafe { DBGMCU_IDCODE.read_volatile() }
    }

    #[inline(never)] // its bus code would enlarge the stack frame of every request
    fn jedec(&mut self, space: Space) -> [u8; 3] {
        match space {
            Space::Internal => [0; 3],
            Space::Spi0 => self.drive.as_ref().map_or_else(|id| *id, Drive::id),
            Space::Spi1 => self.fpga.read_id(),
        }
    }

    fn is_ours(&mut self) -> bool {
        formats::is_ours(&self.internal)
    }
}
