//! Polling driver of the chip's USB device block with the loader's three endpoints: control 0,
//! interrupt IN 1 and the bulk pair 2. It enables no interrupt and keeps no copy of an event: the
//! block's own flags hold it until `poll` or `read_data` takes it, however late that call comes.

pub mod registers;

use registers::*;

pub const CONTROL_PACKET_BYTES: usize = 8;
pub const COMM_PACKET_BYTES: usize = 8;
/// Largest packet of the bulk pair.
pub const DATA_PACKET_BYTES: usize = 64;

const CONTROL_ENDPOINT: usize = 0;
const COMM_ENDPOINT: usize = 1;
const DATA_ENDPOINT: usize = 2;

/// One direction of an endpoint.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub struct Endpoint {
    number: usize,
    direction: Direction,
}

pub const CONTROL_OUT: Endpoint = Endpoint { number: CONTROL_ENDPOINT, direction: Direction::Out };
pub const CONTROL_IN: Endpoint = Endpoint { number: CONTROL_ENDPOINT, direction: Direction::In };
pub const COMM_IN: Endpoint = Endpoint { number: COMM_ENDPOINT, direction: Direction::In };
pub const DATA_OUT: Endpoint = Endpoint { number: DATA_ENDPOINT, direction: Direction::Out };
pub const DATA_IN: Endpoint = Endpoint { number: DATA_ENDPOINT, direction: Direction::In };
pub const ENDPOINTS: [Endpoint; 5] = [CONTROL_OUT, CONTROL_IN, COMM_IN, DATA_OUT, DATA_IN];

impl Endpoint {
    pub const fn is_control(self) -> bool {
        self.number == CONTROL_ENDPOINT
    }

    /// bEndpointAddress: the number, bit 7 set for IN.
    pub const fn address(self) -> u8 {
        self.number as u8 | if matches!(self.direction, Direction::In) { 0x80 } else { 0 }
    }
}

/// Type and the answers after a bus reset (OUT, IN) of the endpoints 0, 1 and 2.
const AFTER_RESET: [(u16, Answer, Answer); 3] = [
    (TYPE_CONTROL, Answer::Ready, Answer::Nak),
    (TYPE_INTERRUPT, Answer::Disabled, Answer::Nak),
    (TYPE_BULK, Answer::Ready, Answer::Nak),
];

// The packet buffers, behind the 64 bytes a buffer table of all eight endpoints takes.
const CONTROL_OUT_BUFFER: usize = 64;
const CONTROL_IN_BUFFER: usize = CONTROL_OUT_BUFFER + CONTROL_PACKET_BYTES;
const COMM_IN_BUFFER: usize = CONTROL_IN_BUFFER + CONTROL_PACKET_BYTES;
const DATA_OUT_BUFFER: usize = COMM_IN_BUFFER + COMM_PACKET_BYTES;
const DATA_IN_BUFFER: usize = DATA_OUT_BUFFER + DATA_PACKET_BYTES;
const _: () = assert!(DATA_IN_BUFFER + DATA_PACKET_BYTES <= 512, "the packet RAM has 512 bytes");

/// Size field of an OUT count: 4 units of 2 bytes, 2 units of 32 bytes (coded as one less).
const CONTROL_OUT_SIZE: u16 = 4 << 10;
const DATA_OUT_SIZE: u16 = 1 << 15 | 1 << 10;
const _: () = assert!(CONTROL_PACKET_BYTES == 4 * 2 && DATA_PACKET_BYTES == 2 * 32);

/// The buffer table: packet RAM address and value.
const BUFFERS: [(usize, u16); 10] = [
    (address_out(CONTROL_ENDPOINT), CONTROL_OUT_BUFFER as u16),
    (count_out(CONTROL_ENDPOINT), CONTROL_OUT_SIZE),
    (address_in(CONTROL_ENDPOINT), CONTROL_IN_BUFFER as u16),
    (count_in(CONTROL_ENDPOINT), 0),
    (address_in(COMM_ENDPOINT), COMM_IN_BUFFER as u16),
    (count_in(COMM_ENDPOINT), 0),
    (address_out(DATA_ENDPOINT), DATA_OUT_BUFFER as u16),
    (count_out(DATA_ENDPOINT), DATA_OUT_SIZE),
    (address_in(DATA_ENDPOINT), DATA_IN_BUFFER as u16),
    (count_in(DATA_ENDPOINT), 0),
];

/// One OUT packet of endpoint 0: its buffer and length.
pub type ControlPacket = ([u8; CONTROL_PACKET_BYTES], usize);

/// What `Usb::poll` found.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Event {
    /// A bus reset; the endpoints are set up again and empty, the device has address 0.
    Reset,
    /// A SETUP packet. It ends the transfer before it, a collected IN packet of that included.
    Setup([u8; CONTROL_PACKET_BYTES]),
    /// Endpoint 0: the OUT packet that came in, and whether the host collected the IN packet.
    Control { received: Option<ControlPacket>, sent: bool },
}

pub struct Usb<R> {
    registers: R,
    suspended: bool,
}

impl<R: Registers> Usb<R> {
    /// Starts the block. It answers the host from the first bus reset on.
    pub fn start(mut registers: R) -> Self {
        registers.enable_clock();
        for (address, value) in BUFFERS {
            registers.write_packet_ram(address, value);
        }
        registers.write(CONTROL, registers.read(CONTROL) & !CONTROL_POWER_DOWN);
        registers.startup_delay();
        registers.write(BUFFER_TABLE, 0);
        // The event flags are latched with these enable bits set. No interrupt comes of them: the
        // core has interrupts disabled.
        let enables = EVENT_RESET | EVENT_SUSPEND | EVENT_WAKEUP | EVENT_TRANSFER;
        let control = registers.read(CONTROL) & !CONTROL_FORCE_RESET;
        registers.write(CONTROL, control | enables);
        registers.write(EVENTS, 0);
        Usb { registers, suspended: false }
    }

    /// The host stopped the bus and has not used it since.
    pub fn suspended(&self) -> bool {
        self.suspended
    }

    /// Takes the next event. A data packet that came in is no event: `read_data` finds it.
    pub fn poll(&mut self) -> Option<Event> {
        let events = self.registers.read(EVENTS);
        if events & (EVENT_WAKEUP | EVENT_RESET) != 0 {
            // of a suspend and a wake-up in one look the live bus wins: a live bus taken for a
            // suspended one stops the block, the other mistake only leaves it running
            self.registers.write(EVENTS, !(EVENT_WAKEUP | EVENT_SUSPEND));
            self.resume();
        } else if events & EVENT_SUSPEND != 0 {
            self.registers.write(EVENTS, !EVENT_SUSPEND);
            self.registers.write(CONTROL, self.registers.read(CONTROL) | CONTROL_FORCE_SUSPEND);
            self.suspended = true;
            return None;
        } else if events & EVENT_TRANSFER != 0 && self.suspended {
            self.resume();
        }
        if events & EVENT_RESET != 0 {
            self.reset();
            return Some(Event::Reset);
        }
        if events & EVENT_TRANSFER == 0 {
            return None;
        }
        for endpoint in [COMM_ENDPOINT, DATA_ENDPOINT] {
            self.take_flags(endpoint, SENT); // `write_data` looks at the answer instead
        }
        self.poll_control()
    }

    fn poll_control(&mut self) -> Option<Event> {
        // before the packet is copied: the block stores a SETUP that comes in over a set RECEIVED
        // without its SETUP flag, or not at all
        let flags = self.take_flags(CONTROL_ENDPOINT, RECEIVED | SENT);
        let sent = flags & SENT != 0;
        if flags & RECEIVED == 0 {
            return sent.then_some(Event::Control { received: None, sent });
        }
        let setup = flags & SETUP != 0;
        let mut packet = [0; CONTROL_PACKET_BYTES];
        let count = self.received_bytes(CONTROL_ENDPOINT).min(packet.len());
        self.copy_out(CONTROL_OUT_BUFFER, &mut packet[..count]);
        if self.endpoint(CONTROL_ENDPOINT) & RECEIVED != 0 {
            // a SETUP came in during the copy, which may be torn: the next poll takes it
            return (sent && !setup).then_some(Event::Control { received: None, sent });
        }
        // a halt ends with the SETUP and holds for any other packet
        if setup || self.answer(CONTROL_OUT) == Answer::Nak {
            self.set_answer(CONTROL_OUT, Answer::Ready);
        }
        Some(if setup {
            Event::Setup(packet)
        } else {
            Event::Control { received: Some((packet, count)), sent }
        })
    }

    /// Loads an IN packet on endpoint 0. A packet of a transfer the host gave up may still wait
    /// there: it is taken back first.
    pub fn write_control(&mut self, packet: &[u8]) {
        if self.answer(CONTROL_IN) == Answer::Ready {
            self.set_answer(CONTROL_IN, Answer::Nak);
        }
        self.load(CONTROL_IN, CONTROL_IN_BUFFER, packet);
    }

    /// Takes the received data packet; `None` without one. From the packet's arrival to this call
    /// the endpoint answers NAK, so none is lost.
    pub fn read_data(&mut self, buffer: &mut [u8; DATA_PACKET_BYTES]) -> Option<usize> {
        if self.endpoint(DATA_ENDPOINT) & RECEIVED == 0 {
            return None;
        }
        let count = self.received_bytes(DATA_ENDPOINT).min(buffer.len());
        self.copy_out(DATA_OUT_BUFFER, &mut buffer[..count]);
        // the flag first: the next packet sets it again as soon as the endpoint is ready
        self.take_flags(DATA_ENDPOINT, RECEIVED);
        // a halt set since the packet came in stays: its end makes the endpoint ready
        if self.answer(DATA_OUT) == Answer::Nak {
            self.set_answer(DATA_OUT, Answer::Ready);
        }
        Some(count)
    }

    /// No loaded data packet waits for the host: the block set the endpoint back to NAK when the
    /// host took the last one.
    pub fn data_sent(&self) -> bool {
        self.answer(DATA_IN) == Answer::Nak
    }

    /// Loads a data packet of at most `DATA_PACKET_BYTES`. False: the one before it still waits for
    /// the host, or the endpoint is halted.
    pub fn write_data(&mut self, packet: &[u8]) -> bool {
        let free = self.data_sent();
        if free {
            self.load(DATA_IN, DATA_IN_BUFFER, packet);
        }
        free
    }

    pub fn set_device_address(&mut self, address: u8) {
        self.registers.write(DEVICE_ADDRESS, DEVICE_ENABLE | u16::from(address & 0x7f));
    }

    pub fn halted(&self, endpoint: Endpoint) -> bool {
        self.answer(endpoint) == Answer::Stall
    }

    /// Sets or ends the halt (STALL) of an endpoint. An unread OUT packet keeps its buffer.
    pub fn set_halt(&mut self, endpoint: Endpoint, halt: bool) {
        if self.halted(endpoint) == halt {
            return;
        }
        let unread = self.endpoint(endpoint.number) & RECEIVED != 0;
        self.set_answer(
            endpoint,
            match endpoint.direction {
                _ if halt => Answer::Stall,
                Direction::Out if !unread => Answer::Ready,
                _ => Answer::Nak,
            },
        );
    }

    /// The next packet of the endpoint is DATA0 (USB 2.0 9.1.1.5 and 9.4.5).
    pub fn restart_toggle(&mut self, endpoint: Endpoint) {
        let register = self.endpoint(endpoint.number);
        let toggle = match endpoint.direction {
            Direction::Out => TOGGLE_OUT,
            Direction::In => TOGGLE_IN,
        };
        // a written 1 flips the bit, so a set one goes to 0
        self.set_endpoint(endpoint.number, unchanged(register) | (register & toggle));
    }

    fn reset(&mut self) {
        self.registers.write(EVENTS, 0);
        self.registers.write(DEVICE_ADDRESS, DEVICE_ENABLE);
        for (number, (kind, out, r#in)) in AFTER_RESET.into_iter().enumerate() {
            let register = self.endpoint(number);
            // RECEIVED and SENT written 0: the packets before the reset are void
            let answers = answer_change(register, Direction::Out, out)
                | answer_change(register, Direction::In, r#in);
            self.set_endpoint(number, kind | number as u16 | answers);
        }
    }

    fn resume(&mut self) {
        let control = self.registers.read(CONTROL);
        self.registers.write(CONTROL, control & !CONTROL_FORCE_SUSPEND);
        self.suspended = false;
    }

    fn endpoint(&self, number: usize) -> u16 {
        self.registers.read(endpoint_register(number))
    }

    fn set_endpoint(&mut self, number: usize, value: u16) {
        self.registers.write(endpoint_register(number), value);
    }

    fn answer(&self, endpoint: Endpoint) -> Answer {
        answer(self.endpoint(endpoint.number), endpoint.direction)
    }

    fn set_answer(&mut self, endpoint: Endpoint, to: Answer) {
        let register = self.endpoint(endpoint.number);
        let change = answer_change(register, endpoint.direction, to);
        self.set_endpoint(endpoint.number, unchanged(register) | change);
    }

    /// Clears those of `flags` that are set and returns the register as it was. One that comes up
    /// meanwhile stays.
    fn take_flags(&mut self, number: usize, flags: u16) -> u16 {
        let register = self.endpoint(number);
        if register & flags != 0 {
            self.set_endpoint(number, unchanged(register) & !(register & flags));
        }
        register
    }

    fn received_bytes(&self, number: usize) -> usize {
        usize::from(self.registers.read_packet_ram(count_out(number)) & COUNT_RECEIVED)
    }

    fn copy_out(&self, address: usize, packet: &mut [u8]) {
        for (index, pair) in packet.chunks_mut(2).enumerate() {
            let word = self.registers.read_packet_ram(address + 2 * index).to_le_bytes();
            pair.copy_from_slice(&word[..pair.len()]);
        }
    }

    fn load(&mut self, endpoint: Endpoint, address: usize, packet: &[u8]) {
        for (index, pair) in packet.chunks(2).enumerate() {
            let word = [pair[0], pair.get(1).copied().unwrap_or(0)];
            self.registers.write_packet_ram(address + 2 * index, u16::from_le_bytes(word));
        }
        self.registers.write_packet_ram(count_in(endpoint.number), packet.len() as u16);
        self.set_answer(endpoint, Answer::Ready);
    }
}
