//! The pins of the loader and the only code that touches GPIOA and GPIOB. Each function names its
//! own pins, so no other pin can be asked for:
//! - PA0 power switch key (high while pressed), PA1 power hold (high keeps the unit on)
//! - PA4..PA7 SPI0, the user drive: chip select, SCK, MISO, MOSI
//! - PB1 switch of the USB D+ pull-up (low = attached)
//! - PB12..PB15 SPI1, the FPGA configuration flash: chip select, SCK, MISO, MOSI
//!
//! Levels change by BOP / BC, modes one field at a time: a whole register write would drop PA1.

use gd32f3::gd32f303 as pac;
use ramloader::bus_quiet::BusLevels;

/// All ports have one register layout.
type Block = pac::gpiob::RegisterBlock;

const POWER_KEY: u8 = 0;
const POWER_HOLD: u8 = 1;
/// First of the four neighbouring pins of the drive.
const DRIVE_BUS: u8 = 4;
const USB_PULL_UP: u8 = 1;
/// First of the four neighbouring pins of the FPGA flash.
const FPGA_FLASH_BUS: u8 = 12;

/// The 4-bit mode field of a pin, CTL[1:0] << 2 | MD[1:0].
#[derive(Clone, Copy)]
#[repr(u8)]
enum PinMode {
    Floating = 0b0100,
    /// Pull-up with the output level high, pull-down with it low: write the level first.
    Pull = 0b1000,
    Output50MHz = 0b0011,
    Alternate50MHz = 0b1011,
}

/// Chip select, SCK, MISO and MOSI of an SPI bus the loader drives.
const SPI_MASTER: [PinMode; 4] =
    [PinMode::Output50MHz, PinMode::Alternate50MHz, PinMode::Floating, PinMode::Alternate50MHz];

/// Port A: the power pins, and the pins of the drive.
pub struct PortA(pac::GPIOA);

impl PortA {
    /// The power hold first, its level high before the pin is an output, so it never goes low;
    /// then the pull-down of the key.
    pub fn take(regs: pac::GPIOA, rcu: &pac::RCU) -> Self {
        rcu.apb2en.modify(|_, w| w.paen().set_bit());
        set_high(&regs, POWER_HOLD);
        set_modes(&regs, POWER_HOLD, [PinMode::Output50MHz]);
        set_low(&regs, POWER_KEY);
        set_modes(&regs, POWER_KEY, [PinMode::Pull]);
        PortA(regs)
    }

    pub fn power_key_pressed(&self) -> bool {
        is_high(&self.0, POWER_KEY)
    }

    /// The unit switches off once the key is let go.
    pub fn release_power_hold(&self) {
        set_low(&self.0, POWER_HOLD);
    }

    /// The pins of the drive become the SPI0 bus, its chip select high first.
    pub fn claim_drive_bus(&self) -> ChipSelect {
        let select = ChipSelect(Flash::Drive);
        select.high();
        set_modes(&self.0, DRIVE_BUS, SPI_MASTER);
        select
    }
}

/// Port B: the USB pull-up, and the pins of the FPGA flash.
pub struct PortB(pac::GPIOB);

impl PortB {
    /// The USB pull-up is off, its level high before the pin is an output.
    pub fn take(regs: pac::GPIOB, rcu: &pac::RCU) -> Self {
        rcu.apb2en.modify(|_, w| w.pben().set_bit());
        set_high(&regs, USB_PULL_UP);
        set_modes(&regs, USB_PULL_UP, [PinMode::Output50MHz]);
        PortB(regs)
    }

    /// The host sees the device.
    pub fn attach_usb(&self) {
        set_low(&self.0, USB_PULL_UP);
    }

    pub fn fpga_flash_pins(&self) -> FpgaFlashPins {
        FpgaFlashPins(())
    }
}

/// The pins of the FPGA configuration flash. They float while the bus belongs to the FPGA.
pub struct FpgaFlashPins(());

impl FpgaFlashPins {
    pub fn chip_select(&self) -> ChipSelect {
        ChipSelect(Flash::Fpga)
    }

    /// The pins become the SPI1 bus, its chip select high first.
    pub fn claim(&self) {
        self.chip_select().high();
        set_modes(port_b(), FPGA_FLASH_BUS, SPI_MASTER);
    }

    pub fn float(&self) {
        set_modes(port_b(), FPGA_FLASH_BUS, [PinMode::Floating; 4]);
    }

    /// Both levels of one read of the port.
    pub fn levels(&self) -> BusLevels {
        let levels = port_b().istat.read().bits() >> FPGA_FLASH_BUS;
        BusLevels { chip_select: levels & 1 << 0 != 0, clock: levels & 1 << 1 != 0 }
    }
}

#[derive(Clone, Copy)]
enum Flash {
    Drive,
    Fpga,
}

/// The chip select pin of one flash. Only the owner of its port makes one.
pub struct ChipSelect(Flash);

impl ChipSelect {
    pub fn high(&self) {
        let (port, pin) = self.pin();
        set_high(port, pin);
    }

    pub fn low(&self) {
        let (port, pin) = self.pin();
        set_low(port, pin);
    }

    fn pin(&self) -> (&'static Block, u8) {
        match self.0 {
            // SAFETY: the fixed register block of the port, always valid; its owner made `self`.
            Flash::Drive => (unsafe { &*pac::GPIOA::ptr() }, DRIVE_BUS),
            Flash::Fpga => (port_b(), FPGA_FLASH_BUS),
        }
    }
}

fn port_b() -> &'static Block {
    // SAFETY: as in `ChipSelect::pin`: the callers are the parts `PortB` made.
    unsafe { &*pac::GPIOB::ptr() }
}

fn is_high(port: &Block, pin: u8) -> bool {
    port.istat.read().bits() & 1 << pin != 0
}

fn set_high(port: &Block, pin: u8) {
    // SAFETY: BOP acts on the bits that are 1: this pin alone.
    port.bop.write(|w| unsafe { w.bits(1 << pin) });
}

fn set_low(port: &Block, pin: u8) {
    // SAFETY: BC acts on the bits that are 1: this pin alone.
    port.bc.write(|w| unsafe { w.bits(1 << pin) });
}

/// The modes of neighbouring pins from `first` up, all in one half of the port (0..7 or 8..15): one
/// read-modify-write of their fields.
#[inline(always)] // the fields are constants of each caller
fn set_modes<const N: usize>(port: &Block, first: u8, modes: [PinMode; N]) {
    let (mut fields, mut value) = (0, 0);
    for (mode, shift) in modes.into_iter().zip((u32::from(first % 8) * 4..).step_by(4)) {
        fields |= 0xF << shift;
        value |= (mode as u32) << shift;
    }
    if first < 8 {
        // SAFETY: every bit outside `fields` keeps its value; `value` lies in `fields`.
        port.ctl0.modify(|r, w| unsafe { w.bits(r.bits() & !fields | value) });
    } else {
        // SAFETY: as above.
        port.ctl1.modify(|r, w| unsafe { w.bits(r.bits() & !fields | value) });
    }
}
