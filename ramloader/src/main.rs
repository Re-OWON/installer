//! RAM loader of the HDS307S, hardware side: the start-up (own vector table in RAM), the chip
//! drivers and the USB serial run loop. The protocol and the command logic are the `ramloader`
//! library. Built with no cortex-m-rt: own vector table, link script and start-up (build.rs,
//! src/start.rs).
#![cfg_attr(target_os = "none", no_std, no_main)]

#[cfg(target_os = "none")]
#[path = "../../firmware/mcu/memloops/src/loops.rs"]
mod memloops; // the strong memory functions and their ARM names

#[cfg(target_os = "none")]
mod adc;
#[cfg(target_os = "none")]
mod chip;
#[cfg(target_os = "none")]
mod clock;
#[cfg(target_os = "none")]
mod fmc;
#[cfg(target_os = "none")]
mod gpio;
#[cfg(target_os = "none")]
mod run;
#[cfg(target_os = "none")]
mod spi;
#[cfg(target_os = "none")]
mod start;

#[cfg(target_os = "none")]
#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    // The watchdog resets (a debugger that holds it finds the loop).
    loop {
        cortex_m::asm::nop();
    }
}

/// Host builds (workspace tests) have no loader image.
#[cfg(not(target_os = "none"))]
fn main() {}
