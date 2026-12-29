//! The flash controller, bank 0: the register steps of a page erase and of a word program. It
//! knows no range: `chip.rs`, its only user, checks every address first and waits for the end.
//! One operation is `open`, then `start_erase` or `program`, then `close` once `status` is not
//! busy. No mass erase and no option bytes: `open` clears those modes and no function sets one.

use gd32f3::gd32f303 as pac;

/// Longest wait for one operation. Above the longest page erase (800 ms, GD32F303xx data sheet
/// Rev 2.0, table 4-22; a word program is shorter).
pub const BUSY_TIMEOUT_MS: u32 = 1000;

/// The two words that open CTL0, in this order.
const UNLOCK_KEYS: [u32; 2] = [0x4567_0123, 0xCDEF_89AB];

pub struct Fmc(pac::FMC);

impl Fmc {
    pub fn new(regs: pac::FMC) -> Fmc {
        Fmc(regs)
    }

    /// Unlocks CTL0, switches every erase and program mode off and clears the result flags of the
    /// operation before.
    pub fn open(&self) {
        let locked = self.0.ctl0.read().lk().bit_is_set();
        // The key sequence is for a locked controller only.
        if locked {
            for key in UNLOCK_KEYS {
                // SAFETY: the key register takes any word; these are the documented ones.
                self.0.key.write(|w| unsafe { w.key().bits(key) });
            }
        }
        // Whatever ran before may have left a mode set, and `start_erase` and `program` only add
        // theirs: with mass erase or an option byte mode still on they would start that one.
        self.0.ctl0.modify(|_, w| {
            w.pg()
                .clear_bit()
                .per()
                .clear_bit()
                .mer()
                .clear_bit()
                .obpg()
                .clear_bit()
                .ober()
                .clear_bit()
        });
        // The flags are cleared by writing 1.
        self.0.stat0.write(|w| w.end().set_bit().pgerr().set_bit().wperr().set_bit());
    }

    /// Starts the erase of the page at `page`, an address the caller has checked.
    #[inline(always)]
    pub fn start_erase(&self, page: u32) {
        self.0.ctl0.modify(|_, w| w.per().set_bit());
        // SAFETY: the address register takes any word; the caller checked the page.
        self.0.addr0.write(|w| unsafe { w.addr().bits(page) });
        self.0.ctl0.modify(|_, w| w.start().set_bit());
    }

    /// Starts the program of one erased word.
    ///
    /// # Safety
    /// `address` is a word start in flash that the caller may change.
    #[inline(always)]
    pub unsafe fn program(&self, address: u32, word: u32) {
        self.0.ctl0.modify(|_, w| w.pg().set_bit());
        // SAFETY: the caller's contract above; the write starts the program.
        unsafe { core::ptr::write_volatile(address as *mut u32, word) };
    }

    #[inline(always)]
    pub fn status(&self) -> Status {
        Status(self.0.stat0.read())
    }

    /// Erase and program mode off and CTL0 locked, in one write.
    #[inline(always)]
    pub fn close(&self) {
        self.0.ctl0.modify(|_, w| w.per().clear_bit().pg().clear_bit().lk().set_bit());
    }
}

/// STAT0 as read once.
pub struct Status(pac::fmc::stat0::R);

impl Status {
    #[inline(always)]
    pub fn busy(&self) -> bool {
        self.0.busy().bit_is_set()
    }

    /// The word was not erased, or the page is write-protected.
    #[inline(always)]
    pub fn failed(&self) -> bool {
        self.0.pgerr().bit_is_set() || self.0.wperr().bit_is_set()
    }
}
