//! The internal flash as the loader's bootloader write and its record readers see it. The chip's
//! implementation guards every erase and program (`bootwrite::loader_boot_writable`); the host
//! tests run the same code over a double.

/// A flash or chip fault of one memory operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FlashFault;

/// A read that failed (a stuck or driven bus, no chip) and the address it began at.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ReadFault {
    pub address: u32,
}

/// Word access to the internal flash and its watchdog: what `swap`, `formats` and `crc` need.
pub trait BootFlash {
    /// The flash word at `address`: a word start inside the flash or its system memory.
    fn word(&self, address: u32) -> u32;
    fn erase(&mut self, page: u32) -> Result<(), FlashFault>;
    fn program(&mut self, address: u32, word: u32) -> Result<(), FlashFault>;
    fn kick(&mut self);
}
