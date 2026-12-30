//! Timing and link-state helpers of the run loop. They are pure logic over the cycle counter and a
//! few flags, so they are tested on the host; the binary's run loop only wires them to the clock,
//! the USB device and the power key.

use crate::protocol::Reply;

/// What a reply tells the run loop to do once the reply has left the port.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Reset,
    PowerOff,
}

/// The action that follows `reply`. Every reply is named, so a new one needs its decision here.
pub const fn action_after(reply: &Reply<'_>) -> Option<Action> {
    match reply {
        Reply::Reset => Some(Action::Reset),
        Reply::Off => Some(Action::PowerOff),
        Reply::Hello(_)
        | Reply::Crc { .. }
        | Reply::Read(_)
        | Reply::Check(_)
        | Reply::Write(_)
        | Reply::Boot(_)
        | Reply::Committed
        | Reply::Proven
        | Reply::Status(_)
        | Reply::Image(_)
        | Reply::Error { .. } => None,
    }
}

/// The serial port counts as open while the device is configured AND the host asserts DTR (its end
/// of the port is open). Either one dropping means the port is closed.
pub const fn port_open(configured: bool, dtr: bool) -> bool {
    configured && dtr
}

/// The port just closed: it was open on the previous pass and is not now. Then a partial frame is
/// dropped; the host starts again with HELLO after it reopens.
pub const fn port_closed(was_open: bool, now_open: bool) -> bool {
    was_open && !now_open
}

/// A deadline on the 120 MHz cycle counter, for spans shorter than one wrap (35.8 s) so
/// `wrapping_sub` is exact. Bounds sending a reply when a configured host stops reading.
#[derive(Clone, Copy)]
pub struct Deadline {
    start: u32,
    budget: u32,
}

impl Deadline {
    /// A deadline `budget` cycles after `now`.
    pub const fn new(now: u32, budget: u32) -> Deadline {
        Deadline { start: now, budget }
    }

    /// `now` is at or past the deadline.
    pub fn reached(&self, now: u32) -> bool {
        now.wrapping_sub(self.start) >= self.budget
    }
}

/// Counts time with no valid request towards the 30-minute switch-off. The 120 MHz cycle counter
/// wraps every 35.8 s, so this sums the small deltas between passes (each well below one wrap) into
/// a 64-bit total rather than comparing one far-away start value. A valid request clears it.
pub struct IdleOff {
    elapsed: u64,
    last: u32,
    limit: u64,
}

impl IdleOff {
    /// A counter that expires `limit` cycles after the last valid request, starting at `now`.
    pub const fn new(now: u32, limit: u64) -> IdleOff {
        IdleOff { elapsed: 0, last: now, limit }
    }

    /// Add the cycles since the previous call to the running total. Call it once per loop pass; the
    /// delta is always below one wrap, so it is exact.
    pub fn advance(&mut self, now: u32) {
        let delta = now.wrapping_sub(self.last);
        self.elapsed = self.elapsed.saturating_add(u64::from(delta));
        self.last = now;
    }

    /// A valid request arrived: the total starts again from `now`.
    pub fn seen_request(&mut self, now: u32) {
        self.elapsed = 0;
        self.last = now;
    }

    /// The limit has been reached with no valid request in between.
    pub fn expired(&self) -> bool {
        self.elapsed >= self.limit
    }
}

/// Polls `ready` at most `polls` times; false: it never was. For a flag of a peripheral, so that a
/// block which does not answer cannot hold the loader.
#[inline(always)]
pub fn poll_until(polls: u32, mut ready: impl FnMut() -> bool) -> bool {
    (0..polls).any(|_| ready())
}

/// The power key: a new press held for the whole hold time switches the unit off. The press that
/// switched it on does not count. `HOLD` in cycles of the counter `poll` is given.
#[derive(Default)]
pub struct PowerKey<const HOLD: u32> {
    released: bool,
    since: u32,
}

impl<const HOLD: u32> PowerKey<HOLD> {
    /// Call it once per loop pass; true: switch the unit off now.
    pub fn poll(&mut self, pressed: bool, now: u32) -> bool {
        if !pressed {
            self.released = true;
            self.since = now;
        }
        pressed && self.released && now.wrapping_sub(self.since) > HOLD
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{
        AreaSet, AreaTable, Hello, Kind, Phase, Progress, Reason, RunningImage, Stage, Status,
    };

    /// The reply the loader gives to an accepted request of `kind`.
    fn reply_to(kind: Kind) -> Reply<'static> {
        let progress = Progress { next_offset: 0, stage: Stage::Done };
        let unfinished = AreaSet::new();
        match kind {
            Kind::Hello => Reply::Hello(Hello {
                protocol: 1,
                loader_version: 1,
                battery_mv: 3900,
                chip_id: 0,
                jedec_drive: [0; 3],
                jedec_fpga: None,
                unfinished,
                areas: AreaTable::new(),
                unreadable: AreaSet::new(),
                own_copy: None,
            }),
            Kind::Crc => Reply::Crc { crc: 0 },
            Kind::Read => Reply::Read(&[]),
            Kind::Check => Reply::Check(progress),
            Kind::Write => Reply::Write(progress),
            Kind::Boot => Reply::Boot(progress),
            Kind::Commit => Reply::Committed,
            Kind::Status => Reply::Status(Status {
                phase: Phase::Idle,
                area: None,
                next_offset: 0,
                battery_mv: 3900,
                unfinished,
                jump_record: None,
            }),
            Kind::Reset => Reply::Reset,
            Kind::Off => Reply::Off,
            Kind::Proof => Reply::Proven,
            Kind::Image => Reply::Image(RunningImage {
                length: 0,
                header_crc: 0,
                read_only_length: 0,
                read_only_crc: 0,
            }),
        }
    }

    #[test]
    fn only_the_replies_to_reset_and_off_lead_to_an_action() {
        for &kind in Kind::ALL {
            let expected = match kind {
                Kind::Reset => Some(Action::Reset),
                Kind::Off => Some(Action::PowerOff),
                _ => None,
            };
            assert_eq!(action_after(&reply_to(kind)), expected, "{kind:?}");
            // a refused RESET or OFF does nothing
            let error =
                Reply::Error { reason: Reason::NeedHello, request_kind: kind.code(), detail: 0 };
            assert_eq!(action_after(&error), None, "refused {kind:?}");
        }
    }

    #[test]
    fn poll_until_stops_at_the_first_ready_and_at_its_bound() {
        let mut polls = 0;
        assert!(poll_until(10, || {
            polls += 1;
            polls == 10
        }));
        assert_eq!(polls, 10);
        assert!(!poll_until(10, || {
            polls += 1;
            false
        }));
        assert_eq!(polls, 20);
        assert!(!poll_until(0, || true));
    }

    #[test]
    fn the_power_key_counts_a_new_press_held_longer_than_the_hold_time() {
        let mut key = PowerKey::<100>::default();
        assert!(!key.poll(true, 0) && !key.poll(true, 5000), "the press that switched it on");
        let up = u32::MAX - 20; // the counter wraps while the key is held
        assert!(!key.poll(false, up));
        assert!(!key.poll(true, up.wrapping_add(100)));
        assert!(key.poll(true, up.wrapping_add(101)));
        assert!(!key.poll(false, up.wrapping_add(102)), "let go");
        assert!(!key.poll(true, up.wrapping_add(202)));
    }

    #[test]
    fn port_open_needs_both() {
        assert!(port_open(true, true));
        assert!(!port_open(true, false));
        assert!(!port_open(false, true));
        assert!(!port_open(false, false));
    }

    #[test]
    fn port_closed_only_on_the_falling_edge() {
        assert!(port_closed(true, false)); // was open, now closed
        assert!(!port_closed(false, true)); // just opened
        assert!(!port_closed(true, true)); // stays open
        assert!(!port_closed(false, false)); // stays closed
    }

    #[test]
    fn deadline_not_before_budget() {
        let d = Deadline::new(1000, 500);
        assert!(!d.reached(1000));
        assert!(!d.reached(1499));
        assert!(d.reached(1500));
        assert!(d.reached(2000));
    }

    #[test]
    fn deadline_wraps_the_counter() {
        let d = Deadline::new(u32::MAX - 100, 300);
        assert!(!d.reached(u32::MAX));
        assert!(!d.reached(150)); // 251 cycles on from the start
        assert!(d.reached(200)); // 301 cycles on, past the 300 budget
    }

    #[test]
    fn idle_off_sums_small_deltas_across_a_wrap() {
        // Budget 1000 cycles, built from 400-cycle steps that cross the u32 wrap.
        let mut idle = IdleOff::new(u32::MAX - 500, 1000);
        idle.advance((u32::MAX - 500).wrapping_add(400)); // +400
        assert!(!idle.expired());
        idle.advance((u32::MAX - 500).wrapping_add(800)); // +400 = 800
        assert!(!idle.expired());
        idle.advance((u32::MAX - 500).wrapping_add(1200)); // +400 = 1200
        assert!(idle.expired());
    }

    #[test]
    fn idle_off_reset_by_a_request() {
        let mut idle = IdleOff::new(0, 1000);
        idle.advance(900);
        assert!(!idle.expired());
        idle.seen_request(900);
        idle.advance(1800); // only 900 since the request
        assert!(!idle.expired());
        idle.advance(1901); // 1001 since the request
        assert!(idle.expired());
    }
}
