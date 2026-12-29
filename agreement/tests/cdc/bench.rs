//! The two USB devices of these tests on the register model of `usbd`, polled as the run loop does,
//! and the host's side of a transfer: `OldPair` = usb-device and usbd-serial, the reference;
//! `NewDevice` = the loader's own.

use std::cell::Cell;

use ramloader::cdc::{DATA_PACKET_BYTES, SerialDevice, State};
use ramloader::usb::registers::Registers;
use usb_device::device::{
    StringDescriptors, UsbDevice, UsbDeviceBuilder, UsbDeviceState, UsbVidPid,
};
use usb_device::{Result, UsbError};
use usbd::{Hardware, Peripheral};
use usbd_serial::{SerialPort, USB_CLASS_CDC};

use crate::model::{Handshake, UsbdModel, Variant, all_variants, leaked_peripheral};

pub const DATA: usize = 2;
type ModelBus = usbd::UsbBus<UsbdModel>;
type Store = [u8; DATA_PACKET_BYTES];

/// What the run loop uses of a device.
pub trait Port {
    fn new(peripheral: &'static Peripheral<UsbdModel>) -> Self;
    fn poll(&mut self);
    fn configured(&self) -> bool;
    fn dtr(&self) -> bool;
    fn read(&mut self, buffer: &mut Store) -> Result<usize>;
    fn write(&mut self, data: &[u8]) -> Result<usize>;
    fn flush(&mut self) -> Result<()>;
}

pub struct OldPair {
    peripheral: &'static Peripheral<UsbdModel>,
    device: UsbDevice<'static, ModelBus>,
    serial: SerialPort<'static, ModelBus, Store, Store>,
}

impl Port for OldPair {
    fn new(peripheral: &'static Peripheral<UsbdModel>) -> Self {
        let bus: &'static _ = Box::leak(Box::new(ModelBus::new(peripheral)));
        let serial = SerialPort::new_with_store(bus, [0; 64], [0; 64]);
        let device = UsbDeviceBuilder::new(bus, UsbVidPid(0x5345, 0x1236))
            .device_class(USB_CLASS_CDC)
            .strings(&[StringDescriptors::default()
                .manufacturer("Re:OWON")
                .product("HDS307S loader")
                .serial_number("LOADER")])
            .unwrap()
            .build();
        OldPair { peripheral, device, serial }
    }
    fn poll(&mut self) {
        self.peripheral.on_interrupt();
        self.device.poll(&mut [&mut self.serial]);
    }
    fn configured(&self) -> bool {
        self.device.state() == UsbDeviceState::Configured
    }
    fn dtr(&self) -> bool {
        self.serial.dtr()
    }
    fn read(&mut self, buffer: &mut Store) -> Result<usize> {
        self.serial.read(buffer)
    }
    fn write(&mut self, data: &[u8]) -> Result<usize> {
        self.serial.write(data)
    }
    fn flush(&mut self) -> Result<()> {
        self.serial.flush()
    }
}

/// The register model as the loader's driver sees it.
pub struct ModelRegisters(&'static UsbdModel);

impl Registers for ModelRegisters {
    fn read(&self, offset: usize) -> u16 {
        self.0.read_register(offset)
    }
    fn write(&mut self, offset: usize, value: u16) {
        self.0.write_register(offset, value);
    }
    fn read_packet_ram(&self, address: usize) -> u16 {
        Hardware::read_packet_ram(self.0, address)
    }
    fn write_packet_ram(&mut self, address: usize, value: u16) {
        Hardware::write_packet_ram(self.0, address, value);
    }
    fn enable_clock(&mut self) {
        Hardware::enable_clock(self.0);
    }
    fn startup_delay(&mut self) {
        Hardware::startup_delay(self.0);
    }
}

pub struct NewDevice(SerialDevice<ModelRegisters>);

impl NewDevice {
    pub fn state(&self) -> State {
        self.0.state()
    }
}

impl Port for NewDevice {
    fn new(peripheral: &'static Peripheral<UsbdModel>) -> Self {
        NewDevice(SerialDevice::new(ModelRegisters(peripheral.hardware())))
    }
    fn poll(&mut self) {
        self.0.poll();
    }
    fn configured(&self) -> bool {
        self.0.state() == State::Configured
    }
    fn dtr(&self) -> bool {
        self.0.dtr()
    }
    fn read(&mut self, buffer: &mut Store) -> Result<usize> {
        self.0.read(buffer).ok_or(UsbError::WouldBlock)
    }
    fn write(&mut self, data: &[u8]) -> Result<usize> {
        self.0.write(data).ok_or(UsbError::WouldBlock)
    }
    fn flush(&mut self) -> Result<()> {
        self.0.flush().then_some(()).ok_or(UsbError::WouldBlock)
    }
}

thread_local! {
    /// How the chip of this thread's benches treats a SETUP while a reception is pending.
    static VARIANT: Cell<Variant> = Cell::new(all_variants()[0]);
}

/// Runs `test` once on every variant of the register model.
pub fn for_every_variant(test: impl Fn()) {
    for variant in all_variants() {
        println!("{variant:?}");
        VARIANT.set(variant);
        test();
    }
}

/// A transfer the device refused.
#[derive(Debug, PartialEq, Eq)]
pub struct Stalled;

/// Passes after which a device that answers nothing has failed.
const PASSES: usize = 20;

pub struct Bench<P> {
    peripheral: &'static Peripheral<UsbdModel>,
    pub port: P,
}

impl<P: Port> Bench<P> {
    /// A device after its first bus reset.
    pub fn new() -> Self {
        let peripheral = leaked_peripheral(VARIANT.get());
        let mut bench = Bench { peripheral, port: P::new(peripheral) };
        bench.bus_reset();
        bench
    }

    /// A device with address and configuration, its port held open by the host.
    pub fn opened() -> Self {
        let mut bench = Self::new();
        bench.control_out([0x00, 5, 7, 0, 0, 0, 0, 0], &[]).unwrap();
        bench.configure();
        bench.control_out([0x21, 0x22, 3, 0, 0, 0, 0, 0], &[]).unwrap();
        assert!(bench.port.configured() && bench.port.dtr());
        bench
    }

    pub fn configure(&mut self) {
        self.control_out([0x00, 9, 1, 0, 0, 0, 0, 0], &[]).unwrap();
        self.model().host_set_configuration();
    }

    pub fn model(&self) -> &'static UsbdModel {
        self.peripheral.hardware()
    }

    /// The USB part of a pass of the run loop.
    pub fn pass(&mut self) {
        self.port.poll();
    }

    pub fn bus_reset(&mut self) {
        self.model().host_bus_reset();
        self.pass();
    }

    /// The device address register, without its enable bit.
    pub fn address(&self) -> u16 {
        self.model().read_register(usbd::registers::DEVICE_ADDRESS)
            & usbd::registers::DEVICE_ADDRESS_MASK
    }

    pub fn setup(&mut self, packet: [u8; 8]) {
        assert_eq!(self.model().host_setup(0, packet), Handshake::Ack, "a SETUP is never refused");
        self.pass();
    }

    /// The next answer of `endpoint` to an IN token that is not NAK.
    pub fn collect(&mut self, endpoint: usize) -> std::result::Result<Vec<u8>, Stalled> {
        for _ in 0..PASSES {
            let answer = self.model().host_in(endpoint);
            self.pass();
            match answer {
                Handshake::Data(data) => return Ok(data),
                Handshake::Stall => return Err(Stalled),
                Handshake::Nak => {}
                other => panic!("endpoint {endpoint}: {other:?}"),
            }
        }
        panic!("endpoint {endpoint}: only NAK");
    }

    pub fn send(&mut self, endpoint: usize, data: &[u8]) -> std::result::Result<(), Stalled> {
        for _ in 0..PASSES {
            let answer = self.model().host_out(endpoint, data);
            self.pass();
            match answer {
                Handshake::Ack => return Ok(()),
                Handshake::Stall => return Err(Stalled),
                Handshake::Nak => {}
                other => panic!("endpoint {endpoint}: {other:?}"),
            }
        }
        panic!("endpoint {endpoint}: only NAK");
    }

    /// A control transfer that reads: the packets of the data stage, as the host gets them.
    pub fn control_in(&mut self, packet: [u8; 8]) -> std::result::Result<Vec<Vec<u8>>, Stalled> {
        let wanted = usize::from(u16::from_le_bytes([packet[6], packet[7]]));
        self.setup(packet);
        let mut packets = Vec::new();
        loop {
            packets.push(self.collect(0)?);
            if packets.last().unwrap().len() < 8 || packets.concat().len() >= wanted {
                self.send(0, &[])?;
                return Ok(packets);
            }
        }
    }

    /// A control transfer that writes `data`.
    pub fn control_out(
        &mut self,
        packet: [u8; 8],
        data: &[u8],
    ) -> std::result::Result<(), Stalled> {
        self.setup(packet);
        for part in data.chunks(8) {
            self.send(0, part)?;
        }
        assert_eq!(self.collect(0)?, [], "the status packet is empty");
        Ok(())
    }

    /// Sends `reply` as the run loop does (write, then flush); the packets the host gets. It reads
    /// once the device can take no more: usbd-serial puts a zero-length packet into the middle of a
    /// reply when the host is faster than the next write.
    pub fn send_reply(&mut self, reply: &[u8]) -> Vec<Vec<u8>> {
        let mut sent = 0;
        let mut flushed = false;
        let mut packets = Vec::new();
        for _ in 0..PASSES + reply.len() {
            if sent < reply.len() {
                match self.port.write(&reply[sent..]) {
                    Ok(count) => {
                        sent += count;
                        self.pass();
                        continue;
                    }
                    Err(error) => assert_eq!(error, UsbError::WouldBlock),
                }
            } else if !flushed {
                flushed = self.port.flush().is_ok();
            }
            match self.model().host_in(DATA) {
                Handshake::Data(data) => packets.push(data),
                Handshake::Nak if flushed => return packets,
                Handshake::Nak => {}
                other => panic!("data endpoint: {other:?}"),
            }
            self.pass();
        }
        panic!("the reply does not end");
    }
}
