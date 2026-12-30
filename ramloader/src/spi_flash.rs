//! The two SPI flash chips and what may be done to them: the user drive on SPI0 and the FPGA
//! configuration flash on SPI1, both over the command core `nor`. Every erase and program is
//! refused here, before any bus access, when its address is outside the rule of the chip.

use crate::flash::FlashFault;
use crate::fpga_image;
use crate::layout::{DRIVE_BYTES, DRIVE_SECTOR, PROGRAM_PAGE, Space};
use crate::nor::{Erase, Nor, NorBus};
use core::ops::Range;

#[cfg(test)]
mod tests;

/// The drive chips the loader writes, both 8 MB with 4 KB sectors: Macronix MX25L64 and GigaDevice
/// GD25Q64. Any other chip is read at most (`chip_reads`).
const DRIVE_IDS: [[u8; 3]; 2] = [[0xC2, 0x20, 0x17], [0xC8, 0x40, 0x17]];

/// Whether the ID names a size of `bytes` or more. The third byte of an ID is the size as a power
/// of two; one that is no such code (0x20 and above) counts as a small chip, because an address
/// behind the end of a chip wraps to its start. A bus without a chip (all zeros, all ones) is none.
fn names_room_for(id: [u8; 3], bytes: u32) -> bool {
    1u32.checked_shl(u32::from(id[2])).is_some_and(|size| size >= bytes)
}

/// Whether the loader may write to the chip with this ID: it holds everything the area table puts
/// into `space`, and the drive is one of `DRIVE_IDS`.
pub fn chip_fits(space: Space, id: [u8; 3]) -> bool {
    match space {
        Space::Internal => true,
        Space::Spi0 => DRIVE_IDS.contains(&id),
        Space::Spi1 => names_room_for(id, fpga_image::SPI1_SIZE),
    }
}

/// Whether the loader reads the chip with this ID. The plain read command is the same for every
/// maker, so a drive of another type is read when it holds the drive area.
pub fn chip_reads(space: Space, id: [u8; 3]) -> bool {
    match space {
        Space::Internal => true,
        Space::Spi0 => names_room_for(id, DRIVE_BYTES),
        Space::Spi1 => chip_answers(id),
    }
}

/// Whether a chip answered with this ID: a bus without one reads all zeros or all ones.
fn chip_answers(id: [u8; 3]) -> bool {
    id != [0; 3] && id != [0xFF; 3]
}

/// Longest wait for the drive: 3 s at 120 MHz (sector erase at most 300 ms, page program 5 ms).
const DRIVE_BUSY_CYCLES: u32 = 360_000_000;
/// Longest wait for the FPGA flash: 6 s at 120 MHz (block erase at most about 2 s).
const FPGA_BUSY_CYCLES: u32 = 720_000_000;
/// Bytes of the FPGA flash one look at the bus clears for reading. Its sample takes
/// `bus_quiet::QUIET_MS`: 0.8 s for the 16 of 1 MB, where one per 1 KB read would take 51 s.
const READ_CLEARED_BYTES: u32 = 0x1_0000;

/// The user drive.
pub struct Drive<B> {
    nor: Nor<B>,
    id: [u8; 3],
}

impl<B: NorBus> Drive<B> {
    /// Reads the ID of the chip on `bus`, all ones when the bus is stuck. The ID decides what the
    /// chip is used for: `chip_reads` and `chip_fits`.
    pub fn open(bus: B) -> Self {
        let mut nor = Nor::new(bus, DRIVE_BUSY_CYCLES);
        let id = nor.read_id().unwrap_or([0xFF; 3]);
        Drive { nor, id }
    }

    pub fn id(&self) -> [u8; 3] {
        self.id
    }

    pub fn read(&mut self, address: u32, buf: &mut [u8]) -> Result<(), FlashFault> {
        if !chip_reads(Space::Spi0, self.id) {
            return Err(FlashFault);
        }
        Self::check_range(address, buf.len())?;
        self.nor.read(address, buf)
    }

    pub fn erase_sector(&mut self, address: u32) -> Result<(), FlashFault> {
        if !chip_fits(Space::Spi0, self.id) || !address.is_multiple_of(DRIVE_SECTOR) {
            return Err(FlashFault);
        }
        Self::check_range(address, DRIVE_SECTOR as usize)?;
        self.nor.erase(Erase::Sector4K, address)
    }

    /// Programs `data` inside one erased page and reads it back.
    pub fn program_page(&mut self, address: u32, data: &[u8]) -> Result<(), FlashFault> {
        Self::check_range(address, data.len())?;
        if !chip_fits(Space::Spi0, self.id) {
            return Err(FlashFault);
        }
        if (address % PROGRAM_PAGE) as usize + data.len() > PROGRAM_PAGE as usize {
            return Err(FlashFault);
        }
        self.nor.program(address, data)?;
        if self.nor.holds(address, data)? { Ok(()) } else { Err(FlashFault) }
    }

    fn check_range(address: u32, len: usize) -> Result<(), FlashFault> {
        if address <= DRIVE_BYTES && len <= (DRIVE_BYTES - address) as usize {
            Ok(())
        } else {
            Err(FlashFault)
        }
    }
}

/// The hold on a bus that belongs to the FPGA between two operations.
pub trait SharedBus {
    /// The pins become the MCU's, chip select high first.
    fn claim(&mut self);
    /// The pins float again.
    fn release(&mut self);
    /// `bus_quiet::is_quiet` of the floating pins.
    fn is_quiet(&mut self) -> bool;
}

/// The FPGA configuration flash. The loader has no register bus to the FPGA, so a quiet bus with a
/// chip that answers is the one condition that clears an access.
pub struct FpgaFlash<B, S> {
    nor: Nor<B>,
    shared: S,
    /// What may still be read without a new look at the bus: from the end of the last read on.
    read_cleared: Range<u32>,
}

impl<B: NorBus, S: SharedBus> FpgaFlash<B, S> {
    pub const fn new(bus: B, shared: S) -> Self {
        FpgaFlash { nor: Nor::new(bus, FPGA_BUSY_CYCLES), shared, read_cleared: 0..0 }
    }

    /// All ones, as with no chip, when the bus is stuck.
    pub fn read_id(&mut self) -> [u8; 3] {
        self.claimed(Nor::read_id).unwrap_or([0xFF; 3])
    }

    /// Reads going up through the flash share one look at the bus per `READ_CLEARED_BYTES`; a step
    /// back, an erase, a program or any fault asks for a new one. An FPGA that takes the bus
    /// between two looks is found by the next one, if it still drives then.
    pub fn read(&mut self, address: u32, buf: &mut [u8]) -> Result<(), FlashFault> {
        let end = address.saturating_add(buf.len() as u32);
        if address < self.read_cleared.start || end > self.read_cleared.end {
            self.clear_to_use()?;
            self.read_cleared.end = address.saturating_add(READ_CLEARED_BYTES);
        }
        let cleared_end = core::mem::take(&mut self.read_cleared).end;
        self.claimed(|nor| nor.read(address, buf))?;
        self.read_cleared = end..cleared_end;
        Ok(())
    }

    pub fn is_bus_quiet(&mut self) -> bool {
        self.shared.is_quiet()
    }

    pub fn erase_block(&mut self, address: u32) -> Result<(), FlashFault> {
        if !fpga_image::erase_ok(address) {
            return Err(FlashFault);
        }
        self.clear_to_use()?;
        self.claimed(|nor| nor.erase(Erase::Block64K, address))
    }

    /// Programs `data` inside one erased page of a slot, or the jump record. No read-back here: the
    /// engine checks what it wrote.
    pub fn program_page(&mut self, address: u32, data: &[u8]) -> Result<(), FlashFault> {
        let in_a_slot = fpga_image::program_ok(address, data.len() as u32);
        if !in_a_slot && !fpga_image::is_jump_record(address, data) {
            return Err(FlashFault);
        }
        self.clear_to_use()?;
        self.claimed(|nor| nor.program(address, data))
    }

    /// The FPGA leaves the bus alone, then a chip answers.
    fn clear_to_use(&mut self) -> Result<(), FlashFault> {
        self.read_cleared = 0..0;
        if self.shared.is_quiet() && chip_reads(Space::Spi1, self.read_id()) {
            Ok(())
        } else {
            Err(FlashFault)
        }
    }

    fn claimed<R>(&mut self, operation: impl FnOnce(&mut Nor<B>) -> R) -> R {
        self.shared.claim();
        let result = operation(&mut self.nor);
        self.shared.release();
        result
    }
}
