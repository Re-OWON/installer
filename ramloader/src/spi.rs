//! The two SPI flash buses: `SpiBus` carries the bytes of either one (one type, so the command core
//! `ramloader::nor` is linked once), `FpgaBus` is the hold on SPI1, which belongs to the FPGA
//! between two operations. Both run in mode 0, master, 8 bit, MSB first, polled, at the clock of
//! their peripheral bus / 8: SPI0 (APB2) 15 MHz, SPI1 (APB1) 7.5 MHz.

use crate::clock::{CYCLES_PER_MS, Clock};
use crate::gpio::{ChipSelect, FpgaFlashPins, PortA, PortB};
use gd32f3::gd32f303 as pac;
use ramloader::bus_quiet;
use ramloader::nor::NorBus;
use ramloader::runtime::poll_until;
use ramloader::spi_flash::SharedBus;

/// SPI0 and SPI1 have one register layout.
type Block = pac::spi0::RegisterBlock;

/// CTL0 PSC: the peripheral bus clock / 8.
const PSC_DIV8: u8 = 0b010;
/// Reads of a flag before the block counts as stuck: at 3 cycles or more each at least 30000
/// cycles, against 128 for a byte at 7.5 MHz.
const FLAG_POLLS: u32 = 10_000;
/// Least time chip select is high between two commands: 133 ns at 120 MHz (the flashes need 100).
const SELECT_HIGH_CYCLES: u32 = 16;

#[derive(Clone, Copy)]
enum Spi {
    Spi0,
    Spi1,
}

impl Spi {
    fn regs(self) -> &'static Block {
        match self {
            // SAFETY: the fixed register block, always valid; `drive_bus` took its owner.
            Spi::Spi0 => unsafe { &*pac::SPI0::ptr() },
            // SAFETY: as above; `fpga_bus` took its owner, and its two parts run on one thread.
            Spi::Spi1 => unsafe { &*pac::SPI1::ptr() },
        }
    }

    /// Software NSS held high: the chip select is a GPIO pin. The block is still off.
    fn set_up(self) {
        let spi = self.regs();
        // SAFETY: PSC_DIV8 fits the 3-bit field.
        spi.ctl0.write(|w| unsafe {
            w.mstmod().set_bit().swnssen().set_bit().swnss().set_bit().psc().bits(PSC_DIV8)
        });
    }

    fn enable(self) {
        self.regs().ctl0.modify(|_, w| w.spien().set_bit());
    }

    /// The last byte has left the shift register. False: it did not in `FLAG_POLLS`.
    fn wait_sent(self) -> bool {
        poll_until(FLAG_POLLS, || self.regs().stat.read().trans().bit_is_clear())
    }
}

/// The bytes and the chip select of one flash.
pub struct SpiBus {
    spi: Spi,
    select: ChipSelect,
    clock: Clock,
}

/// SPI0 on the pins of the user drive, enabled for good.
pub fn drive_bus(_owned: pac::SPI0, rcu: &pac::RCU, port: &PortA, clock: Clock) -> SpiBus {
    rcu.apb2en.modify(|_, w| w.spi0en().set_bit());
    let select = port.claim_drive_bus();
    Spi::Spi0.set_up();
    Spi::Spi0.enable();
    SpiBus { spi: Spi::Spi0, select, clock }
}

/// SPI1, set up but off, and the hold on its pins, which are not touched yet.
pub fn fpga_bus(
    _owned: pac::SPI1,
    rcu: &pac::RCU,
    port: &PortB,
    clock: Clock,
) -> (SpiBus, FpgaBus) {
    rcu.apb1en.modify(|_, w| w.spi1en().set_bit());
    Spi::Spi1.set_up();
    let pins = port.fpga_flash_pins();
    (SpiBus { spi: Spi::Spi1, select: pins.chip_select(), clock }, FpgaBus { pins, clock })
}

impl NorBus for SpiBus {
    fn select(&mut self) {
        self.select.low();
    }

    fn exchange(&mut self, byte: u8) -> Option<u8> {
        let spi = self.spi.regs();
        if !poll_until(FLAG_POLLS, || spi.stat.read().tbe().bit_is_set()) {
            return None;
        }
        // SAFETY: a byte fits the 16-bit data field.
        spi.data.write(|w| unsafe { w.spi_data().bits(u16::from(byte)) });
        if !poll_until(FLAG_POLLS, || spi.stat.read().rbne().bit_is_set()) {
            return None;
        }
        Some(spi.data.read().spi_data().bits() as u8)
    }

    fn deselect(&mut self) -> bool {
        let sent = self.spi.wait_sent();
        self.select.high();
        cortex_m::asm::delay(SELECT_HIGH_CYCLES);
        sent
    }

    fn now_cycles(&self) -> u32 {
        self.clock.now_cycles()
    }

    fn kick(&self) {
        self.clock.kick();
    }
}

/// SPI1 and its pins as a whole.
pub struct FpgaBus {
    pins: FpgaFlashPins,
    clock: Clock,
}

impl SharedBus for FpgaBus {
    fn claim(&mut self) {
        self.pins.claim();
        Spi::Spi1.enable();
    }

    fn release(&mut self) {
        Spi::Spi1.wait_sent(); // a stuck block is switched off all the same
        Spi::Spi1.regs().ctl0.modify(|_, w| w.spien().clear_bit());
        self.pins.float();
    }

    fn is_quiet(&mut self) -> bool {
        self.pins.float(); // the program before the loader may have left them driven
        let clock = self.clock;
        bus_quiet::is_quiet(
            CYCLES_PER_MS,
            || clock.now_cycles(),
            || self.pins.levels(),
            || clock.kick(),
        )
    }
}
