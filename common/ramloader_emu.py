#!/usr/bin/env python3
"""Emulator test of the RAM loader image (ramloader, RL-D1E), host only: Unicorn runs the built image from its entry, the way a
starter leaves the core (the .bin of the ELF with its header filled by ramloader_header.py, put at the link address of the header, entry =
link address + entry_offset, which carries the Thumb bit; no length is typed in here: the header names it), up to the USB wait loop of
run.rs: the pull-up on PB1 is released (`st["attach"]` of run_boot) and WAIT_KICKS watchdog kicks follow. Runs `run_boot` of
boot_own_emu.py (`start=`: an image outside the flash) on the chip models of boot_own_chip.py (clocks, CRC unit, FWDGT, SPI0 NOR `Nor`).
RAM outside the image = random bytes (run_boot seed); the drive is a small blank 0xC84017 NOR.

One run per dirty state a starter may leave (`DIRTY`), all with interrupts unmasked (PRIMASK = 0):
  clean reset state; interrupts (NVIC lines enabled and pending, PendSV and SysTick pending); SysTick on with its interrupt; MPU guard on at 0x20000000
  (mcu/fw/memory.x); VTOR and SP of the app; VTOR and SP of our bootloader; PLL on at 120 MHz / the reset clock; watchdog running / not; DMA0 channel 5 on,
  circular, into loader RAM; the process stack in use (CONTROL = 2); FMC unlocked in mass erase mode (cleared later, by `fmc::open`); all but that at once.
Every run is judged on: the wait loop is reached (no fault, no watchdog bound), the waits kick the watchdog (gap bound, see GAP_MS), no write
to the flash controller or the flash, no write to RAM from 0x2000FF00 up (hook + content), the drive untouched, PA1 the first pin written,
the stack inside 0x20000000..link address, and for its own item the state it must end in. On the run `all dirty` the order cases ask that
interrupts (PRIMASK), the process stack (CONTROL), SysTick, the NVIC enables and pendings, the MPU and every DMA channel are off BEFORE the
first push (= the first write into RAM) and, but the stack, before the first VTOR write.

NOT MODELLED (so not claimed): Unicorn has no NVIC, MPU or SysTick interrupt. The state is set in registers of a shadow model (below: NVIC
enable / pending words, SysTick CTRL, ICSR pend bits, MPU CTRL, DMA CHxCTL) fed by the image's own register writes, and the order cases
read that shadow (PRIMASK and CONTROL: the core registers) at the first push and at the first VTOR write. No interrupt is delivered, no MPU
fault raised, no DMA word moved but one byte per translation block into the ring while a channel is enabled (the model: not real time).
So the claim is: the register writes, their values and their order are those that clear the state on the chip (ARMv7-M ARM B3.3, GD32F30x
manual DMA CHxCTL); what the hardware then does is not tested.

Usage: ramloader_emu.py ELF [--selftest] [--cases A-B]      (ELF: cargo build --release -p ramloader --bin hds307s-ramloader in
hds307s/ramloader; needs unicorn and arm-none-eabi-objcopy). Prints `case i/N <name> PASS|FAIL`; exit 0 = every selected case PASS.
--selftest: images with one start-up step patched out; each must FAIL the case that names that step."""
import argparse
import os
import re
import struct
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)   # -I drops the script dir from sys.path
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
import boot_own_emu as B  # noqa: E402
import ramloader_header  # noqa: E402
from boot_own_app_emu import Nor  # noqa: E402
from boot_own_chip import RAM, RCU, FWDGT, GPIOA, GPIOC, FMC, Fwdgt, leave_it_block  # noqa: E402
from usb_host_emu import RESET_REQUEST, power_hold_hook, usb_hooks  # noqa: E402

from unicorn import UC_HOOK_BLOCK, UC_HOOK_CODE, UC_HOOK_MEM_READ, UC_HOOK_MEM_WRITE  # noqa: E402
from unicorn.arm_const import UC_ARM_REG_CONTROL, UC_ARM_REG_MSP, UC_ARM_REG_PSP, UC_ARM_REG_PRIMASK, UC_ARM_REG_R0, UC_ARM_REG_SP  # noqa: E402

WAIT_KICKS = 40                  # kicks after the pull-up release that end a run (the wait loop of run.rs kicks once per pass)
GAP_MS = 100                     # design 5.3: a wait kicks at least every 100 ms (HYPOTHESIS: model time = SLOW cycles per block byte at 120 MHz)
GAP_BYTES = GAP_MS * 120_000 // Fwdgt.SLOW       # block bytes between two kicks that are as long as GAP_MS in the model
MAX_INSN = 60_000_000
# `subs rN, #1; bne.n .-4`, N = r0..r7 (cortex_m::asm::delay; the compiler picks the register): the busy loops of the image
DELAY_LOOP = re.compile(rb"\x01[\x38-\x3f]\xfd\xd1")
DELAY_MIN = 1000                        # a loop entered with r0 above this is skipped (its time charged to the model clock)
BLOCK_BYTES = 4                         # the two instructions of one pass are one translation block of 4 bytes (what run_boot counts)
TOP, TOP_END = 0x2000FF00, 0x20010000            # RAM the loader never touches (design 5.7)
STACK_BASE = 0x20000000
SCS_SYST, SCS_ISER, SCS_ICER, SCS_ISPR, SCS_ICPR = 0xE000E010, 0xE000E100, 0xE000E180, 0xE000E200, 0xE000E280
ICSR, VTOR, MPU_CTRL, MPU_RBAR, MPU_RASR = 0xE000ED04, 0xE000ED08, 0xE000ED94, 0xE000ED9C, 0xE000EDA0
DMA0, DMA1, DMA_STEP = 0x40020000, 0x40020400, 0x14       # CH0CTL at +0x08, +0x14 per channel; DMA0 has 7 channels, DMA1 5
DMA_CH5 = DMA0 + 0x08 + 5 * DMA_STEP
APP_VTOR, BOOT_VTOR = 0x08006000, 0x08000000     # mcu/boot/src/layout.rs APP_BASE; the bootloader's own table
APP_SP, BOOT_SP = 0x2000A000, 0x20007000         # inside the app / bootloader RAM; the bootloader's stack lies below its statics
NVIC_ON, NVIC_PEND = (0x00F0F00F, 0x12345678, 0x0000007F), (0x00000010, 0x00000001, 0x00000002)
RING_ALIGN = 0x1000        # the app's multimeter receive ring (circular, 256 B) lies in the loader's zeroed memory: the first 4 KB page after the image
REG = struct.Struct("<I")


# ---------------------------------------------------------------- the image


def build_image(elf, work):
    """The .bin of the ELF (objcopy -O binary) with its header filled; `work` = a fresh directory for the raw file."""
    raw = os.path.join(work, "raw.bin")
    subprocess.run(["arm-none-eabi-objcopy", "-O", "binary", elf, raw], check=True)
    return ramloader_header.fill(open(raw, "rb").read())


def header_of(image):
    link, entry, length = struct.unpack_from("<III", image, 8)
    assert entry & 1 and length == len(image) and B.RAM <= link and link + length <= RAM + B.RAM_SIZE, "header of the image"
    return link, entry


# ---------------------------------------------------------------- the dirty states

CLEAN = dict(sp=0x20003000, vtor=0, pll=False, wdt=False, nvic=False, syst=False, mpu=False, dma=False, psp=False, fmc={})
DIRTY = [
    ("clean reset state", {}, "all dirty"),
    ("interrupts on: PRIMASK 0, NVIC lines enabled and pending", dict(nvic=True), "interrupts on"),
    ("SysTick on with its interrupt", dict(syst=True), "SysTick on"),
    ("MPU guard on at 0x20000000", dict(mpu=True), "MPU guard"),
    ("VTOR and SP of the app", dict(vtor=APP_VTOR, sp=APP_SP), "VTOR and SP of the app"),
    ("VTOR and SP of our bootloader", dict(vtor=BOOT_VTOR, sp=BOOT_SP), "VTOR and SP of our bootloader"),
    ("PLL on at 120 MHz", dict(pll=True), "PLL on"),
    ("reset clock (IRC8M)", {}, "reset clock"),
    ("watchdog running", dict(wdt=True), "watchdog running"),
    ("watchdog not running", {}, "watchdog not"),
    ("DMA0 channel 5 on, circular, into loader RAM", dict(dma=True), "DMA0 channel 5"),
    ("process stack in use (CONTROL = 2)", dict(psp=True), "process stack"),
    ("FMC unlocked in mass erase mode (CTL0 MER)", dict(fmc=dict(locked=False, cr=1 << 2)), "FMC unlocked"),     # run_boot: into its Fmc
    ("all dirty at once", dict(nvic=True, syst=True, mpu=True, vtor=APP_VTOR, sp=APP_SP, pll=True, wdt=True, dma=True, psp=True), "all dirty"),
]
ALL = len(DIRTY) - 1


class Monitor:
    """The shadow of what Unicorn does not model, the order snapshots and the observations of one run."""

    def __init__(self):
        self.en, self.pend = [0, 0, 0], [0, 0, 0]
        self.pendsv = self.pendst = 0
        self.syst = self.mpu = 0
        self.dma = {}                   # CHxCTL address -> value
        self.snaps, self.top_writes, self.low_write = {}, [], None
        self.first_gpio, self.fmc_writes, self.kicks_after, self.last_kick, self.max_gap = None, [], 0, None, 0
        self.bytes, self.attached_at, self.dma_bytes, self.dma_pos = 0, None, 0, 0
        self.vtor_table, self.events, self.skips, self.ring = None, [], [], 0
        self.host, self.plant, self.wait_kicks = None, None, WAIT_KICKS     # a Host (USB session) ends the run itself, no kick count does

    def dma_active(self):
        return any(v & 1 for v in self.dma.values())

    def snap(self, mu):
        return dict(primask=mu.reg_read(UC_ARM_REG_PRIMASK), control=mu.reg_read(UC_ARM_REG_CONTROL), syst=self.syst, en=list(self.en),
                    pend=list(self.pend), pendsv=self.pendsv, pendst=self.pendst, mpu=self.mpu,
                    dma=sorted(a for a, v in self.dma.items() if v & 1))


def delay_loops(image, link):
    """The busy-wait loops of the image (DELAY_LOOP at an even offset), each as (address, number of its count register);
    none = the speed-up has nothing to hook."""
    return [(link + at, image[at + 1] - 0x38) for at in range(0, len(image) - 3, 2) if DELAY_LOOP.fullmatch(image, at, at + 4)]


def skip_delays(mu, st, mon, image, link):
    """Code hooks at the heads of the busy loops: a loop entered with a big count is not run, its time is charged to the model clock
    instead (`st["cyc"]`, as many block bytes as the passes would count), so the watchdog model sees the delay, and a delay longer than
    the watchdog period ends the run in the model's watchdog stop (`st["stop"]`) at once."""
    loops = delay_loops(image, link)
    if not loops:
        raise RuntimeError("no busy-wait loop (subs rN, #1; bne.n .-4) in the image: the speed-up of ramloader_emu.py finds nothing to skip; "
                           "the image changed, mend delay_loops")

    def on_loop(uc, addr, size, ud):
        n = uc.reg_read(UC_ARM_REG_R0 + regs[addr])
        if n <= DELAY_MIN:
            return
        st["cyc"] += BLOCK_BYTES * (n - 1)
        uc.reg_write(UC_ARM_REG_R0 + regs[addr], 1)
        mon.skips.append((addr, n))
        if st["fw"].overdue(st["clock"]()):
            st["stop"] = "watchdog"
            uc.emu_stop()
    regs = dict(loops)
    for a in regs:
        mu.hook_add(UC_HOOK_CODE, on_loop, begin=a, end=a)


def set_state(mu, st, mon, dirty):
    """The state a starter leaves (`dirty`), in the core, the system block, the chip models and the shadow of `mon`."""
    w = lambda a, v: mu.mem_write(a, REG.pack(v & 0xFFFFFFFF))
    mu.reg_write(UC_ARM_REG_PRIMASK, 0)
    mu.reg_write(UC_ARM_REG_MSP, dirty["sp"])
    if dirty["psp"]:
        mu.reg_write(UC_ARM_REG_PSP, dirty["sp"] - 0x400)
        mu.reg_write(UC_ARM_REG_CONTROL, 2)
    w(VTOR, dirty["vtor"])
    if dirty["nvic"]:
        for i in range(3):
            w(SCS_ISER + 4 * i, NVIC_ON[i])
            w(SCS_ISPR + 4 * i, NVIC_PEND[i])
        mon.en, mon.pend, mon.pendsv, mon.pendst = list(NVIC_ON), list(NVIC_PEND), 1, 1
    if dirty["syst"]:
        mu.mem_write(SCS_SYST, struct.pack("<II", 7, 119_999))
        mon.syst, mon.pendst = 7, 1
    if dirty["mpu"]:
        w(MPU_CTRL, 1)
        w(MPU_RBAR, RAM | 1 << 4)
        w(MPU_RASR, 4 << 1 | 1)                       # 32 B guard at the RAM base, no access
        mon.mpu = 1
    if dirty["pll"]:
        mu.mem_write(RCU, struct.pack("<II", 0x0101_0001, 0x0039_0402))      # the clock the stock bootloader leaves
    else:
        mu.mem_write(RCU, struct.pack("<II", 0x0000_0083, 0))
    if dirty["wdt"]:
        for off, value in ((0, 0xCCCC), (0, 0x5555), (4, 6), (8, 2999), (0, 0xAAAA)):
            st["fw"].write(off, value, 0)
    if dirty["dma"]:
        w(DMA_CH5, 0x0A1)                             # EN | CMEN (circular) | MNAGA
        w(DMA_CH5 + 4, 256)
        w(DMA_CH5 + 0xC, mon.ring)
        mon.dma[DMA_CH5] = 0x0A1


def shadow_hooks(mu, mon, link):
    """The observers of the first push, the system block (SysTick, NVIC, ICSR, MPU, VTOR) and the DMA: the shadow state and its snapshots."""
    def on_ram_write(uc, access, addr, size, value, ud):
        leave_it_block(uc)
        if "push" not in mon.snaps:
            mon.snaps["push"] = mon.snap(uc)
            mon.events.append(("first RAM write", addr))
        if addr >= TOP:
            mon.top_writes.append(addr)
        if addr < link and (mon.low_write is None or addr < mon.low_write):
            mon.low_write = addr

    def on_scs_write(uc, access, addr, size, value, ud):
        leave_it_block(uc)
        a = addr & ~3
        if a == SCS_SYST:
            mon.syst = value
        elif SCS_ISER <= a < SCS_ISER + 12:
            mon.en[(a - SCS_ISER) // 4] |= value
        elif SCS_ICER <= a < SCS_ICER + 12:
            mon.en[(a - SCS_ICER) // 4] &= ~value & 0xFFFFFFFF
        elif SCS_ISPR <= a < SCS_ISPR + 12:
            mon.pend[(a - SCS_ISPR) // 4] |= value
        elif SCS_ICPR <= a < SCS_ICPR + 12:
            mon.pend[(a - SCS_ICPR) // 4] &= ~value & 0xFFFFFFFF
        elif a == ICSR:
            mon.pendsv = (mon.pendsv or value >> 28 & 1) and not value >> 27 & 1
            mon.pendst = (mon.pendst or value >> 26 & 1) and not value >> 25 & 1
            if value & (1 << 25 | 1 << 27):
                mon.events.append(("ICSR clear", value))
        elif a == MPU_CTRL:
            mon.mpu = value & 1
        elif a == VTOR:
            mon.snaps.setdefault("vtor", mon.snap(uc))
            in_ram = RAM <= value < RAM + B.RAM_SIZE - 8
            mon.vtor_table = (value, struct.unpack("<II", bytes(uc.mem_read(value, 8))) if in_ram else None)
            mon.events.append(("VTOR write", value))

    def on_dma_write(uc, access, addr, size, value, ud):
        leave_it_block(uc)
        mon.dma[addr & ~3] = value

    mu.hook_add(UC_HOOK_MEM_WRITE, on_ram_write, begin=RAM, end=RAM + B.RAM_SIZE - 1)
    mu.hook_add(UC_HOOK_MEM_WRITE, on_scs_write, begin=0xE000E000, end=0xE000EFFF)
    mu.hook_add(UC_HOOK_MEM_WRITE, on_dma_write, begin=DMA0, end=DMA0 + 0x7FF)


def run_hooks(mu, st, mon):
    """The observers of the run: the first pin written, the flash controller, the watchdog kicks of the wait loop, the byte count, the receive ring."""
    def on_gpio_write(uc, access, addr, size, value, ud):
        leave_it_block(uc)
        if mon.first_gpio is None:
            mon.first_gpio = (addr & ~3, value)

    def on_fmc_write(uc, access, addr, size, value, ud):
        leave_it_block(uc)
        mon.fmc_writes.append((addr, value))

    def on_fwdgt_write(uc, access, addr, size, value, ud):
        leave_it_block(uc)
        if addr & ~3 == FWDGT and value == 0xAAAA and mon.attached_at is not None:
            mon.kicks_after += 1
            if mon.last_kick is not None:
                mon.max_gap = max(mon.max_gap, mon.bytes - mon.last_kick)
            mon.last_kick = mon.bytes
            if mon.wait_kicks and mon.kicks_after >= mon.wait_kicks:
                st["stop"] = "idle"
                uc.emu_stop()

    def on_block(uc, addr, size, ud):
        mon.bytes += size
        if mon.attached_at is None and st["attach"]:
            mon.attached_at = mon.bytes
        if mon.dma_active():                           # a channel is on: one byte of the receive ring per block, circular
            uc.mem_write(mon.ring + mon.dma_pos, b"\xA5")
            mon.dma_pos, mon.dma_bytes = (mon.dma_pos + 1) % 256, mon.dma_bytes + 1

    mu.hook_add(UC_HOOK_MEM_WRITE, on_gpio_write, begin=GPIOA, end=GPIOC + 0x3FF)      # GPIOA..GPIOE
    mu.hook_add(UC_HOOK_MEM_WRITE, on_fmc_write, begin=FMC, end=FMC + 0xFF)
    mu.hook_add(UC_HOOK_MEM_WRITE, on_fwdgt_write, begin=FWDGT, end=FWDGT + 3)
    mu.hook_add(UC_HOOK_BLOCK, on_block)


def install(mu, st, mon, image, link, dirty):
    """prepare() of run_boot: the image in RAM, the state a starter leaves, the shadow model and the observers."""
    mu.mem_write(link, image)
    if mon.plant:
        at, value = mon.plant                           # a byte changed after the load, before the first instruction
        mu.mem_write(link + at, bytes([value]))
    set_state(mu, st, mon, dirty)
    shadow_hooks(mu, mon, link)
    run_hooks(mu, st, mon)
    if mon.host:
        usb_hooks(mu, st, mon.host)
        power_hold_hook(mu, mon.host)
    skip_delays(mu, st, mon, image, link)


class Run:
    pass


def run_image(image, dirty, seed=1, host=None, plant=None):
    """One start of `image` from the state `dirty` up to the wait loop (or its end by fault / bound): a Run (.r = run_boot result, .mon).
    `host` (a FrameHost of usb_host_emu.py): the run goes on until its script ends; `plant` = (offset in the image, byte):
    that byte is put in after the load."""
    link, entry = header_of(image)
    mon = Monitor()
    mon.host, mon.plant, mon.wait_kicks = host, plant, None if host else WAIT_KICKS
    mon.ring = (link + len(image) + RING_ALIGN - 1) & -RING_ALIGN
    flash, drive = bytearray(b"\xff" * B.FLASH_SIZE), b"\xff" * (64 * 1024)
    prepare = lambda mu, st: install(mu, st, mon, image, link, dirty)
    r = B.run_boot(bytes(flash), drive, max_insn=MAX_INSN, seed=seed, prepare=prepare, ranges=(), jump=False, nor=Nor, entry=(None, link + entry),
                   inject_at=dict(dirty["fmc"], inject_at=None))
    if host and r.reset:                                # run_boot ends the run at the write of SYSRESETREQ to AIRCR
        host.actions.append((RESET_REQUEST, len(host.replies)))
    run = Run()
    run.r, run.mon, run.link, run.dirty = r, mon, link, dirty
    run.drive = bytes(r.spi.image)
    run.attached = mon.attached_at is not None
    run.sp = r.mu.reg_read(UC_ARM_REG_SP)
    run.rcu_cfg = REG.unpack(bytes(r.mu.mem_read(RCU + 4, 4)))[0]
    return run


# ---------------------------------------------------------------- judgments


def common(run):
    """What every run must show: the wait loop is reached, the waits kick, nothing outside the loader's bounds is touched."""
    r, mon = run.r, run.mon
    p = []
    if r.fault:
        p.append("run ended by: %s" % r.fault)
    if not run.attached:
        p.append("the wait loop is not reached (the pull-up of PB1 is never released)")
    elif mon.kicks_after < WAIT_KICKS:
        p.append("only %d watchdog kicks in the wait loop (%d wanted)" % (mon.kicks_after, WAIT_KICKS))
    elif mon.max_gap > GAP_BYTES:
        p.append("a wait loop pass of %d block bytes between two kicks: more than %d ms in the model" % (mon.max_gap, GAP_MS))
    p += r.watchdog
    p += ["violation: %s" % v for v in r.violations]
    if not r.started:
        p.append("the watchdog is not running at the wait loop")
    if mon.fmc_writes or r.ops:
        p.append("write to the flash controller: %s" % ", ".join("0x%08X=0x%X" % w for w in mon.fmc_writes[:4]))
    if mon.top_writes:
        p.append("write to RAM at 0x%08X (from 0x%08X up the loader writes nothing)" % (mon.top_writes[0], TOP))
    if r.kept != r.kept_before:
        p.append("the RAM from 0x%08X up changed" % B.KEPT)
    if run.drive != b"\xff" * len(run.drive) or r.spi.writes:
        p.append("the drive was written")
    first = mon.first_gpio
    if first is None:
        p.append("no pin written")
    elif not (first[0] in (GPIOA + 0x0C, GPIOA + 0x10) and first[1] & 2):
        p.append("the first pin written is not PA1 high: GPIO write at 0x%08X value 0x%X" % first)
    if mon.low_write is None:
        p.append("the loader never wrote its stack")
    if not (STACK_BASE <= run.sp <= run.link):
        p.append("SP 0x%08X outside the stack 0x%08X..0x%08X" % (run.sp, STACK_BASE, run.link))
    if mon.dma_active():
        p.append("a DMA channel is on at the wait loop")
    return p


def at_both(run, field, ok, what, only_push=False):
    """`ok(value)` of snapshot field `field` at the first push and (not `only_push`) at the first VTOR write."""
    p = []
    for key in ("push",) if only_push else ("push", "vtor"):
        snap = run.mon.snaps.get(key)
        if snap is None:
            p.append("%s: the %s never happened" % (what, "first RAM write" if key == "push" else "VTOR write"))
        elif not ok(snap[field]):
            p.append("%s is not cleared before the first %s (%s = %s)" % (what, "RAM write" if key == "push" else "VTOR write", field, snap[field]))
    return p


def vtor_own(run):
    """The first VTOR write names the image's own table (SP = link address, reset vector odd and inside the image), and VTOR ends there."""
    v = run.mon.vtor_table
    if v is None:
        return ["no write to VTOR"]
    addr, words = v
    link = run.link
    if words is None or not (link < addr < link + 0x4000 and addr % 128 == 0 and words[0] == link and words[1] & 1 and link < words[1] < link + 0x6000):
        return ["VTOR written with 0x%08X: not a vector table of the image (words %s)" % (addr, words)]
    return []


def order_cases():
    return [
        ("order: interrupts masked (PRIMASK) before the first push and the VTOR write", lambda run: at_both(run, "primask", lambda v: v == 1, "PRIMASK")),
        ("order: main stack selected (CONTROL = 0) before the first push",
         lambda run: at_both(run, "control", lambda v: v & 2 == 0, "the stack choice", only_push=True)),
        ("order: SysTick off before the first push and the VTOR write", lambda run: at_both(run, "syst", lambda v: v & 3 == 0, "SysTick")),
        ("order: NVIC lines off before the first push and the VTOR write", lambda run: at_both(run, "en", lambda v: not any(v), "NVIC enable bits")),
        ("order: NVIC and core pendings cleared before the first push and the VTOR write",
         lambda run: at_both(run, "pend", lambda v: not any(v), "NVIC pending bits") + at_both(run, "pendsv", lambda v: not v, "PendSV")
         + at_both(run, "pendst", lambda v: not v, "SysTick pending")),
        ("order: MPU off before the first push and the VTOR write", lambda run: at_both(run, "mpu", lambda v: not v, "MPU")),
        ("order: every DMA channel off before the first push", lambda run: at_both(run, "dma", lambda v: not v, "DMA", only_push=True)),
        ("order: every DMA channel off before the first VTOR write", lambda run: [x for x in at_both(run, "dma", lambda v: not v, "DMA") if "VTOR" in x]),
    ]


def own_items():
    """The state each dirty run must end in or show (besides `common`)."""
    return {
        "interrupts on": lambda run: (at_both(run, "en", lambda v: not any(v), "NVIC enable bits")
                                      + at_both(run, "pend", lambda v: not any(v), "NVIC pending bits")),
        "SysTick on": lambda run: at_both(run, "syst", lambda v: v & 3 == 0, "SysTick"),
        "MPU guard": lambda run: at_both(run, "mpu", lambda v: not v, "MPU"),
        "VTOR and SP of the app": vtor_own,
        "VTOR and SP of our bootloader": vtor_own,
        "PLL on": lambda run: [] if run.rcu_cfg & 3 == 2 else ["the clock at the wait loop is not the PLL (RCU_CFG0 = 0x%08X)" % run.rcu_cfg],
        "reset clock": lambda run: [] if run.rcu_cfg & 3 == 2 else ["the clock at the wait loop is not the PLL (RCU_CFG0 = 0x%08X)" % run.rcu_cfg],
        "watchdog running": lambda run: [] if run.r.kicks >= WAIT_KICKS else ["too few kicks"],
        "watchdog not": lambda run: [] if run.r.kicks >= WAIT_KICKS else ["too few kicks"],
        "DMA0 channel 5": lambda run: ([] if run.mon.dma.get(DMA_CH5, 1) & 1 == 0 else ["DMA0 channel 5 still on"])
                                      + at_both(run, "dma", lambda v: not v, "DMA", only_push=True),
        "process stack": lambda run: at_both(run, "control", lambda v: v & 2 == 0, "the stack choice", only_push=True),
        "FMC unlocked": lambda run: [] if run.r.fmc.cr == 1 << 2 and not run.r.fmc.locked else ["the run did not start from that FMC state"],
        "all dirty": lambda run: [],
    }


def case_list():
    """[(name, run index, judge)]: every dirty run with its own item, then the order cases on the `all dirty` run."""
    own = own_items()
    cases = []
    for i, (name, _, key) in enumerate(DIRTY):
        item = own[key]
        cases.append(("%s: wait loop, watchdog, flash controller, RAM top, PA1 first" % name, i, (lambda f: lambda run: common(run) + f(run))(item)))
    for name, f in order_cases():
        cases.append((name, ALL, f))
    return cases


def run_all(image, sel, log=print):
    """Run the cases `sel` (indexes); the runs are shared. Returns (failed count, [(name, problems)])."""
    cases = case_list()
    runs, results = {}, []
    for k in sel:
        name, ri, judge = cases[k]
        if ri not in runs:
            dirty = dict(CLEAN, **DIRTY[ri][1])
            runs[ri] = run_image(image, dirty)
        problems = judge(runs[ri])
        results.append((name, problems))
        log("case %d/%d %s %s" % (k + 1, len(cases), name, "FAIL" if problems else "PASS"))
        for x in problems:
            log("    " + x)
    return sum(1 for _, p in results if p), results


# ---------------------------------------------------------------- selftest


def patched(image, link, entry, what, to, span=0x120):
    """A copy of `image` with the bytes `what` in the entry code (first `span` bytes from the entry offset) replaced by `to` (same length,
    the CRC filled again)."""
    start = (entry & ~1)
    at = image.find(what, start, start + span)
    assert at >= 0, "start-up step %r not found in the entry code" % what
    out = bytearray(image)
    out[at:at + len(what)] = to
    return ramloader_header.fill(bytes(out)), at


def selftest(image, log=print):
    link, entry = header_of(image)
    word = lambda v: struct.pack("<I", v)
    nop2, nop4 = b"\x00\xbf", b"\x00\xbf\x00\xbf"
    cases = case_list()
    index = {c[0]: i for i, c in enumerate(cases)}
    scratch = word(0xE0000F00)           # a plain SCS word nobody reads: the store goes there
    plans = [
        ("cpsid i removed", b"\x72\xb6", nop2, "order: interrupts masked (PRIMASK) before the first push and the VTOR write"),
        ("msr CONTROL removed", b"\x81\xf3\x14\x88", nop4, "order: main stack selected (CONTROL = 0) before the first push"),
        ("SysTick store aimed elsewhere", word(0xE000E010), scratch, "order: SysTick off before the first push and the VTOR write"),
        ("NVIC ICER aimed elsewhere", word(0xE000E180), scratch, "order: NVIC lines off before the first push and the VTOR write"),
        ("NVIC ICPR aimed elsewhere", word(0xE000E280), scratch, "order: NVIC and core pendings cleared before the first push and the VTOR write"),
        ("MPU CTRL store aimed elsewhere", word(0xE000ED94), scratch, "order: MPU off before the first push and the VTOR write"),
        ("DMA0 stop aimed elsewhere", word(0x40020008), word(0x40020F00), "order: every DMA channel off before the first push"),
    ]
    good = {}
    bad = 0
    for i, (what, was, now, name) in enumerate(plans):
        try:
            img, at = patched(image, link, entry, was, now)
        except AssertionError as e:
            log("selftest %d/%d %s: FAIL (%s)" % (i + 1, len(plans), what, e))
            bad += 1
            continue
        run = run_image(img, dict(CLEAN, **DIRTY[ALL][1]))
        problems = cases[index[name]][2](run)
        ok = bool(problems)
        verdict = "FAILS as it must" if ok else "PASSES: the planted fault is not seen"
        log("selftest %d/%d %s (offset 0x%X): case '%s' %s" % (i + 1, len(plans), what, at, name, verdict))
        bad += not ok
    run = run_image(image, dict(CLEAN, **DIRTY[ALL][1]))
    good = case_list()[index["order: SysTick off before the first push and the VTOR write"]][2](run)
    if good:
        log("selftest: the undamaged image fails its own SysTick case: %s" % good)
        bad += 1
    return bad + selftest_delay(image, link, entry, run, log)


def selftest_delay(image, link, entry, run, log):
    """The speed-up must not hide a delay: (a) the count of the long delay raised to 2^31 - 1 ends the run in the model's watchdog stop;
    (b) an image without the busy loop makes the script fail with a sentence. `run` = the undamaged run (its skip names the count)."""
    bad = 0
    count = max((n for _, n in run.mon.skips), default=0)
    img = None
    if image.count(struct.pack("<I", count)) == 1 and count:
        img, at = patched(image, link, 0, struct.pack("<I", count), struct.pack("<I", 0x7FFFFFFF), span=len(image))
    if img is None:
        log("selftest delay: the count %d of the skipped delay is not one literal word of the image: FAIL" % count)
        return 1
    longer = common(run_image(img, dict(CLEAN, **DIRTY[ALL][1])))
    stopped = any("watchdog bound" in x for x in longer)
    verdict = "ends in the watchdog stop as it must" if stopped else "is NOT stopped: the skip hides the delay"
    log("selftest delay of 2^31 - 1 passes (literal at 0x%X, was %d): the run %s" % (at, count, verdict))
    bad += not stopped
    other = (b"\x02\x38\xfd\xd1", b"\x01\x38\xfc\xd1", b"\x01\x38\x00\xbf\xfd\xd1", b"\x01\x39\xfe\xd1", b"\x01\x40\xfd\xd1", b"\x01\x30\xfd\xd1")
    found = delay_loops(b"".join(other), 0)
    shaped = delay_loops(b"\x01\x38\xfd\xd1\x01\x39\xfd\xd1\x01\x3f\xfd\xd1", 0x100)
    wrong = bool(found) or shaped != [(0x100, 0), (0x104, 1), (0x108, 7)]
    log("selftest delay loop forms: %s" % (
        "a loop of another form is matched, or one of r0 / r1 / r7 is not: FAIL" if wrong else
        "`subs rN, #1; bne.n .-4` (r0, r1, r7 seen) is matched; subs #2, bne .-8, bne .-2, an inserted nop, ands, adds are not"))
    bad += wrong
    plain = DELAY_LOOP.sub(b"\x00\xbf\x00\xbf", image)
    try:
        run_image(ramloader_header.fill(plain), dict(CLEAN, **DIRTY[ALL][1]))
        log("selftest no busy loop: the run went on: FAIL")
        bad += 1
    except RuntimeError as e:
        log("selftest no busy loop in the image: the script fails with: %s" % e)
    return bad


def main():
    try:
        return run_main()
    except RuntimeError as e:                    # the speed-up finds no busy loop: a failed script, not a skipped step
        print("FAIL: %s" % e)
        return 1


def run_main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    ap.add_argument("elf")
    ap.add_argument("--selftest", action="store_true")
    ap.add_argument("--cases", help="A-B (1-based)")
    args = ap.parse_args()
    started = time.time()
    work = tempfile.mkdtemp(prefix="ramloader_emu.")
    image = build_image(args.elf, work)
    link, entry = header_of(image)
    print("image %d B at 0x%08X, entry 0x%08X (work dir %s)" % (len(image), link, link + entry, work))
    if args.selftest:
        bad = selftest(image)
        print("selftest %s (%.1f s)" % ("FAIL" if bad else "PASS", time.time() - started))
        return 1 if bad else 0
    n = len(case_list())
    lo, hi = (int(x) for x in args.cases.split("-")) if args.cases else (1, n)
    failed, _ = run_all(image, range(lo - 1, hi))
    print("VERDICT ramloader_emu %s (%.1f s)" % ("FAIL" if failed else "PASS", time.time() - started))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
