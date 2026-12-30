//! Each copy of the loader against its owner; one test per fact. Module headers name the owner.

mod adc_start;
mod battery;
#[path = "../client/mod.rs"]
mod client;
mod client_constants;
mod common;
mod crc;
mod formats;
mod fpga;
mod header;
mod layout;
mod links;
