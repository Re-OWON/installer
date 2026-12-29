//! The hardware the write engine needs, behind traits, so the same state machine runs on the unit
//! and on flash doubles in the host tests; a test cuts a flash operation by failing `erase` or
//! `program` of a `Memories` double.

use crate::bootwrite::BOOTLOADER_MAX;
use crate::crc::CrcUnit;
use crate::flash::{BootFlash, ReadFault};
use crate::layout::Space;
use crate::protocol::Reason;

/// A flash or chip fault of one memory operation.
pub use crate::flash::FlashFault;

impl From<ReadFault> for super::Refuse {
    fn from(fault: ReadFault) -> Self {
        super::refuse(Reason::FlashFault, fault.address)
    }
}

/// The three memories the loader touches: the internal flash (addresses are bus addresses), the
/// user drive on SPI0 and the FPGA configuration flash on SPI1 (addresses are byte offsets in the
/// chip). The engine passes an address the area table proved in range; a double may still fail.
pub trait Memories {
    /// Read `buf.len()` bytes at `addr` into `buf`. Internal reads are whole words. A bus that is
    /// stuck or driven, or without a chip, is an error, never data.
    fn read(&mut self, space: Space, addr: u32, buf: &mut [u8]) -> Result<(), ReadFault>;
    /// Erase the unit at `addr`: a page of the internal flash, a sector of the drive, a 64 KB block
    /// of the FPGA flash.
    fn erase(&mut self, space: Space, addr: u32) -> Result<(), FlashFault>;
    /// Program `data` at `addr`: one word of the internal flash, up to one page otherwise. `Ok`
    /// means the command was issued without a bus fault; it does NOT verify that the bytes landed,
    /// so the engine reads the validity mark back itself before it reports a WRITE done.
    fn program(&mut self, space: Space, addr: u32, data: &[u8]) -> Result<(), FlashFault>;
}

/// The jedec id, battery, watchdog, SPI1 bus and the layout check the loader reads to decide.
pub trait Environment {
    /// The latest battery reading in mV (`None` = no reading), the loader's own ADC.
    fn battery_reading_mv(&mut self) -> Option<u32>;
    /// Kick the watchdog; called in every wait and before each flash operation.
    fn kick(&mut self);
    /// True when the SPI1 bus is quiet (no FPGA drives it): the path without FPGA registers.
    fn spi1_quiet(&mut self) -> bool;
    /// The device id word of the chip.
    fn chip_id(&mut self) -> u32;
    /// The JEDEC id (manufacturer, type, capacity) of the SPI flash of a space; `[0; 3]` for the
    /// internal flash.
    fn jedec(&mut self, space: Space) -> [u8; 3];
    /// The flash layout is ours (writes allowed): our bootloader marker or the app record is there.
    fn is_ours(&mut self) -> bool;
}

/// The two parts of a bootloader write, borrowed together.
pub trait BootParts {
    /// The internal flash as the bootloader's own modules see it (its writes reach the BOOT area
    /// only) with the chip's one CRC unit, and the RAM that holds a whole new bootloader. The
    /// engine runs every CRC on this unit, one computation at a time.
    fn boot_parts(
        &mut self,
    ) -> (&mut (impl BootFlash + CrcUnit), &mut [u8; BOOTLOADER_MAX as usize]);
}

/// Everything the engine needs in one bound.
pub trait Device: Memories + Environment + BootParts {}
impl<T: Memories + Environment + BootParts> Device for T {}
