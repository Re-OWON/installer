//! The command sequences of an SPI NOR flash, the same for the user drive and the FPGA
//! configuration flash (JEDEC command set, 24-bit addresses, 256-byte pages). The bytes go over a
//! `NorBus`: the chip's SPI block in the binary, a flash double in the host tests. The address
//! rules of the two chips are in `spi_flash`.

use crate::flash::FlashFault;

const READ_ID: u8 = 0x9F;
const READ: u8 = 0x03;
const READ_STATUS: u8 = 0x05;
const WRITE_ENABLE: u8 = 0x06;
const PAGE_PROGRAM: u8 = 0x02;
/// Status bit 0: an erase or a program runs.
const BUSY: u8 = 1 << 0;
/// Status bit 1: the write enable latch.
const WRITE_ENABLED: u8 = 1 << 1;
/// The level of a bus nobody drives, read as a byte.
const IDLE_BUS: u8 = 0xFF;

/// The erase commands of the two chips.
#[derive(Clone, Copy)]
#[repr(u8)]
pub enum Erase {
    Sector4K = 0x20,
    Block64K = 0xD8,
}

/// One chip on an SPI bus: byte transfer, chip select, the time base and the watchdog.
pub trait NorBus {
    /// Chip select low: a command starts.
    fn select(&mut self);
    /// One byte out, one in. None: the bus is stuck.
    fn exchange(&mut self, byte: u8) -> Option<u8>;
    /// Chip select high once the last byte has left, and the least high time after it. False: the
    /// last byte did not leave (chip select is high all the same).
    fn deselect(&mut self) -> bool;
    fn now_cycles(&self) -> u32;
    fn kick(&self);
}

pub struct Nor<B> {
    bus: B,
    /// Longest wait for the end of an erase or a program, in cycles.
    busy_cycles: u32,
    /// The bus did not answer: the rest of the command moves no byte and `end` reports it.
    stuck: bool,
}

impl<B: NorBus> Nor<B> {
    pub const fn new(bus: B, busy_cycles: u32) -> Self {
        Nor { bus, busy_cycles, stuck: false }
    }

    /// Manufacturer, memory type, capacity.
    pub fn read_id(&mut self) -> Result<[u8; 3], FlashFault> {
        self.begin(READ_ID);
        let id = [self.receive(), self.receive(), self.receive()];
        self.end()?;
        Ok(id)
    }

    pub fn read(&mut self, address: u32, buf: &mut [u8]) -> Result<(), FlashFault> {
        self.begin_at(READ, address);
        for byte in buf {
            *byte = self.receive();
        }
        self.end()
    }

    /// The flash at `address` holds `data`.
    pub fn holds(&mut self, address: u32, data: &[u8]) -> Result<bool, FlashFault> {
        self.begin_at(READ, address);
        let mut same = true;
        for &byte in data {
            same &= self.receive() == byte;
        }
        self.end()?;
        Ok(same)
    }

    pub fn erase(&mut self, command: Erase, address: u32) -> Result<(), FlashFault> {
        self.enable_write()?;
        self.begin_at(command as u8, address);
        self.end()?;
        self.wait_idle()
    }

    /// `data` lies inside one erased page (the caller's check): beyond the page end the chip
    /// goes on at the page start.
    pub fn program(&mut self, address: u32, data: &[u8]) -> Result<(), FlashFault> {
        self.enable_write()?;
        self.begin_at(PAGE_PROGRAM, address);
        for &byte in data {
            self.transfer(byte);
        }
        self.end()?;
        self.wait_idle()
    }

    /// A chip that does not take the write enable (absent, protected, busy) is not written.
    fn enable_write(&mut self) -> Result<(), FlashFault> {
        self.begin(WRITE_ENABLE);
        self.end()?;
        if self.status()? & WRITE_ENABLED == 0 { Err(FlashFault) } else { Ok(()) }
    }

    fn status(&mut self) -> Result<u8, FlashFault> {
        self.begin(READ_STATUS);
        let status = self.receive();
        self.end()?;
        Ok(status)
    }

    /// Polls the status until the chip is idle; the watchdog is kicked on every poll.
    fn wait_idle(&mut self) -> Result<(), FlashFault> {
        let start = self.bus.now_cycles();
        while self.status()? & BUSY != 0 {
            self.bus.kick();
            if self.bus.now_cycles().wrapping_sub(start) > self.busy_cycles {
                return Err(FlashFault);
            }
        }
        Ok(())
    }

    fn begin(&mut self, command: u8) {
        self.stuck = false;
        self.bus.select();
        self.transfer(command);
    }

    fn begin_at(&mut self, command: u8, address: u32) {
        self.begin(command);
        let [_, high, middle, low] = address.to_be_bytes();
        for byte in [high, middle, low] {
            self.transfer(byte);
        }
    }

    /// Every command ends here, so its error is the command's.
    fn end(&mut self) -> Result<(), FlashFault> {
        let sent = self.bus.deselect();
        if sent && !self.stuck { Ok(()) } else { Err(FlashFault) }
    }

    fn receive(&mut self) -> u8 {
        self.transfer(0)
    }

    #[inline(never)] // one copy for all commands
    fn transfer(&mut self, byte: u8) -> u8 {
        if !self.stuck {
            if let Some(answer) = self.bus.exchange(byte) {
                return answer;
            }
            self.stuck = true;
        }
        IDLE_BUS
    }
}
