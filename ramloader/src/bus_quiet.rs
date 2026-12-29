//! The quiet rule of the SPI1 bus. The FPGA loads itself from the configuration flash and the MCU
//! can neither reset nor hold it, so it may drive the bus: an erase or a program starts only after
//! the bus, sampled with the pins as floating inputs for `QUIET_MS`, had its chip select high on
//! every sample and no clock edge. `QUIET_MS` must agree with `fpgamap::spi1bus`. The binary
//! supplies the time and the pin levels.

/// Shortest sample that clears a write, in milliseconds.
pub const QUIET_MS: u32 = 50;

/// The two lines the rule judges.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct BusLevels {
    pub chip_select: bool,
    pub clock: bool,
}

/// Samples the bus for `QUIET_MS` on a free-running counter of `ticks_per_ms` that may wrap;
/// `kick` runs about once per millisecond. A clock faster than half the sample rate aliases but
/// still shows edges.
pub fn is_quiet(
    ticks_per_ms: u32,
    mut now: impl FnMut() -> u32,
    mut levels: impl FnMut() -> BusLevels,
    mut kick: impl FnMut(),
) -> bool {
    let start = now();
    let first = levels();
    let mut quiet = first.chip_select;
    let mut next_kick = ticks_per_ms;
    loop {
        let elapsed = now().wrapping_sub(start);
        // equal to the first sample = chip select high and no edge of the clock so far
        quiet &= levels() == first;
        if elapsed >= next_kick {
            kick();
            next_kick = elapsed.saturating_add(ticks_per_ms);
        }
        if elapsed >= QUIET_MS * ticks_per_ms {
            return quiet;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use core::cell::Cell;

    /// Runs the rule with 1 tick = 1 us and a sample every `step` ticks over the bus `wave`;
    /// returns the verdict, the time sampled and the watchdog kicks. The counter wraps in the run.
    fn sample(step: u32, wave: impl Fn(u32) -> BusLevels) -> (bool, u32, u32) {
        let start = 0xFFFF_F000;
        let (clock, last, kicks) = (Cell::new(start), Cell::new(0), Cell::new(0));
        let quiet = is_quiet(
            1000,
            || clock.get(),
            || {
                let at = clock.get().wrapping_sub(start);
                last.set(at);
                clock.set(clock.get().wrapping_add(step));
                wave(at)
            },
            || kicks.set(kicks.get() + 1),
        );
        (quiet, last.get(), kicks.get())
    }

    const IDLE: BusLevels = BusLevels { chip_select: true, clock: false };

    #[test]
    fn an_idle_bus_is_quiet_after_the_whole_time_with_a_kick_each_millisecond() {
        for clock in [false, true] {
            let (quiet, sampled, kicks) = sample(10, |_| BusLevels { clock, ..IDLE });
            assert!(quiet);
            assert!((50_000..50_030).contains(&sampled), "{sampled}");
            assert!((49..=51).contains(&kicks), "{kicks}");
        }
    }

    #[test]
    fn a_select_at_any_time_is_not_quiet() {
        for low in [0..10, 25_000..25_010, 0..60_000, 49_990..60_000] {
            let wave = |t| BusLevels { chip_select: !low.contains(&t), ..IDLE };
            assert!(!sample(10, wave).0, "{low:?}");
        }
    }

    #[test]
    fn a_clock_edge_is_not_quiet() {
        // a running clock, one that aliases with the samples, and one edge late in the run
        assert!(!sample(10, |t| BusLevels { clock: t / 10 % 2 == 1, ..IDLE }).0);
        assert!(!sample(10, |t| BusLevels { clock: t / 7 % 2 == 1, ..IDLE }).0);
        assert!(!sample(10, |t| BusLevels { clock: t >= 49_000, ..IDLE }).0);
    }
}
