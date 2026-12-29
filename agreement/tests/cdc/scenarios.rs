//! The cases around a transfer: both devices get the same steps of the host, with the poll where
//! the step list has one, and must show the host the same.

use super::{GET_LINE_CODING, LINE_CODING_9600, SET_LINE_CODING, get_descriptor, halt};
use crate::bench::{Bench, DATA, NewDevice, OldPair, Port};
use crate::model::Handshake;

/// One step; the host's steps do not poll the device.
#[derive(Clone, Copy, Debug)]
enum Step {
    Setup([u8; 8]),
    In(usize),
    Out(usize, &'static [u8]),
    Reset,
    Suspend,
    Resume,
    Poll,
    /// The run loop takes received data.
    Read,
    /// The run loop sends a reply of this many bytes and the host collects it.
    Reply(usize),
}
use Step::*;

/// What a step shows: the handshake or the data, then address, configured, DTR and the toggles of
/// the data endpoint.
type Shown = (Vec<Handshake>, u16, bool, bool, (bool, bool));

fn run<P: Port>(steps: &[Step]) -> Vec<Shown> {
    let mut bench = Bench::<P>::opened();
    let model = bench.model();
    let mut shown = Vec::new();
    for &step in steps {
        let mut seen = Vec::new();
        match step {
            Setup(packet) => seen.push(model.host_setup(0, packet)),
            In(endpoint) => seen.push(model.host_in(endpoint)),
            Out(endpoint, data) => seen.push(model.host_out(endpoint, data)),
            Reset => model.host_bus_reset(),
            Suspend => model.host_suspend(),
            Resume => model.host_resume(),
            Poll => bench.pass(),
            Read => {
                let mut buffer = [0; 64];
                if let Ok(count) = bench.port.read(&mut buffer) {
                    seen.push(Handshake::Data(buffer[..count].to_vec()));
                }
            }
            Reply(length) => {
                let reply: Vec<u8> = (0..length).map(|byte| byte as u8).collect();
                seen.extend(bench.send_reply(&reply).into_iter().map(Handshake::Data));
            }
        }
        let port = &bench.port;
        let toggles = model.device_toggles(DATA);
        shown.push((seen, bench.address(), port.configured(), port.dtr(), toggles));
    }
    shown
}

/// Both devices show the same in every step; the answers of the loader's own.
fn same(steps: &[Step]) -> Vec<Vec<Handshake>> {
    let new = run::<NewDevice>(steps);
    for (index, (new, old)) in new.iter().zip(&run::<OldPair>(steps)).enumerate() {
        assert_eq!(new, old, "step {index}, {:?}", steps[index]);
    }
    new.into_iter().map(|shown| shown.0).collect()
}

const DEVICE: [u8; 8] = get_descriptor(1, 0, 0, 18);
/// Its answer is one short packet.
const DEVICE_STATUS: [u8; 8] = [0x80, 0, 0, 0, 0, 0, 2, 0];
const CONFIGURE: [u8; 8] = [0, 9, 1, 0, 0, 0, 0, 0];
const ADDRESS_9: [u8; 8] = [0, 5, 9, 0, 0, 0, 0, 0];
const CLOSE: [u8; 8] = [0x21, 0x22, 0, 0, 0, 0, 0, 0];
const OPEN: [u8; 8] = [0x21, 0x22, 3, 0, 0, 0, 0, 0];

/// usb-device leaves the packet of the transfer before in the endpoint, and the host gets it as the
/// answer to its new request; the loader's device takes it back.
pub fn a_setup_during_a_pending_in_packet_gets_its_own_answer() {
    let steps = [Setup(DEVICE), Poll, Setup(GET_LINE_CODING), Poll, In(0)];
    let answers =
        [run::<NewDevice>(&steps), run::<OldPair>(&steps)].map(|shown| shown[4].0.clone());
    let device_start = vec![18, 1, 16, 2, 2, 0, 0, 8];
    assert_eq!(answers[0], [Handshake::Data(LINE_CODING_9600.to_vec())]);
    assert_eq!(answers[1], [Handshake::Data(device_start)]);
}

pub fn a_setup_right_after_a_collected_in_packet_gets_its_own_answer() {
    let seen = same(&[
        Setup(DEVICE_STATUS),
        Poll,
        In(0),
        Setup(GET_LINE_CODING),
        Poll,
        In(0),
        Poll,
        Out(0, &[]),
        Poll,
        Setup(DEVICE_STATUS),
        In(0),
        Poll,
        In(0),
        Setup(GET_LINE_CODING),
        Poll,
        In(0),
    ]);
    let line_coding = [Handshake::Data(LINE_CODING_9600.to_vec())];
    assert_eq!([&seen[5], &seen[15]], [&line_coding, &line_coding]);
}

pub fn a_bus_reset_in_the_middle_of_a_transfer_ends_it() {
    same(&[
        Setup(DEVICE),
        Poll,
        In(0),
        Poll,
        Reset,
        Poll,
        In(0),
        Setup(ADDRESS_9),
        Poll,
        Reset,
        Poll,
        In(0),
        Setup(SET_LINE_CODING),
        Poll,
        Out(0, &[1, 2]),
        Reset,
        Poll,
        In(0),
        In(DATA),
        Out(DATA, &[5]),
        Poll,
        Read,
        Setup(DEVICE),
        Poll,
        In(0),
        Poll,
        In(0),
        Poll,
        In(0),
        Poll,
        Out(0, &[]),
        Poll,
    ]);
}

pub fn a_suspended_bus_resumes_where_it_was() {
    let seen = same(&[
        Suspend,
        Poll,
        Poll,
        Resume,
        Poll,
        Out(DATA, &[1, 2]),
        Poll,
        Read,
        Suspend,
        Poll,
        Reset,
        Poll,
        Setup(DEVICE_STATUS),
        Poll,
        In(0),
        Poll,
        Suspend,
        Poll,
        Setup(GET_LINE_CODING),
        Poll,
        In(0),
        // the bus stopped and came back between two polls
        Suspend,
        Resume,
        Poll,
        Suspend,
        Reset,
        Poll,
        Setup(DEVICE_STATUS),
        Poll,
        In(0),
    ]);
    assert_eq!(seen[7], [Handshake::Data(vec![1, 2])]);
}

pub fn data_out_of_a_long_reply_and_its_closing_packet() {
    let seen = same(&[Reply(64), Reply(63), Reply(128), Reply(1), Reply(1000)]);
    assert_eq!(seen[0].len(), 2, "a full packet and an empty one");
    assert_eq!(seen[1].len(), 1, "a short packet ends the reply itself");
}

pub fn the_port_closes_and_opens_again() {
    let seen = same(&[
        Setup(CLOSE),
        Poll,
        In(0),
        Poll,
        Out(DATA, &[7]),
        Poll,
        Read,
        Setup(OPEN),
        Poll,
        In(0),
        Poll,
        Out(DATA, &[8, 9]),
        Poll,
        Read,
        Reply(70),
    ]);
    assert_eq!(seen[13], [Handshake::Data(vec![8, 9])]);
}

/// The loop is away for a flash erase: what the host did meanwhile meets one poll.
pub fn a_late_poll_answers_what_came_in_meanwhile() {
    same(&[
        Setup(DEVICE_STATUS),
        In(0),
        In(0),
        Poll,
        In(0),
        Poll,
        In(0),
        Poll,
        In(0),
        Poll,
        Out(0, &[]),
        Poll,
        // a reset, then the first SETUP, which the block does not answer yet
        Reset,
        Setup(DEVICE_STATUS),
        In(0),
        Poll,
        Setup(DEVICE_STATUS),
        Poll,
        In(0),
        Poll,
        Out(0, &[]),
        Poll,
        Setup(ADDRESS_9),
        Poll,
        In(0),
        Poll,
        Setup(CONFIGURE),
        Poll,
        In(0),
        Poll,
        Setup(CONFIGURE),
        Poll,
        In(0),
        Poll,
        Out(DATA, &[3]),
        Suspend,
        Resume,
        Poll,
        Poll,
        Read,
    ]);
}

/// A SETUP on top of a status packet no poll has seen. A chip that stores it without its flag also
/// while the endpoint answers NAK leaves the old pair deaf from here on, so the loader's own is
/// held to the outcome: the next request has its answer.
pub fn a_setup_over_an_unseen_status_packet_does_not_stop_the_device() {
    let seen: Vec<_> = run::<NewDevice>(&[
        Setup(DEVICE_STATUS),
        Poll,
        In(0),
        Poll,
        Out(0, &[]),
        Setup(GET_LINE_CODING),
        Poll,
        Poll,
        In(0),
        Poll,
        Setup(DEVICE_STATUS),
        Poll,
        In(0),
    ]);
    assert_eq!(seen[12].0, [Handshake::Data(vec![0, 0])]);
}

pub fn halts_and_toggles_change_together() {
    same(&[
        Out(DATA, &[1]),
        Poll,
        Read,
        Reply(5),
        Setup(halt(0x02, true)),
        Poll,
        In(0),
        Poll,
        Out(DATA, &[2]),
        Setup(halt(0x82, true)),
        Poll,
        In(0),
        Poll,
        In(DATA),
        Setup(halt(0x02, false)),
        Poll,
        In(0),
        Poll,
        Setup(halt(0x82, false)),
        Poll,
        In(0),
        Poll,
        Setup(halt(0x82, true)),
        Poll,
        In(0),
        Poll,
        Setup(CONFIGURE),
        Poll,
        In(0),
        Poll,
        In(DATA),
        Setup([0, 9, 2, 0, 0, 0, 0, 0]),
        Poll,
        In(0),
        Out(0, &[1]),
        Setup(DEVICE),
        Poll,
        In(0),
    ]);
}

/// The old pair copies a packet out of the endpoint at once, the loader's leaves it there: the
/// host's second packet waits in the host, not in a buffer. The data and its order are the same.
pub fn packets_sent_while_one_is_unread_all_arrive_in_order() {
    fn received<P: Port>() -> Vec<u8> {
        let mut bench = Bench::<P>::opened();
        let mut received = Vec::new();
        let mut packets = [vec![1; 64], vec![2; 64], vec![3; 10]].into_iter().peekable();
        for pass in 0..40 {
            let taken = packets.peek().map(|packet| bench.model().host_out(DATA, packet));
            if taken == Some(Handshake::Ack) {
                packets.next();
            }
            bench.pass();
            let mut buffer = [0; 64];
            let count = if pass % 5 == 4 { bench.port.read(&mut buffer).unwrap_or(0) } else { 0 };
            received.extend(&buffer[..count]);
        }
        received
    }
    let sent = [vec![1; 64], vec![2; 64], vec![3; 10]].concat();
    assert_eq!(received::<NewDevice>(), sent);
    assert_eq!(received::<OldPair>(), sent);
}
