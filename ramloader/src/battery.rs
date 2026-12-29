//! The battery reading of the loader (two ADC conversions to millivolts) and its flash-write floor,
//! 3500 mV. The crate `loader-agreement` compares the reading with that of the app and the floor
//! with `app::low_battery` (`FLASH_MIN_READING_MV`, `flash_floor`); the host flash tools use the
//! same floor. The reading is ~3 % high, so 3500 stands for the true 3.4 V.

/// Lowest battery READING (mV, as `BAT?` shows it) at which the loader writes flash.
pub const FLASH_MIN_READING_MV: u32 = 3500;

/// Why the floor refuses.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Low {
    /// The reading (mV) is below the floor.
    Below(u32),
    /// No reading (ADC error): refused.
    NoReading,
}

/// One reading against the floor. No external-power exemption (a weak USB port can still drain the
/// cell).
pub fn flash_floor(reading_mv: Option<u32>) -> Result<(), Low> {
    match reading_mv {
        None => Err(Low::NoReading),
        Some(mv) if mv < FLASH_MIN_READING_MV => Err(Low::Below(mv)),
        Some(_) => Ok(()),
    }
}

/// Internal reference voltage of the chip (nominal, mV).
const REFERENCE_MV: u32 = 1200;
/// Battery divider of the board in per mille. HYPOTHESIS: 1459 fits the board; a calibration
/// against the cell voltage would prove it.
const DIVIDER_PERMILLE: u32 = 1459;
/// Highest 12-bit conversion result.
const FULL_SCALE: u32 = 4095;
/// Supply range of the chip (data sheet, mV): outside it the chip would not run, so a reference
/// conversion that gives such a supply has failed.
const SUPPLY_MV: core::ops::RangeInclusive<u32> = 2600..=3600;

/// The battery reading (mV) from the conversions of the divider and of the internal reference.
/// None: the reference conversion failed (it must not count as an empty battery).
pub fn reading_mv(divider_raw: u32, reference_raw: u32) -> Option<u32> {
    let supply_mv = (REFERENCE_MV * FULL_SCALE).checked_div(reference_raw)?;
    SUPPLY_MV
        .contains(&supply_mv)
        .then(|| divider_raw * supply_mv / FULL_SCALE * DIVIDER_PERMILLE / 1000)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_reference_conversion_is_no_reading() {
        assert_eq!(reading_mv(3150, 1462), Some(3771));
        for reference_raw in [0, 1, 255, 256, 1364, 1891, 4095] {
            assert_eq!(reading_mv(3150, reference_raw), None, "raw {reference_raw}");
        }
    }

    #[test]
    fn the_reading_ends_at_the_supply_range_and_full_scale_fits() {
        assert_eq!(reading_mv(4095, 1365), Some(5252)); // 3600 mV supply
        assert_eq!(reading_mv(4095, 1890), Some(3793)); // 2600 mV supply
        assert_eq!(reading_mv(0, 1500), Some(0));
    }
}
