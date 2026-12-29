//! The USB device of the loader: endpoint 0 and one serial function (CDC), on the driver
//! `usb` of the chip's USB block.
//! It has no data buffer of its own: an OUT packet stays in the endpoint (which answers NAK) until
//! `read` takes it, and `write` loads one IN packet. Everything runs inside `poll`, on the caller's
//! pass; nothing waits.

mod descriptors;

pub use crate::usb::DATA_PACKET_BYTES;
use crate::usb::registers::Registers;
use crate::usb::{
    COMM_IN, COMM_PACKET_BYTES, CONTROL_IN, CONTROL_OUT, CONTROL_PACKET_BYTES, ControlPacket,
    DATA_IN, DATA_OUT, ENDPOINTS, Endpoint, Event, Usb,
};

const COMM_INTERVAL_MS: u8 = 255;

const INTERFACES: u16 = 2;
/// Value of the one configuration.
const CONFIGURATION: u8 = 1;
/// After this many full packets in a row one goes out a byte short, so a host that hands data on
/// only at a short packet gets it during a long write.
const FULL_PACKETS_IN_A_ROW: u8 = 10;
/// 9600 baud, 1 stop bit, no parity, 8 data bits, in the layout of SET_LINE_CODING.
const DEFAULT_LINE_CODING: [u8; 7] = [0x80, 0x25, 0, 0, 0, 0, 8];

/// Endpoints of the interfaces 0 (CDC control) and 1 (serial data).
const INTERFACE_ENDPOINTS: [&[Endpoint]; INTERFACES as usize] = [&[COMM_IN], &[DATA_OUT, DATA_IN]];

/// bmRequestType: direction, type and recipient.
mod recipient {
    pub const TO_DEVICE: u8 = 0x00;
    pub const TO_INTERFACE: u8 = 0x01;
    pub const TO_ENDPOINT: u8 = 0x02;
    pub const TO_CLASS_INTERFACE: u8 = 0x21;
    pub const FROM_DEVICE: u8 = 0x80;
    pub const FROM_INTERFACE: u8 = 0x81;
    pub const FROM_ENDPOINT: u8 = 0x82;
    pub const FROM_CLASS_INTERFACE: u8 = 0xa1;
}
use recipient::*;

/// bRequest of the standard requests (USB 2.0 table 9-4) and of the CDC class.
mod request {
    pub const GET_STATUS: u8 = 0;
    pub const CLEAR_FEATURE: u8 = 1;
    pub const SET_FEATURE: u8 = 3;
    pub const SET_ADDRESS: u8 = 5;
    pub const GET_DESCRIPTOR: u8 = 6;
    pub const GET_CONFIGURATION: u8 = 8;
    pub const SET_CONFIGURATION: u8 = 9;
    pub const GET_INTERFACE: u8 = 10;
    pub const SET_INTERFACE: u8 = 11;
    pub const SEND_ENCAPSULATED_COMMAND: u8 = 0x00;
    pub const SET_LINE_CODING: u8 = 0x20;
    pub const GET_LINE_CODING: u8 = 0x21;
    pub const SET_CONTROL_LINE_STATE: u8 = 0x22;
}
use request::*;

/// Feature selector of SET_FEATURE and CLEAR_FEATURE.
const ENDPOINT_HALT: u16 = 0;
/// Data terminal ready in wValue of SET_CONTROL_LINE_STATE.
const LINE_STATE_DTR: u16 = 1;

/// The device states of USB 2.0 9.1.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum State {
    Default,
    Addressed,
    Configured,
    Suspended,
}

/// The SETUP packet of a control transfer.
#[derive(Clone, Copy)]
struct Setup {
    request_type: u8,
    request: u8,
    value: u16,
    index: u16,
    length: u16,
}

impl Setup {
    fn parse(packet: [u8; 8]) -> Self {
        let [request_type, request, v0, v1, i0, i1, l0, l1] = packet;
        Setup {
            request_type,
            request,
            value: u16::from_le_bytes([v0, v1]),
            index: u16::from_le_bytes([i0, i1]),
            length: u16::from_le_bytes([l0, l1]),
        }
    }

    fn is_in(&self) -> bool {
        self.request_type & FROM_DEVICE != 0
    }

    /// The endpoint in wIndex, if the device has it.
    fn endpoint(&self) -> Option<Endpoint> {
        ENDPOINTS.into_iter().find(|endpoint| u16::from(endpoint.address()) == self.index)
    }
}

/// Where the control transfer on endpoint 0 is.
#[derive(Clone, Copy)]
enum Transfer {
    /// No transfer, or a refused one (both directions halted until the next SETUP).
    Idle,
    /// An IN packet is loaded; `rest` follows it, then a zero-length packet if `ends_short` and the
    /// last one is full.
    DataIn { rest: &'static [u8], ends_short: bool },
    /// The last IN packet is loaded, the host's status packet follows.
    StatusOut,
    /// `missing` bytes are still to come; `data` holds the first packet, no request needs more.
    DataOut { setup: Setup, data: Option<ControlPacket>, missing: u16 },
    /// The status packet is loaded; a new device address counts from its end.
    StatusIn { address: Option<u8> },
}

/// Endpoint 0 and the serial port on the USB block `R`.
pub struct SerialDevice<R> {
    usb: Usb<R>,
    /// Never `Suspended`: a suspend lies over it, a resume brings it back.
    state: State,
    transfer: Transfer,
    line_coding: [u8; 7],
    dtr: bool,
    /// Full data packets since the last short one.
    full_packets: u8,
}

impl<R: Registers> SerialDevice<R> {
    /// Starts the USB block.
    pub fn new(registers: R) -> Self {
        SerialDevice {
            usb: Usb::start(registers),
            state: State::Default,
            transfer: Transfer::Idle,
            line_coding: DEFAULT_LINE_CODING,
            dtr: false,
            full_packets: 0,
        }
    }

    pub fn state(&self) -> State {
        if self.usb.suspended() { State::Suspended } else { self.state }
    }

    /// The host holds the port open (data terminal ready).
    pub fn dtr(&self) -> bool {
        self.dtr
    }

    /// Takes one received packet; `None` without one. The endpoint answers NAK from the packet's
    /// arrival until this call, so none is lost.
    pub fn read(&mut self, buffer: &mut [u8; DATA_PACKET_BYTES]) -> Option<usize> {
        self.usb.read_data(buffer).filter(|&count| count != 0)
    }

    /// Loads the next packet of `data` and returns its length; `None` while the packet before it
    /// waits for the host.
    pub fn write(&mut self, data: &[u8]) -> Option<usize> {
        let limit = DATA_PACKET_BYTES - usize::from(self.full_packets >= FULL_PACKETS_IN_A_ROW);
        let packet = data.get(..limit).unwrap_or(data);
        if packet.is_empty() || !self.usb.write_data(packet) {
            return None;
        }
        self.full_packets =
            if packet.len() == DATA_PACKET_BYTES { self.full_packets + 1 } else { 0 };
        Some(packet.len())
    }

    /// True once every written byte is in the endpoint and the write has its short end: after a
    /// full packet this loads a zero-length one. The last packet may still wait for the host.
    pub fn flush(&mut self) -> bool {
        if self.full_packets == 0 {
            return true;
        }
        if self.usb.write_data(&[]) {
            self.full_packets = 0;
        }
        false
    }

    /// True once `flush` is true and the host has taken the last packet: the whole write left the
    /// port.
    pub fn sent(&self) -> bool {
        self.full_packets == 0 && self.usb.data_sent()
    }

    /// Serves the next bus event; called on every pass.
    pub fn poll(&mut self) {
        match self.usb.poll() {
            None => {}
            Some(Event::Reset) => self.reset(),
            Some(Event::Setup(packet)) => self.receive_setup(Setup::parse(packet)),
            Some(Event::Control { received, sent }) => {
                // an OUT packet that is answered ends the transfer of the IN packet
                let answered = received.is_some_and(|packet| self.receive_control_data(packet));
                if sent && !answered {
                    self.control_packet_sent();
                }
            }
        }
    }

    fn reset(&mut self) {
        self.state = State::Default;
        self.transfer = Transfer::Idle;
        self.line_coding = DEFAULT_LINE_CODING;
        self.dtr = false;
        self.full_packets = 0;
    }

    fn receive_setup(&mut self, setup: Setup) {
        self.restart_endpoints(setup);
        if setup.is_in() {
            self.answer(setup);
        } else if setup.length == 0 {
            self.execute(setup, &[]);
        } else {
            self.transfer = Transfer::DataOut { setup, data: None, missing: setup.length };
        }
    }

    /// The restarts of USB 2.0 9.1.1.5 and 9.4.5: DATA0 for the endpoint whose halt is cleared
    /// (`execute` ends the halt itself), DATA0 and no halt for all endpoints of a configuration or
    /// an interface that is set. They come before the request is judged: a host that sent it
    /// starts over with DATA0 also when it is refused.
    fn restart_endpoints(&mut self, setup: Setup) {
        let restarted: &[&[Endpoint]] = match (setup.request_type, setup.request, setup.value) {
            (TO_ENDPOINT, CLEAR_FEATURE, ENDPOINT_HALT) => {
                if let Some(endpoint) = setup.endpoint().filter(|e| !e.is_control()) {
                    self.usb.restart_toggle(endpoint);
                }
                return;
            }
            (TO_DEVICE, SET_CONFIGURATION, _) => &INTERFACE_ENDPOINTS,
            (TO_INTERFACE, SET_INTERFACE, 0) => {
                INTERFACE_ENDPOINTS.get(usize::from(setup.index)).map_or(&[], core::slice::from_ref)
            }
            _ => return,
        };
        for &endpoint in restarted.iter().copied().flatten() {
            self.usb.restart_toggle(endpoint);
            self.usb.set_halt(endpoint, false);
        }
    }

    /// An OUT packet on endpoint 0 that is no SETUP. True: it completed a request, which now has
    /// its answer.
    fn receive_control_data(&mut self, (packet, count): ControlPacket) -> bool {
        match self.transfer {
            Transfer::DataOut { setup, data, missing } => {
                let (data, length) = data.unwrap_or((packet, count));
                let missing = missing.saturating_sub(count as u16);
                if missing == 0 {
                    self.execute(setup, data.get(..length).unwrap_or(&[]));
                    return true;
                }
                self.transfer = Transfer::DataOut { setup, data: Some((data, length)), missing };
            }
            // the status packet; the host may send it before it has read all the data
            Transfer::DataIn { .. } | Transfer::StatusOut => self.transfer = Transfer::Idle,
            Transfer::Idle | Transfer::StatusIn { .. } => self.refuse(),
        }
        false
    }

    /// The host has collected the loaded packet of endpoint 0.
    fn control_packet_sent(&mut self) {
        match self.transfer {
            Transfer::DataIn { rest, ends_short } => self.send_descriptor(rest, ends_short),
            Transfer::StatusIn { address } => {
                if let Some(address) = address {
                    self.usb.set_device_address(address);
                    self.state = State::Addressed;
                }
                self.transfer = Transfer::Idle;
            }
            Transfer::Idle | Transfer::StatusOut | Transfer::DataOut { .. } => {}
        }
    }

    /// A request that reads.
    fn answer(&mut self, setup: Setup) {
        match (setup.request_type, setup.request) {
            (FROM_DEVICE, GET_DESCRIPTOR) => match descriptors::find(setup.value, setup.index) {
                Some(descriptor) => {
                    let part = descriptor.get(..usize::from(setup.length));
                    self.send_descriptor(part.unwrap_or(descriptor), part.is_none());
                }
                None => self.refuse(),
            },
            // not self powered, no remote wake-up
            (FROM_DEVICE, GET_STATUS) => self.send(setup, &[0, 0]),
            (FROM_INTERFACE, GET_STATUS) if setup.index < INTERFACES => self.send(setup, &[0, 0]),
            (FROM_ENDPOINT, GET_STATUS) => match setup.endpoint() {
                Some(endpoint) => {
                    let halted = self.usb.halted(endpoint);
                    self.send(setup, &[u8::from(halted), 0]);
                }
                None => self.refuse(),
            },
            (FROM_DEVICE, GET_CONFIGURATION) => {
                let configured = self.state == State::Configured;
                self.send(setup, &[if configured { CONFIGURATION } else { 0 }]);
            }
            // no interface has an alternate setting
            (FROM_INTERFACE, GET_INTERFACE) if setup.index < INTERFACES => self.send(setup, &[0]),
            (FROM_CLASS_INTERFACE, GET_LINE_CODING) if setup.index == 0 => {
                let line_coding = self.line_coding;
                self.send(setup, &line_coding);
            }
            _ => self.refuse(),
        }
    }

    /// A request that writes, with the first packet of its data stage.
    fn execute(&mut self, setup: Setup, data: &[u8]) {
        let mut address = None;
        match (setup.request_type, setup.request, setup.value) {
            (TO_DEVICE, SET_ADDRESS, 1..=127) => address = Some(setup.value as u8),
            (TO_DEVICE, SET_CONFIGURATION, 0) => {
                if self.state == State::Configured {
                    self.state = State::Addressed;
                }
            }
            (TO_DEVICE, SET_CONFIGURATION, value) if value == u16::from(CONFIGURATION) => {
                self.state = State::Configured;
            }
            (TO_ENDPOINT, CLEAR_FEATURE | SET_FEATURE, ENDPOINT_HALT) => {
                let Some(endpoint) = setup.endpoint() else {
                    return self.refuse();
                };
                self.usb.set_halt(endpoint, setup.request == SET_FEATURE);
            }
            (TO_INTERFACE, SET_INTERFACE, 0) if setup.index < INTERFACES => {}
            // the class requires an answer; there is no command to carry out
            (TO_CLASS_INTERFACE, SEND_ENCAPSULATED_COMMAND, _) if setup.index == 0 => {}
            (TO_CLASS_INTERFACE, SET_LINE_CODING, _) if setup.index == 0 => {
                let Some(line_coding) = data.first_chunk() else {
                    return self.refuse();
                };
                self.line_coding = *line_coding; // for GET_LINE_CODING only: there is no line
            }
            (TO_CLASS_INTERFACE, SET_CONTROL_LINE_STATE, value) if setup.index == 0 => {
                self.dtr = value & LINE_STATE_DTR != 0;
            }
            _ => return self.refuse(),
        }
        self.usb.write_control(&[]);
        self.transfer = Transfer::StatusIn { address };
    }

    /// An answer that fits one packet and is shorter than it.
    fn send(&mut self, setup: Setup, answer: &[u8]) {
        self.usb.write_control(answer.get(..usize::from(setup.length)).unwrap_or(answer));
        self.transfer = Transfer::StatusOut;
    }

    /// Loads the next packet of a descriptor. `ends_short`: the host asked for more than there is,
    /// so a packet that is not full must end the data stage.
    fn send_descriptor(&mut self, data: &'static [u8], ends_short: bool) {
        let (packet, rest) = data.split_at_checked(CONTROL_PACKET_BYTES).unwrap_or((data, &[]));
        self.usb.write_control(packet);
        let last = rest.is_empty() && !(ends_short && packet.len() == CONTROL_PACKET_BYTES);
        self.transfer =
            if last { Transfer::StatusOut } else { Transfer::DataIn { rest, ends_short } };
    }

    /// Endpoint 0 answers STALL in both directions until the next SETUP.
    fn refuse(&mut self) {
        self.transfer = Transfer::Idle;
        self.usb.set_halt(CONTROL_OUT, true);
        self.usb.set_halt(CONTROL_IN, true);
    }
}
