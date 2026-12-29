//! Register map of the GD32F303 USB device block, as far as the loader uses it. Registers are 32
//! bits wide at a 4-byte step, only the low 16 bits are used. Offsets count from the block's base.

/// Access to the USB block: the chip in the program, a register model in the host tests.
pub trait Registers {
    /// Low 16 bits of the register at byte offset `offset`.
    fn read(&self, offset: usize) -> u16;
    fn write(&mut self, offset: usize, value: u16);
    /// Half-word of the packet RAM at byte address `address` (even, below 512) as the block counts.
    fn read_packet_ram(&self, address: usize) -> u16;
    fn write_packet_ram(&mut self, address: usize, value: u16);
    /// The block's 48 MHz clock on and the block reset pulsed.
    fn enable_clock(&mut self);
    /// Start-up time of the transceiver after its power-down ends (at least 1 us).
    fn startup_delay(&mut self);
}

/// USBD_EPxCS, one register per endpoint.
pub const fn endpoint_register(endpoint: usize) -> usize {
    4 * endpoint
}
/// USBD_CTL
pub const CONTROL: usize = 0x40;
/// USBD_INTF: RESET, SUSPEND and WAKEUP clear on a written 0; TRANSFER is read-only.
pub const EVENTS: usize = 0x44;
/// USBD_DADDR
pub const DEVICE_ADDRESS: usize = 0x4c;
/// USBD_BADDR
pub const BUFFER_TABLE: usize = 0x50;

pub const CONTROL_FORCE_RESET: u16 = 1 << 0;
pub const CONTROL_POWER_DOWN: u16 = 1 << 1;
pub const CONTROL_FORCE_SUSPEND: u16 = 1 << 3;

/// Event bits of `EVENTS`; the same bits of `CONTROL` enable them.
pub const EVENT_RESET: u16 = 1 << 10;
pub const EVENT_SUSPEND: u16 = 1 << 11;
pub const EVENT_WAKEUP: u16 = 1 << 12;
/// Set while an endpoint has `RECEIVED` or `SENT`.
pub const EVENT_TRANSFER: u16 = 1 << 15;

pub const DEVICE_ENABLE: u16 = 1 << 7;

// Endpoint register. RECEIVED and SENT clear on a written 0; the toggle and state fields flip where
// a 1 is written; SETUP is read-only; type, kind and address are plain fields.
pub const RECEIVED: u16 = 1 << 15;
pub const TOGGLE_OUT: u16 = 1 << 14;
const STATE_OUT_SHIFT: u32 = 12;
pub const SETUP: u16 = 1 << 11;
const TYPE_KIND_ADDRESS: u16 = 0x070f;
pub const SENT: u16 = 1 << 7;
pub const TOGGLE_IN: u16 = 1 << 6;
const STATE_IN_SHIFT: u32 = 4;

/// Endpoint type field.
pub const TYPE_BULK: u16 = 0b00 << 9;
pub const TYPE_CONTROL: u16 = 0b01 << 9;
pub const TYPE_INTERRUPT: u16 = 0b11 << 9;

/// Direction of an endpoint, as the host sees it.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Direction {
    Out,
    In,
}

/// What an endpoint answers in one direction.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Answer {
    Disabled = 0b00,
    Stall = 0b01,
    Nak = 0b10,
    /// OUT: takes the next packet; IN: sends the loaded one.
    Ready = 0b11,
}

const fn answer_shift(direction: Direction) -> u32 {
    match direction {
        Direction::Out => STATE_OUT_SHIFT,
        Direction::In => STATE_IN_SHIFT,
    }
}

pub const fn answer(register: u16, direction: Direction) -> Answer {
    match (register >> answer_shift(direction)) & 0b11 {
        0b00 => Answer::Disabled,
        0b01 => Answer::Stall,
        0b10 => Answer::Nak,
        _ => Answer::Ready,
    }
}

/// The value that changes nothing when written over `register`.
pub const fn unchanged(register: u16) -> u16 {
    (register & TYPE_KIND_ADDRESS) | RECEIVED | SENT
}

/// The bits that turn the answer of `register` into `to`; to be added to `unchanged`.
pub const fn answer_change(register: u16, direction: Direction, to: Answer) -> u16 {
    let shift = answer_shift(direction);
    (register ^ ((to as u16) << shift)) & (0b11 << shift)
}

/// The buffer table at the start of the packet RAM: four half-words per endpoint.
pub const fn address_in(endpoint: usize) -> usize {
    8 * endpoint
}
pub const fn count_in(endpoint: usize) -> usize {
    8 * endpoint + 2
}
pub const fn address_out(endpoint: usize) -> usize {
    8 * endpoint + 4
}
pub const fn count_out(endpoint: usize) -> usize {
    8 * endpoint + 6
}
/// Received bytes in the count of an OUT buffer; the buffer's size stands above them.
pub const COUNT_RECEIVED: u16 = 0x3ff;
