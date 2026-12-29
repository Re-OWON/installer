//! The USB device block of the chip as `ramloader::usb` uses it.

use gd32f3::gd32f303 as pac;
use ramloader::usb::registers::Registers;

/// The packet RAM: one half-word per 32-bit word (GD32F30x memory map).
const PACKET_RAM: *mut u32 = 0x4000_6000 as *mut u32;

/// The block and the two functions of the program it needs to start.
pub struct UsbRegisters {
    block: pac::USBD,
    enable_clock: fn(),
    startup_delay: fn(),
}

impl UsbRegisters {
    pub fn new(block: pac::USBD, enable_clock: fn(), startup_delay: fn()) -> Self {
        UsbRegisters { block, enable_clock, startup_delay }
    }

    fn register(&self, offset: usize) -> *mut u32 {
        let block: &pac::usbd::RegisterBlock = &self.block;
        core::ptr::from_ref(block).cast::<u32>().cast_mut().wrapping_byte_add(offset)
    }
}

impl Registers for UsbRegisters {
    fn read(&self, offset: usize) -> u16 {
        // SAFETY: a word access as the block requires; `ramloader::usb` passes only the offsets of
        // its register map, all inside the block this value owns.
        unsafe { self.register(offset).read_volatile() as u16 }
    }

    fn write(&mut self, offset: usize, value: u16) {
        // SAFETY: as `read`.
        unsafe { self.register(offset).write_volatile(u32::from(value)) }
    }

    fn read_packet_ram(&self, address: usize) -> u16 {
        // SAFETY: `ramloader::usb` passes only addresses of its buffer table and buffers, which it
        // checks against the 512 bytes of the packet RAM when it is compiled.
        unsafe { PACKET_RAM.wrapping_add(address / 2).cast::<u16>().read_volatile() }
    }

    fn write_packet_ram(&mut self, address: usize, value: u16) {
        // SAFETY: as `read_packet_ram`.
        unsafe { PACKET_RAM.wrapping_add(address / 2).cast::<u16>().write_volatile(value) }
    }

    fn enable_clock(&mut self) {
        (self.enable_clock)();
    }

    fn startup_delay(&mut self) {
        (self.startup_delay)();
    }
}
