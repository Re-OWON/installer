//! Tests only: the RAM loader (`ramloader`) takes no code from the bootloader, the app or the FPGA
//! crate, so its numbers and formats are copies, and a copy that drifts would write an app the
//! bootloader refuses. The tests of `tests/agreement` run each copy and its owner on the same
//! inputs and demand the same answer; the constants of its JavaScript client (`../common/rl_wire.js`,
//! `rl_session.js`) are compared with the loader. Nothing here is linked into a firmware image, and
//! the loader has no edge to this crate. Host tests: `cargo test` in this directory; they need
//! Node.js.
#![no_std]
#![forbid(unsafe_code)]
