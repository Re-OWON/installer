//! The battery conversion: ADC0 channel 15 (PC5, the battery divider) against channel 17, the
//! internal reference; `ramloader::battery` makes the millivolts. One regular conversion per
//! software trigger, with the longest sample time: 239.5 cycles of the ADC clock (APB2 / 16 =
//! 7.5 MHz) = 32 us, above the 17.1 us the reference needs. Every wait is bounded.

use gd32f3::gd32f303 as pac;
use ramloader::battery;
use ramloader::runtime::poll_until;

/// The two inputs, by channel number.
#[derive(Clone, Copy)]
enum Input {
    Battery = 15,
    Reference = 17,
}

/// Sample time code of 239.5 cycles.
const SAMPLE_LONGEST: u8 = 0b111;
/// Trigger source code of the software trigger.
const TRIGGER_SOFTWARE: u8 = 0b111;
/// The low prescaler bits; with bit 2 set and bit 3 clear: APB2 / 16.
const PRESCALER_LOW: u8 = 0b11;
/// The ADC needs 14 of its clocks (2 us) from power-on to calibration, the reference 10 us to
/// settle: 100 us at 120 MHz.
const SETTLE_CYCLES: u32 = 12_000;
/// Polls of one wait: at least 5 ms at 120 MHz (3 cycles per poll or more); a conversion takes
/// 33.6 us.
const FLAG_POLLS: u32 = 200_000;
/// Conversions averaged per input.
const AVERAGE: u32 = 16;

pub struct BatteryAdc(pac::ADC0);

impl BatteryAdc {
    /// Clocks, pin, power-on and calibration. None: the calibration does not end.
    pub fn new(adc: pac::ADC0, gpioc: &pac::GPIOC, rcu: &pac::RCU) -> Option<BatteryAdc> {
        rcu.apb2en.modify(|_, w| w.pcen().set_bit().adc0en().set_bit());
        rcu.cfg1.modify(|_, w| w.adcpsc_3().clear_bit());
        // SAFETY: a 2-bit code for the 2-bit field; the ADC is still off.
        rcu.cfg0.modify(|_, w| unsafe { w.adcpsc_2().set_bit().adcpsc_1_0().bits(PRESCALER_LOW) });
        // SAFETY: 0 fits both 2-bit fields: PC5 is an analog input.
        gpioc.ctl0.modify(|_, w| unsafe { w.md5().bits(0).ctl5().bits(0) });

        // SAFETY: a 3-bit code for the 3-bit field.
        adc.ctl1.modify(|_, w| unsafe {
            w.tsvren().set_bit().eterc().set_bit().etsrc().bits(TRIGGER_SOFTWARE)
        });
        // SAFETY: a 3-bit code for the two 3-bit fields.
        adc.sampt0
            .modify(|_, w| unsafe { w.spt15().bits(SAMPLE_LONGEST).spt17().bits(SAMPLE_LONGEST) });
        // SAFETY: 0 fits the field: one conversion per trigger.
        adc.rsq0.modify(|_, w| unsafe { w.rl().bits(0) });
        adc.ctl1.modify(|_, w| w.adcon().set_bit());
        cortex_m::asm::delay(SETTLE_CYCLES);
        adc.ctl1.modify(|_, w| w.rstclb().set_bit());
        if !poll_until(FLAG_POLLS, || adc.ctl1.read().rstclb().bit_is_clear()) {
            return None;
        }
        adc.ctl1.modify(|_, w| w.clb().set_bit());
        poll_until(FLAG_POLLS, || adc.ctl1.read().clb().bit_is_clear()).then_some(BatteryAdc(adc))
    }

    /// The battery reading, 34 conversions = 1.1 ms. None: a conversion does not end, or the
    /// reference is out of range.
    pub fn reading_mv(&self) -> Option<u32> {
        let reference_raw = self.average(Input::Reference)?;
        let divider_raw = self.average(Input::Battery)?;
        battery::reading_mv(divider_raw, reference_raw)
    }

    /// Mean of `AVERAGE` conversions, after a discarded one (the input was switched).
    fn average(&self, input: Input) -> Option<u32> {
        self.convert(input)?;
        let mut sum = 0;
        for _ in 0..AVERAGE {
            sum += self.convert(input)?;
        }
        Some(sum / AVERAGE)
    }

    fn convert(&self, input: Input) -> Option<u32> {
        let adc = &self.0;
        // SAFETY: a channel of `Input` is below 32 and fits the 5-bit field.
        adc.rsq2.modify(|_, w| unsafe { w.rsq0().bits(input as u8) });
        adc.stat.modify(|_, w| w.eoc().clear_bit());
        adc.ctl1.modify(|_, w| w.swrcst().set_bit());
        poll_until(FLAG_POLLS, || adc.stat.read().eoc().bit_is_set())
            .then(|| adc.rdata.read().bits() & 0xFFF)
    }
}
