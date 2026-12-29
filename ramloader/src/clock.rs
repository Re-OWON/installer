//! The time base (cycle counter, 120 MHz, wraps every 35.8 s), the watchdog and the clock tree:
//! 120 MHz from the external crystal, and the 48 MHz of the USB block out of it.
//! The crystal is 12 MHz; the USB block needs its 48 MHz out of it.

use cortex_m::peripheral::DWT;
use gd32f3::gd32f303 as pac;
use ramloader::runtime::poll_until;

pub const SYSCLK_HZ: u32 = 120_000_000;
pub const CYCLES_PER_MS: u32 = SYSCLK_HZ / 1000;
const CYCLES_PER_US: u32 = SYSCLK_HZ / 1_000_000;

/// FWDGT_CTL keys.
const WATCHDOG_START: u32 = 0xCCCC;
const WATCHDOG_UNLOCK: u32 = 0x5555;
const WATCHDOG_RELOAD: u32 = 0xAAAA;
/// 40 kHz / 256, 3000 counts = 19.2 s.
const WATCHDOG_DIV_256: u32 = 6;
const WATCHDOG_COUNTS: u32 = 3000;
/// Longest wait for the watchdog to take its new values (some 100 us each).
const WATCHDOG_POLLS: u32 = 100_000;

const DHCSR: *const u32 = 0xE000_EDF0 as *const u32;
const C_DEBUGEN: u32 = 1 << 0;

/// Longest wait for a step of the clock tree.
const CLOCK_POLLS: u32 = 0x1_0000;
const SCS_IRC8M: u8 = 0b00;
const SCS_PLL: u8 = 0b10;
const AHB_DIV1: u8 = 0b0000;
const AHB_DIV2: u8 = 0b1000;
const APB_DIV1: u8 = 0b000;
const APB_DIV2: u8 = 0b100;
/// PLLMF[3:0] with PLLMF[4] set and PLLMF[5] clear: x20.
const PLLMF_LOW4: u8 = 0b0011;
const LDO_VOLTAGE_HIGH: u8 = 0b11;
/// USBDPSC[1:0] with USBDPSC[2] clear: PLL clock / 2.5 = 48 MHz.
const USBDPSC_DIV2_5: u8 = 0b10;

/// The cycle counter and the reload of the watchdog.
#[derive(Clone, Copy)]
pub struct Clock(());

impl Clock {
    /// Starts the watchdog, except under a debugger (a halted core must not be reset), and the
    /// cycle counter.
    pub fn start(watchdog: pac::FWDGT, core: &mut cortex_m::Peripherals) -> Clock {
        // SAFETY: DHCSR is always readable.
        if unsafe { DHCSR.read_volatile() } & C_DEBUGEN == 0 {
            start_watchdog(&watchdog);
        }
        core.DCB.enable_trace();
        core.DWT.enable_cycle_counter();
        Clock(())
    }

    /// Compare only with `wrapping_sub`.
    #[inline(always)]
    pub fn now_cycles(&self) -> u32 {
        DWT::cycle_count()
    }

    /// Reloads the watchdog: every loop and wait calls it at least once per 19 s.
    #[inline(always)]
    pub fn kick(&self) {
        // SAFETY: the control register only takes keys, and a reload has no other effect; `start`
        // took the one owner of the block.
        unsafe { (*pac::FWDGT::ptr()).ctl.write(|w| w.bits(WATCHDOG_RELOAD)) };
    }
}

fn start_watchdog(watchdog: &pac::FWDGT) {
    // SAFETY: the key values of the control register, and values within the 3-bit prescaler and
    // 12-bit reload fields.
    unsafe {
        watchdog.ctl.write(|w| w.bits(WATCHDOG_START));
        watchdog.ctl.write(|w| w.bits(WATCHDOG_UNLOCK));
        watchdog.psc.write(|w| w.bits(WATCHDOG_DIV_256));
        watchdog.rld.write(|w| w.bits(WATCHDOG_COUNTS - 1));
        // a reload before both values arrived would load the old one; a watchdog that does not
        // answer must not stop the start-up
        poll_until(WATCHDOG_POLLS, || watchdog.stat.read().bits() & 0b11 == 0);
        watchdog.ctl.write(|w| w.bits(WATCHDOG_RELOAD));
    }
}

/// Switches to 120 MHz: AHB and APB2 120 MHz, APB1 60 MHz. False: a step was not reached and the
/// core stays on the clock it has then, the 8 MHz IRC8M or the one it started with.
pub fn setup_120mhz(rcu: &pac::RCU, pmu: &pac::PMU) -> bool {
    // The PLL can be changed only while the core runs on IRC8M. AHB / 2 first: no supply dip when
    // the clock steps.
    rcu.ctl.modify(|_, w| w.irc8men().set_bit());
    if !poll_until(CLOCK_POLLS, || rcu.ctl.read().irc8mstb().bit_is_set()) {
        return false;
    }
    // SAFETY: the constant fits the 4-bit field.
    rcu.cfg0.modify(|_, w| unsafe { w.ahbpsc().bits(AHB_DIV2) });
    if !switch_to(rcu, SCS_IRC8M) {
        return false;
    }
    // SAFETY: the constant fits the 4-bit field.
    rcu.cfg0.modify(|_, w| unsafe { w.ahbpsc().bits(AHB_DIV1) });
    rcu.ctl.modify(|_, w| w.pllen().clear_bit());
    // the wait for the new lock below must not see the flag of the old one
    if !poll_until(CLOCK_POLLS, || rcu.ctl.read().pllstb().bit_is_clear()) {
        return false;
    }

    rcu.ctl.modify(|_, w| w.hxtalen().set_bit());
    if !poll_until(CLOCK_POLLS, || rcu.ctl.read().hxtalstb().bit_is_set()) {
        return false;
    }

    rcu.apb1en.modify(|_, w| w.pmuen().set_bit());
    // SAFETY: the constant fits the 2-bit field.
    pmu.ctl.modify(|_, w| unsafe { w.ldovs().bits(LDO_VOLTAGE_HIGH) });

    // Crystal / 2 x 20.
    // SAFETY: each constant fits its field: 3 bits for the two APB prescalers, 4 for PLLMF[3:0].
    rcu.cfg0.modify(|_, w| unsafe {
        w.apb2psc().bits(APB_DIV1).apb1psc().bits(APB_DIV2);
        w.pllsel().set_bit().predv0().set_bit();
        w.pllmf_3_0().bits(PLLMF_LOW4).pllmf_4().set_bit().pllmf_5().clear_bit()
    });
    rcu.ctl.modify(|_, w| w.pllen().set_bit());
    if !poll_until(CLOCK_POLLS, || rcu.ctl.read().pllstb().bit_is_set()) {
        return false;
    }

    // 120 MHz needs the high-driver mode of the core supply
    pmu.ctl.modify(|_, w| w.hden().set_bit());
    if !poll_until(CLOCK_POLLS, || pmu.cs.read().hdrf().bit_is_set()) {
        return false;
    }
    pmu.ctl.modify(|_, w| w.hds().set_bit());
    if !poll_until(CLOCK_POLLS, || pmu.cs.read().hdsrf().bit_is_set()) {
        return false;
    }
    switch_to(rcu, SCS_PLL)
}

/// The core clock comes from `source`. False: the switch did not happen.
fn switch_to(rcu: &pac::RCU, source: u8) -> bool {
    // SAFETY: `source` is one of the two 2-bit SCS constants; its clock is stable (the caller
    // waited for it).
    rcu.cfg0.modify(|_, w| unsafe { w.scs().bits(source) });
    poll_until(CLOCK_POLLS, || rcu.cfg0.read().scss().bits() == source)
}

/// Gives the USB block its 48 MHz, switches it on and resets it. The prescaler must be set while
/// the block is still off.
pub fn enable_usb_clock() {
    // SAFETY: the fixed register block of the RCU, always valid; no interrupt is enabled, so no
    // other read-modify-write of it runs in between.
    let rcu = unsafe { &*pac::RCU::ptr() };
    // SAFETY: the constant fits the 2-bit field.
    rcu.cfg0.modify(|_, w| unsafe { w.usbdpsc_1_0().bits(USBDPSC_DIV2_5).usbdpsc_2().clear_bit() });
    rcu.apb1en.modify(|_, w| w.usbden().set_bit());
    rcu.apb1rst.modify(|_, w| w.usbdrst().set_bit());
    rcu.apb1rst.modify(|_, w| w.usbdrst().clear_bit());
}

/// The USB transceiver starts up (at least 1 us) after its power-down bit is cleared.
pub fn usb_startup_delay() {
    cortex_m::asm::delay(2 * CYCLES_PER_US);
}
