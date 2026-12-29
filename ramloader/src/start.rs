//! Vector table and start-up code of the RAM loader. It runs from RAM: a starter placed the image
//! at its link address and branched to `program_entry`. No interrupt is ever enabled here.

use core::arch::global_asm;

// Vector table: initial SP, reset = program_entry, then 14 system exceptions, all to `fault` (a
// loop the watchdog resets). No interrupt vectors. VTOR is set to this table in program_entry.
global_asm!(
    ".section .loader_vectors,\"a\"",
    ".global LOADER_VECTORS",
    "LOADER_VECTORS:",
    "    .word _loader_stack_top",
    "    .word program_entry",
    "    .rept 14",
    "    .word fault",
    "    .endr",
);

// A starter may run with interrupts, SysTick, the MPU or pending exceptions on, and it may run on
// the process stack. Bring the core to a reset-clean state before the first push: mask interrupts;
// select the main stack, privileged (CONTROL = 0) with an `isb` so `mov sp` below sets the pointer
// that is now active; stop SysTick; turn every NVIC line off and clear its pending bit; clear the
// pending PendSV/SysTick; turn the MPU off. Our app receives from the multimeter chip over DMA
// (DMA0 channel 5, circular into a RAM ring): stop every DMA0 and DMA1 channel (registers only, no
// stack) so none keeps writing into the loader's RAM. All of that comes before the first VTOR write
// and the first push. Then set VTOR, the stack pointer, zero bss and call run. .data needs no copy
// (it is in the RAM image, VMA = LMA).
global_asm!(
    ".section .text,\"ax\"",
    ".global program_entry",
    ".type program_entry,%function",
    ".thumb_func",
    "program_entry:",
    "    cpsid i",
    "    movs r1, #0",
    "    msr CONTROL, r1", // main stack, privileged, before the first push and `mov sp`
    "    isb",
    "    ldr r0, =0xE000E010", // SysTick CTRL = 0
    "    str r1, [r0]",
    "    mvn r2, #0",
    "    ldr r0, =0xE000E180", // NVIC ICER0-2: every line off
    "    str r2, [r0]",
    "    str r2, [r0, #4]",
    "    str r2, [r0, #8]",
    "    ldr r0, =0xE000E280", // NVIC ICPR0-2: nothing pending
    "    str r2, [r0]",
    "    str r2, [r0, #4]",
    "    str r2, [r0, #8]",
    "    ldr r0, =0xE000ED04", // ICSR: PENDSVCLR | PENDSTCLR
    "    ldr r3, =0x0A000000",
    "    str r3, [r0]",
    "    ldr r0, =0xE000ED94", // MPU CTRL = 0, before the first push
    "    str r1, [r0]",
    "    dsb",
    "    isb",
    // Stop DMA before VTOR and `mov sp` (it uses no stack): clocks on (RCU AHBEN DMA0EN|DMA1EN),
    // then CHxCTL = 0 for every channel (DMA0 has 7, DMA1 has 5), so neither block writes into
    // the loader's RAM.
    "    ldr r0, =0x40021014", // RCU AHBEN
    "    ldr r1, [r0]",
    "    orr r1, r1, #3", // DMA0EN | DMA1EN
    "    str r1, [r0]",
    "    movs r1, #0",
    "    ldr r0, =0x40020008", // DMA0 CH0CTL
    "    movs r2, #7",
    "2:  str r1, [r0]",
    "    adds r0, r0, #0x14", // next channel's CHxCTL
    "    subs r2, r2, #1",
    "    bne 2b",
    "    ldr r0, =0x40020408", // DMA1 CH0CTL
    "    movs r2, #5",
    "3:  str r1, [r0]",
    "    adds r0, r0, #0x14",
    "    subs r2, r2, #1",
    "    bne 3b",
    "    ldr r0, =0xE000ED08", // VTOR = our vector table
    "    ldr r1, =LOADER_VECTORS",
    "    str r1, [r0]",
    "    ldr r0, =_loader_stack_top",
    "    mov sp, r0",
    "    ldr r0, =_sbss",
    "    ldr r1, =_ebss",
    "    movs r3, #0",
    "1:  cmp r0, r1",
    "    it lo",
    "    strlo r3, [r0], #4",
    "    blo 1b",
    "    bl {run}",
    ".type fault,%function",
    ".thumb_func",
    "fault:",
    "    b fault",
    ".ltorg",
    run = sym crate::run::run,
);
