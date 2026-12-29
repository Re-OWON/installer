@ Starter of the RAM loader on stock firmware V8.8.2. stock_v8_8_2.js holds its machine code (STARTER_HEX), sends it behind
@ the loader image and jumps here. The image lies at SRC = 0x200053D2 and is linked for 0x20002000: the starter copies it
@ there and enters it. It is not at a multiple of 4, so addresses are built with movw/movt: a PC-relative literal load would read
@ the wrong word. Interrupts are off and every DMA channel is stopped before the first write, so nothing writes into the copy area.
    .syntax unified
    .thumb
    .cpu cortex-m4
    .macro  set reg, value
    movw    \reg, #:lower16:\value
    movt    \reg, #:upper16:\value
    .endm
    .global _start
_start:
    cpsid   i
    set     r0, 0x40021014              @ RCU AHBEN: DMA0EN | DMA1EN (clocks before the channel registers)
    ldr     r1, [r0]
    orr     r1, r1, #3
    str     r1, [r0]
    movs    r1, #0
    set     r0, 0x40020008              @ DMA0 CH0CTL, 7 channels, 0x14 apart
    movs    r2, #7
2:  str     r1, [r0]
    adds    r0, r0, #0x14
    subs    r2, r2, #1
    bne     2b
    set     r0, 0x40020408              @ DMA1 CH0CTL, 5 channels
    movs    r2, #5
3:  str     r1, [r0]
    adds    r0, r0, #0x14
    subs    r2, r2, #1
    bne     3b
    set     r0, SRC                     @ image source in the stream
    set     r1, 0x20002000              @ its link address, below the source: a low-to-high copy is safe
    ldr     r2, [r0, #16]               @ header: image length
    add.w   r2, r2, #3
    bic.w   r2, r2, #3
4:  ldrb    r3, [r0], #1
    strb    r3, [r1], #1
    subs    r2, r2, #1
    bne     4b
    set     r0, 0x20002000
    ldr     r1, [r0, #12]               @ header: entry offset with the Thumb bit
    add     r0, r1
    bx      r0
