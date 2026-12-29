//! The loader's USB device (`ramloader::cdc`) on the register model of `usbd`: every request, the
//! serial data, and the same host script on it and on usb-device with usbd-serial.

mod bench;
#[path = "../client/mod.rs"]
mod client;
#[path = "../../../firmware/mcu/usbd/tests/model/mod.rs"]
mod model;
mod scenarios;

use bench::{Bench, DATA, NewDevice, OldPair, Port, Stalled};
use model::Handshake;
use ramloader::cdc::State;
use usb_device::UsbError;

type Device = Bench<NewDevice>;

const GET_LINE_CODING: [u8; 8] = [0xa1, 0x21, 0, 0, 0, 0, 7, 0];
const SET_LINE_CODING: [u8; 8] = [0x21, 0x20, 0, 0, 0, 0, 7, 0];
const LINE_CODING_9600: [u8; 7] = [0x80, 0x25, 0, 0, 0, 0, 8];

const fn get_descriptor(kind: u8, index: u8, language: u16, length: u8) -> [u8; 8] {
    let language = language.to_le_bytes();
    [0x80, 6, index, kind, language[0], language[1], length, 0]
}

fn get_status(recipient: u8, index: u8) -> [u8; 8] {
    [0x80 | recipient, 0, 0, 0, index, 0, 2, 0]
}

/// SET_FEATURE (`set`) or CLEAR_FEATURE of the endpoint's halt.
fn halt(endpoint: u8, set: bool) -> [u8; 8] {
    [0x02, if set { 3 } else { 1 }, 0, 0, endpoint, 0, 0, 0]
}

/// The host's script of the comparison: every answer in order.
fn enumeration<P: Port>() -> Vec<Result<Vec<Vec<u8>>, Stalled>> {
    let mut bench = Bench::<P>::new();
    let mut answers = vec![bench.control_in(get_descriptor(1, 0, 0, 64))];
    bench.control_out([0x00, 5, 7, 0, 0, 0, 0, 0], &[]).unwrap();
    for request in [
        get_descriptor(1, 0, 0, 18),
        get_descriptor(2, 0, 0, 9),
        get_descriptor(2, 0, 0, 67),
        get_descriptor(2, 0, 0, 255),
        get_descriptor(3, 0, 0, 255),
        get_descriptor(3, 1, 0x0409, 255),
        get_descriptor(3, 2, 0x0409, 255),
        get_descriptor(3, 3, 0x0409, 255),
        get_descriptor(3, 3, 0x0409, 2),
        get_descriptor(3, 4, 0x0409, 255), // no such string
        get_descriptor(3, 1, 0x0407, 255), // no such language
        get_descriptor(6, 0, 0, 10),       // device qualifier: full speed only
        get_descriptor(15, 0, 0, 5),       // binary object store
        get_descriptor(15, 0, 0, 255),
        get_status(0, 0),
        get_status(1, 1),
        get_status(2, 0x82),
        [0x80, 8, 0, 0, 0, 0, 1, 0],
        GET_LINE_CODING,
    ] {
        answers.push(bench.control_in(request));
    }
    bench.configure();
    answers.push(bench.control_in([0x80, 8, 0, 0, 0, 0, 1, 0]));
    answers.push(bench.control_in([0x81, 10, 0, 0, 1, 0, 1, 0]));
    answers
}

fn every_answer_equals_that_of_usb_device_and_usbd_serial() {
    let new = enumeration::<NewDevice>();
    for (answer, (new, old)) in new.iter().zip(&enumeration::<OldPair>()).enumerate() {
        assert_eq!(new, old, "answer {answer} of the script");
    }
    let length = |answer: usize| new[answer].as_ref().map(|packets| packets.concat().len());
    assert_eq!([0, 1, 2, 3, 4].map(length), [18, 18, 9, 67, 67].map(Ok), "device, configuration");
    assert_eq!([5, 6, 7, 8].map(length), [4, 16, 30, 14].map(Ok), "strings 0 to 3");
    assert_eq!(length(10), Err(&Stalled), "an unknown string");
    assert_eq!(new[6].as_ref().unwrap().len(), 3, "a full last packet: a zero-length one follows");
}

#[test]
fn the_javascript_client_asks_for_the_vendor_and_product_of_the_loader() {
    let device = Device::new().control_in(get_descriptor(1, 0, 0, 18)).unwrap().concat();
    let id = |at: usize| u16::from_le_bytes([device[at], device[at + 1]]);
    client::assert_entries("rl_wire.js", "USB", [("vendor", id(8)), ("product", id(10))]);
}

fn a_descriptor_cut_at_a_full_packet_ends_there() {
    let mut bench = Device::opened();
    for length in [8, 16] {
        let packets = bench.control_in(get_descriptor(1, 0, 0, length)).unwrap();
        assert_eq!(packets.concat().len(), usize::from(length));
        assert_eq!(bench.model().host_in(0), Handshake::Nak, "nothing follows it");
    }
    assert_eq!(bench.control_in(get_status(0, 0)).unwrap(), [[0, 0]]);
}

fn get_status_reports_a_halted_endpoint() {
    let mut bench = Device::opened();
    bench.control_out(halt(0x82, true), &[]).unwrap();
    assert_eq!(bench.control_in(get_status(2, 0x82)).unwrap(), [[1, 0]]);
    assert_eq!(bench.control_in(get_status(2, 0x02)).unwrap(), [[0, 0]], "the other direction");
    assert_eq!(bench.control_in(get_status(0, 0)).unwrap(), [[0, 0]], "device");
    assert_eq!(bench.control_in(get_status(1, 0)).unwrap(), [[0, 0]], "interface");
    assert_eq!(bench.control_in(get_status(1, 2)), Err(Stalled), "no such interface");
    assert_eq!(bench.control_in(get_status(2, 0x83)), Err(Stalled), "no such endpoint");
}

fn set_feature_halts_an_endpoint_and_clear_feature_ends_it() {
    let mut bench = Device::opened();
    bench.control_out(halt(0x02, true), &[]).unwrap();
    assert_eq!(bench.send(DATA, b"x"), Err(Stalled));
    bench.control_out(halt(0x02, false), &[]).unwrap();
    bench.model().host_clear_halt(DATA, false);
    bench.send(DATA, b"after").unwrap();
    let mut buffer = [0; 64];
    assert_eq!(bench.port.read(&mut buffer), Ok(5));
    bench.control_out(halt(0x82, true), &[]).unwrap();
    assert_eq!(bench.collect(DATA), Err(Stalled));
    bench.control_out(halt(0x82, false), &[]).unwrap();
    bench.model().host_clear_halt(DATA, true);
    assert_eq!(bench.send_reply(b"reply"), [b"reply"]);
    assert_eq!(bench.control_out(halt(0x03, true), &[]), Err(Stalled), "no such endpoint");
    let remote_wakeup = [0x00, 3, 1, 0, 0, 0, 0, 0];
    assert_eq!(bench.control_out(remote_wakeup, &[]), Err(Stalled), "not in the configuration");
}

fn set_address_takes_effect_after_its_status_stage() {
    let mut bench = Device::new();
    bench.setup([0x00, 5, 42, 0, 0, 0, 0, 0]);
    bench.pass();
    assert_eq!((bench.address(), bench.port.state()), (0, State::Default));
    assert_eq!(bench.collect(0).unwrap(), []);
    assert_eq!((bench.address(), bench.port.state()), (42, State::Addressed));
    assert_eq!(bench.control_out([0x00, 5, 128, 0, 0, 0, 0, 0], &[]), Err(Stalled));
    assert_eq!(bench.address(), 42, "128 is no address");
}

fn get_descriptor_refuses_what_the_device_does_not_have() {
    let mut bench = Device::opened();
    for (kind, index) in [(1, 1), (2, 1), (3, 4), (6, 0), (0x22, 0)] {
        assert_eq!(bench.control_in(get_descriptor(kind, index, 0x0409, 64)), Err(Stalled));
        assert_eq!(bench.control_in(get_descriptor(1, 0, 0, 18)).unwrap().concat().len(), 18);
    }
}

fn set_configuration_is_read_back_by_get_configuration() {
    let get = [0x80, 8, 0, 0, 0, 0, 1, 0];
    let set = |value| [0x00, 9, value, 0, 0, 0, 0, 0];
    let mut bench = Device::new();
    assert_eq!(bench.control_in(get).unwrap(), [[0]]);
    bench.control_out(set(0), &[]).unwrap();
    assert_eq!(bench.port.state(), State::Default);
    bench.control_out([0x00, 5, 7, 0, 0, 0, 0, 0], &[]).unwrap();
    bench.control_out(set(1), &[]).unwrap();
    assert_eq!(bench.control_in(get).unwrap(), [[1]]);
    assert_eq!(bench.port.state(), State::Configured);
    assert_eq!(bench.control_out(set(2), &[]), Err(Stalled));
    assert_eq!(bench.port.state(), State::Configured, "a refused value changes nothing");
    bench.control_out(set(0), &[]).unwrap();
    assert_eq!(bench.port.state(), State::Addressed);
}

fn the_interfaces_have_only_alternate_setting_0() {
    let mut bench = Device::opened();
    for interface in [0, 1] {
        assert_eq!(bench.control_in([0x81, 10, 0, 0, interface, 0, 1, 0]).unwrap(), [[0]]);
        bench.control_out([0x01, 11, 0, 0, interface, 0, 0, 0], &[]).unwrap();
        assert_eq!(bench.control_out([0x01, 11, 1, 0, interface, 0, 0, 0], &[]), Err(Stalled));
    }
    assert_eq!(bench.control_in([0x81, 10, 0, 0, 2, 0, 1, 0]), Err(Stalled));
    assert_eq!(bench.control_out([0x01, 11, 0, 0, 2, 0, 0, 0], &[]), Err(Stalled));
}

fn the_line_coding_reads_back_as_set() {
    let mut bench = Device::opened();
    assert_eq!(bench.control_in(GET_LINE_CODING).unwrap(), [LINE_CODING_9600]);
    let coding = [0x00, 0xc2, 0x01, 0x00, 2, 1, 7]; // 115200 baud, 2 stop bits, odd, 7 bits
    bench.control_out(SET_LINE_CODING, &coding).unwrap();
    assert_eq!(bench.control_in(GET_LINE_CODING).unwrap(), [coding]);
    let short = [0x21, 0x20, 0, 0, 0, 0, 6, 0];
    assert_eq!(bench.control_out(short, &coding[..6]), Err(Stalled));
    assert_eq!(bench.control_in(GET_LINE_CODING).unwrap(), [coding]);
}

fn the_control_line_state_sets_and_clears_dtr() {
    let mut bench = Device::opened();
    for (value, dtr) in [(0, false), (1, true), (2, false), (3, true)] {
        bench.control_out([0x21, 0x22, value, 0, 0, 0, 0, 0], &[]).unwrap();
        assert_eq!(bench.port.dtr(), dtr, "wValue {value}");
    }
}

fn an_encapsulated_command_is_taken_and_dropped() {
    let mut bench = Device::opened();
    bench.control_out([0x21, 0x00, 0, 0, 0, 0, 20, 0], &[0x41; 20]).unwrap();
    assert_eq!(bench.control_in(GET_LINE_CODING).unwrap(), [LINE_CODING_9600]);
}

fn an_unknown_request_stalls_and_the_next_setup_works() {
    let mut bench = Device::opened();
    let reads = [
        [0xc0, 0x01, 0, 0, 0, 0, 4, 0],
        [0xa1, 0x01, 0, 0, 0, 0, 4, 0],
        [0xa1, 0x21, 0, 0, 1, 0, 7, 0],
        [0x80, 0x07, 0, 0, 0, 0, 4, 0],
    ];
    for request in reads {
        assert_eq!(bench.control_in(request), Err(Stalled), "{request:x?}");
        assert_eq!(bench.control_in(get_status(0, 0)).unwrap(), [[0, 0]]);
    }
    let writes: [([u8; 8], &[u8]); 4] = [
        ([0x40, 0x01, 0, 0, 0, 0, 0, 0], &[]),
        ([0x21, 0x23, 0, 0, 0, 0, 0, 0], &[]),
        ([0x40, 0x01, 0, 0, 0, 0, 200, 0], &[7; 200]),
        ([0x00, 0x07, 0, 1, 0, 0, 12, 0], &[7; 12]),
    ];
    for (request, data) in writes {
        assert_eq!(bench.control_out(request, data), Err(Stalled), "{request:x?}");
        bench.control_out(SET_LINE_CODING, &LINE_CODING_9600).unwrap();
    }
    assert!(bench.port.configured() && bench.port.dtr(), "a refused request changes nothing");
}

fn a_setup_ends_a_transfer_the_host_gave_up() {
    let mut bench = Device::opened();
    bench.setup(get_descriptor(2, 0, 0, 255));
    assert_eq!(bench.collect(0).unwrap().len(), 8, "one packet read, the next one waits");
    assert_eq!(bench.control_in(get_status(2, 0x82)).unwrap(), [[0, 0]]);
    bench.setup(SET_LINE_CODING);
    assert_eq!(bench.control_in(GET_LINE_CODING).unwrap(), [LINE_CODING_9600]);
}

fn a_bus_reset_in_a_transfer_brings_the_device_back_to_default() {
    let transfers: [fn(&mut Device); 3] = [
        |bench| {
            bench.setup(get_descriptor(2, 0, 0, 255));
            bench.collect(0).unwrap();
        },
        |bench| bench.setup(SET_LINE_CODING),
        |bench| bench.setup([0x00, 5, 9, 0, 0, 0, 0, 0]),
    ];
    for transfer in transfers {
        let mut bench = Device::opened();
        bench.control_out(SET_LINE_CODING, &[1; 7]).unwrap();
        bench.send(DATA, b"unread").unwrap();
        assert_eq!(bench.port.write(&[0x55; 64]), Ok(64));
        transfer(&mut bench);
        bench.bus_reset();
        assert_eq!((bench.port.state(), bench.port.dtr()), (State::Default, false));
        assert_eq!(bench.address(), 0);
        assert_eq!(bench.port.read(&mut [0; 64]), Err(UsbError::WouldBlock));
        assert_eq!(bench.model().host_in(DATA), Handshake::Nak, "no packet waits");
        assert_eq!(bench.port.flush(), Ok(()), "no zero-length packet is owed");
        assert_eq!(bench.control_in(GET_LINE_CODING).unwrap(), [LINE_CODING_9600]);
        assert_eq!(bench.address(), 0, "the address request before the reset is void");
        bench.configure();
        assert_eq!(bench.send_reply(b"again"), [b"again"]);
    }
}

fn a_suspended_device_is_not_configured_until_the_bus_resumes() {
    let mut bench = Device::opened();
    bench.model().host_suspend();
    bench.pass();
    assert_eq!(bench.port.state(), State::Suspended);
    bench.pass();
    bench.model().host_resume();
    bench.pass();
    assert_eq!((bench.port.state(), bench.port.dtr()), (State::Configured, true));
    assert_eq!(bench.send_reply(b"reply"), [b"reply"]);
}

fn received<P: Port>(bench: &mut Bench<P>) -> Option<Vec<u8>> {
    let mut buffer = [0; 64];
    match bench.port.read(&mut buffer) {
        Ok(count) => Some(buffer[..count].to_vec()),
        Err(error) => {
            assert_eq!(error, UsbError::WouldBlock);
            None
        }
    }
}

fn a_full_packet_and_a_short_one_arrive_as_sent() {
    let long: Vec<u8> = (0..64).collect();
    let mut bench = Device::opened();
    bench.send(DATA, &long).unwrap();
    assert_eq!(received(&mut bench), Some(long));
    bench.send(DATA, b"end").unwrap();
    assert_eq!(received(&mut bench), Some(b"end".to_vec()));
    bench.send(DATA, &[]).unwrap();
    assert_eq!(received(&mut bench), None, "a zero-length packet is no data");
}

fn an_out_packet_waits_while_the_one_before_it_is_unread() {
    let mut bench = Device::opened();
    bench.send(DATA, &[1; 64]).unwrap();
    for _ in 0..3 {
        assert_eq!(bench.model().host_out(DATA, &[2; 64]), Handshake::Nak);
        bench.pass();
    }
    assert_eq!(received(&mut bench), Some(vec![1; 64]));
    bench.send(DATA, &[2; 64]).unwrap();
    assert_eq!(received(&mut bench), Some(vec![2; 64]));
    assert_eq!(received(&mut bench), None);
}

fn a_write_blocks_while_the_packet_before_it_waits() {
    let mut bench = Device::opened();
    assert_eq!(bench.port.write(&[3; 100]), Ok(64));
    for _ in 0..3 {
        assert_eq!(bench.port.write(&[4; 36]), Err(UsbError::WouldBlock));
        assert_eq!(bench.port.flush(), Err(UsbError::WouldBlock));
        bench.pass();
    }
    assert_eq!(bench.collect(DATA).unwrap(), [3; 64]);
    assert_eq!(bench.port.write(&[4; 36]), Ok(36));
    assert_eq!(bench.port.flush(), Ok(()), "every byte is in the endpoint");
    assert_eq!(bench.collect(DATA).unwrap(), [4; 36]);
}

fn replies_leave_in_the_packets_of_usbd_serial() {
    let reply: Vec<u8> = (0..1600u32).map(|i| (i % 251) as u8).collect();
    let mut new = Device::opened();
    let mut old = Bench::<OldPair>::opened();
    for length in [1, 63, 64, 65, 127, 128, 192, 640, 641, 703, 704, 767, 768, 1407, 1408, 1600] {
        let packets = new.send_reply(&reply[..length]);
        let expected = old.send_reply(&reply[..length]);
        let lengths = |packets: &[Vec<u8>]| packets.iter().map(Vec::len).collect::<Vec<_>>();
        assert_eq!(lengths(&packets), lengths(&expected), "{length} bytes");
        assert_eq!(packets, expected);
        assert_eq!(packets.concat(), reply[..length]);
        assert!(packets.last().unwrap().len() < 64, "{length} bytes end with a short packet");
    }
}

/// The tests of this program, each on every variant of the register model.
macro_rules! tests {
    ($($name:path as $test:ident,)*) => {
        mod on_every_variant {
            $(#[test]
            fn $test() {
                crate::bench::for_every_variant($name);
            })*
        }
    };
}
tests! {
    crate::every_answer_equals_that_of_usb_device_and_usbd_serial as every_answer_equals_that_of_usb_device_and_usbd_serial,
    crate::a_descriptor_cut_at_a_full_packet_ends_there as a_descriptor_cut_at_a_full_packet_ends_there,
    crate::get_status_reports_a_halted_endpoint as get_status_reports_a_halted_endpoint,
    crate::set_feature_halts_an_endpoint_and_clear_feature_ends_it as set_feature_halts_an_endpoint_and_clear_feature_ends_it,
    crate::set_address_takes_effect_after_its_status_stage as set_address_takes_effect_after_its_status_stage,
    crate::get_descriptor_refuses_what_the_device_does_not_have as get_descriptor_refuses_what_the_device_does_not_have,
    crate::set_configuration_is_read_back_by_get_configuration as set_configuration_is_read_back_by_get_configuration,
    crate::the_interfaces_have_only_alternate_setting_0 as the_interfaces_have_only_alternate_setting_0,
    crate::the_line_coding_reads_back_as_set as the_line_coding_reads_back_as_set,
    crate::the_control_line_state_sets_and_clears_dtr as the_control_line_state_sets_and_clears_dtr,
    crate::an_encapsulated_command_is_taken_and_dropped as an_encapsulated_command_is_taken_and_dropped,
    crate::an_unknown_request_stalls_and_the_next_setup_works as an_unknown_request_stalls_and_the_next_setup_works,
    crate::a_setup_ends_a_transfer_the_host_gave_up as a_setup_ends_a_transfer_the_host_gave_up,
    crate::a_bus_reset_in_a_transfer_brings_the_device_back_to_default as a_bus_reset_in_a_transfer_brings_the_device_back_to_default,
    crate::a_suspended_device_is_not_configured_until_the_bus_resumes as a_suspended_device_is_not_configured_until_the_bus_resumes,
    crate::a_full_packet_and_a_short_one_arrive_as_sent as a_full_packet_and_a_short_one_arrive_as_sent,
    crate::an_out_packet_waits_while_the_one_before_it_is_unread as an_out_packet_waits_while_the_one_before_it_is_unread,
    crate::a_write_blocks_while_the_packet_before_it_waits as a_write_blocks_while_the_packet_before_it_waits,
    crate::replies_leave_in_the_packets_of_usbd_serial as replies_leave_in_the_packets_of_usbd_serial,
    crate::scenarios::a_setup_right_after_a_collected_in_packet_gets_its_own_answer as a_setup_right_after_a_collected_in_packet_gets_its_own_answer,
    crate::scenarios::a_setup_during_a_pending_in_packet_gets_its_own_answer as a_setup_during_a_pending_in_packet_gets_its_own_answer,
    crate::scenarios::a_bus_reset_in_the_middle_of_a_transfer_ends_it as a_bus_reset_in_the_middle_of_a_transfer_ends_it,
    crate::scenarios::a_suspended_bus_resumes_where_it_was as a_suspended_bus_resumes_where_it_was,
    crate::scenarios::data_out_of_a_long_reply_and_its_closing_packet as data_out_of_a_long_reply_and_its_closing_packet,
    crate::scenarios::the_port_closes_and_opens_again as the_port_closes_and_opens_again,
    crate::scenarios::a_late_poll_answers_what_came_in_meanwhile as a_late_poll_answers_what_came_in_meanwhile,
    crate::scenarios::halts_and_toggles_change_together as halts_and_toggles_change_together,
    crate::scenarios::packets_sent_while_one_is_unread_all_arrive_in_order as packets_sent_while_one_is_unread_all_arrive_in_order,
    crate::scenarios::a_setup_over_an_unseen_status_packet_does_not_stop_the_device as a_setup_over_an_unseen_status_packet_does_not_stop_the_device,
}
