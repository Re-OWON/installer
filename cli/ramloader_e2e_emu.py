#!/usr/bin/env python3
"""The machine of ramloader_e2e_tool.py, host only: the built image of the RAM loader (hds307s/ramloader) runs under Unicorn on a given flash and on
models of the USB device registers, the flash controller, the CRC unit, the ADC and both NOR flashes, with a model of a USB host in front of it.
Also here: the steps and their log, the watch for a stall, the byte by byte judgment of an end flash, the starts of an end flash and of a cut one.
A library; it writes no file, opens no serial port and no unit. Needs unicorn.

How it runs: the client is a thread, the image runs in the main thread; exactly one of the two runs at a time. The USB host does at most one
transaction each time the image reads USBD_INTF (its poll), so no packet arrives in the middle of a copy (HYPOTHESIS: a packet inside a
copy changes nothing here; mcu/usbd/tests drives that case). Model sources: `usbd model` = mcu/usbd/tests/model/mod.rs. The content of the drive,
of the FPGA flash and of the id block is made up (fixed seed): the install writes none of them."""
import enum
import os
import random
import struct
import sys
import threading
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)   # -I drops the script dir from sys.path
sys.path.insert(0, os.path.join(HERE, "..", "common"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
import boot_own_emu as B  # noqa: E402
import ramloader_emu as E  # noqa: E402
from boot_own_app_emu import FpgaNor, Nor  # noqa: E402
from boot_own_chip import GPIOA, GPIOB, RCU, leave_it_block  # noqa: E402
from flashmap import APP_BASE, FLASH_BASE, ORIGINAL_APP_BASE, PAGE_BYTES, STATUS_PAGE  # noqa: E402
from ramloader_end_flash import compare_ranges, expected  # noqa: E402

from unicorn import UC_HOOK_MEM_READ, UC_HOOK_MEM_WRITE  # noqa: E402
from unicorn.arm_const import UC_ARM_REG_PC, UC_ARM_REG_SP  # noqa: E402

USBD, PACKET_RAM = 0x40005C00, 0x40006000        # mcu/usbd/src/mmio.rs REGISTERS, PACKET_RAM (half-word a at PACKET_RAM + 2 * a)
SPI1, ADC0 = 0x40003800, 0x40012400              # GD32F30x memory map
APB1RST, APB1EN, USBD_BIT, SPI1_BIT = RCU + 0x10, RCU + 0x1C, 1 << 23, 1 << 14
IDCODE, INFO = 0xE0042000, 0x1FFFF000            # DBGMCU id; system memory with the flash size, the unique id and the option bytes
INTF, DADDR = 0x44, 0x4C              # mcu/usbd/src/registers.rs
CTR_RX, DTOG_RX, STAT_RX, SETUP, CTR_TX, DTOG_TX, STAT_TX = 0x8000, 0x4000, 0x3000, 0x0800, 0x0080, 0x0040, 0x0030
PLAIN = 0x070F                                   # EP_TYPE, EP_KIND, EA: plain read / write
RESET_FLAG, INTF_CLEARABLE = 1 << 10, 0x7F00
STALL, NAK = 1, 2
CPU_HZ = 120_000_000                             # the image's clock: the DWT counter of run_boot is its time
QUIET_POLLS, WARP_CYCLES = 20, CPU_HZ // 1000    # after 20 polls with nothing on the bus every poll takes 1 ms of model time (HYPOTHESIS: the
                                                 # idle loop does nothing that depends on the number of its passes; a run without this step)
USB_ID = (0x5345, 0x1236)                        # what the loader must enumerate as
WRITE_TIMEOUT_S = 10.0
MAX_INSN = 4_000_000_000
CLIENT_END_S = 120                               # real time the client has for its last step once the image has stopped
STALL_S = 60                                     # neither a request answered nor a watchdog kick for this long: the run ends with a state dump
PENDING, TIMEOUT = object(), object()
FLASH_SIZE, VTOR = 0x80000, 0xE000ED08
CHIP_ID, JEDEC = 0x414, "c84017"                  # of the main chip (DBGMCU id) and of both NOR flashes
BAD_CELL_FROM = 0x1900                           # a planted bad cell: the first byte from this file offset on (page 3) with bit 0 set


class StepFail(Exception):
    """A step did not give what it must."""


class MachineStopped(Exception):
    """The image no longer runs: reset, fault, watchdog."""


class End(enum.Enum):
    """What the unit does at the end of a step of the client; the value names it in a problem."""
    RUNS_ON = "the loader runs on"
    RESET = "the unit restarts"
    OFF = "the unit switches off"


class Start(enum.Enum):
    """What starts the loader image; the value = the vector table the core begins with, None: a starter has put the image into the RAM."""
    IN_RAM = None
    UPDATE_FILE = ORIGINAL_APP_BASE              # the jump of the original bootloader into the app section of our Scope.upp
    RESET = FLASH_BASE                           # a power-on: whatever page 0 holds


# What the original bootloader leaves at its jump: PLL, SysTick and watchdog on, the ports A, B, D, E, SPI0 and USART0 clocked, PA1 (power hold) a
# low output, as at every power-on that is not the end of an update. HYPOTHESIS: its interrupts change nothing, the start code masks them before it
# writes the RAM; none is delivered here.
AT_JUMP, AT_JUMP_APB2EN = dict(E.CLEAN, vtor=FLASH_BASE, pll=True, wdt=True, syst=True), 0x506C


# ---------------------------------------------------------------- the chips


class UsbDevice:
    """The USBD block. Register writes, SETUP / OUT / IN and the data toggles are those of the usbd model (State, UsbdModel::setup_locked,
    host_out, host_in, write_register, read_register); a SETUP while CTR_RX is set follows its variant S (AcceptUnflagged, RxPending), the one
    verified on the unit. HYPOTHESIS: the reset pulse in RCU_APB1RST clears every register; the address filter follows USB 2.0 (the usbd model has none)."""

    def __init__(self, mu):
        self.mu, self.regs = mu, [0] * 21
        self.out_data1, self.in_data1 = [False] * 8, [False] * 8

    def ram(self, a):
        return struct.unpack("<H", bytes(self.mu.mem_read(PACKET_RAM + 2 * a, 2)))[0]

    def set_ram(self, a, value):
        self.mu.mem_write(PACKET_RAM + 2 * a, struct.pack("<H", value))

    def clear(self):
        self.regs = [0] * 21

    def read(self, off):
        value = self.regs[off // 4]
        if off == INTF:
            flagged = [ep for ep in range(8) if self.regs[ep] & (CTR_RX | CTR_TX)]
            value = (value & 0x7FF0) | (0x8000 | flagged[0] if flagged else 0)
        return value

    def write(self, off, value):
        i, value = off // 4, value & 0xFFFF
        old = self.regs[i]
        if off < 0x20:
            toggles = DTOG_RX | STAT_RX | DTOG_TX | STAT_TX
            value = (old & value & (CTR_RX | CTR_TX)) | ((old ^ value) & toggles) | (value & PLAIN) | (old & SETUP)
        elif off == INTF:
            value = old & value & INTF_CLEARABLE
        self.regs[i] = value

    def host_reset(self):
        self.regs[:8], self.regs[DADDR // 4] = [0] * 8, 0
        self.regs[INTF // 4] |= RESET_FLAG
        self.fresh_toggles()

    def fresh_toggles(self):
        self.out_data1, self.in_data1 = [False] * 8, [False] * 8

    def answers(self, address):
        return self.regs[DADDR // 4] == 0x80 | address

    def store(self, ep, data):
        at = self.ram(8 * ep + 4)
        for i in range(0, len(data), 2):
            self.set_ram(at + i, int.from_bytes(data[i:i + 2], "little"))
        self.set_ram(8 * ep + 6, self.ram(8 * ep + 6) & ~0x3FF | len(data))

    def rx_nak(self, ep, flags):
        self.regs[ep] = (self.regs[ep] & ~(STAT_RX | SETUP)) | NAK << 12 | flags

    def host_setup(self, address, packet):
        epr = self.regs[0]
        if not self.answers(address) or not epr & STAT_RX:
            return PENDING                       # no handshake: the host sends it again
        self.store(0, packet)
        if epr & CTR_RX:
            self.regs[0] = (epr & ~STAT_RX) | NAK << 12
        else:
            self.rx_nak(0, CTR_RX | SETUP)
        return True

    def host_out(self, address, ep, data):
        epr = self.regs[ep]
        status = epr >> 12 & 3
        if not self.answers(address) or status in (0, NAK):
            return PENDING
        if status == STALL:
            return "stall"
        if ep:
            if bool(epr & DTOG_RX) != self.out_data1[ep]:
                return "discarded"
            self.out_data1[ep] = not self.out_data1[ep]
            self.regs[ep] ^= DTOG_RX
        self.store(ep, data)
        self.rx_nak(ep, CTR_RX)
        return True

    def host_in(self, address, ep):
        epr = self.regs[ep]
        status = epr >> 4 & 3
        if not self.answers(address) or status in (0, NAK):
            return PENDING
        if status == STALL:
            return "stall"
        at, count = self.ram(8 * ep), self.ram(8 * ep + 2) & 0x3FF
        words = b"".join(struct.pack("<H", self.ram(at + i)) for i in range(0, count, 2))
        self.regs[ep] = (epr & ~STAT_TX) | NAK << 4 | CTR_TX
        if ep:
            self.regs[ep] ^= DTOG_TX
            if bool(epr & DTOG_TX) != self.in_data1[ep]:
                return PENDING                   # a repeat: the host drops it and asks again
            self.in_data1[ep] = not self.in_data1[ep]
        return words[:count]


def unfinished_writes(fmc, drive, fpga):
    """The memories with an erase or a program begun and not seen complete by the image (Fmc of boot_own_chip.py, Nor of boot_own_app_emu.py):
    the busy bit was not polled down, or a write enable still waits for its command."""
    return ["internal flash"] * bool(fmc.busy) + [name for name, nor in (("drive", drive), ("FPGA flash", fpga)) if nor.busy or nor.wel]


# ---------------------------------------------------------------- the machine


class Machine:
    """The image on the chips, and the hand-over between it and the client thread (`call`)."""

    def __init__(self, image, flash, info, drive, fpga, start=Start.IN_RAM):
        self.image, self.start_flash, self.info, self.drive, self.fpga, self.start = image, flash, info, drive, fpga, start
        self.bad_cell, self.flash_ops = None, []  # planted fault: bit 0 of the byte at this address reads 0 once its page was erased
        self.op, self.until, self.result = None, 0.0, None
        self.to_host, self.to_cpu = threading.Semaphore(0), threading.Semaphore(0)
        self.finished, self.ended, self.quiet, self.problems = False, None, 0, []
        self.polls, self.answered, self.client = 0, 0, None
        self.hold, self.held_at_copy = None, None  # the PowerHold of a start from the flash; PA1 as the first word of the loader reaches the RAM
        self.end, self.unfinished = End.RUNS_ON, []       # how the image stopped; if by OFF or RESET: the memories with a write not complete

    # ---- client side
    def now(self):
        return self.st["cyc"] / CPU_HZ if hasattr(self, "st") else 0.0

    def call(self, op, wait_s):
        """Run `op` at the polls of the image until it gives something else than PENDING, at most `wait_s` of model time (then TIMEOUT)."""
        if self.ended:
            raise MachineStopped(self.ended)
        self.op, self.until = op, self.now() + wait_s
        self.to_cpu.release()
        self.to_host.acquire()
        if self.ended:
            raise MachineStopped(self.ended)
        return self.result

    # ---- image side
    def on_poll(self):
        self.st["gpa_reads"] = 0                 # run_boot ends a bootloader run by this count; here the client ends the run
        self.polls += 1
        if self.finished:                        # the client may end before its first request
            self.st["stop"] = "idle"
            self.mu.emu_stop()
            return
        if self.op is None:
            self.to_cpu.acquire()                # the first request of the client
            if self.finished:
                return self.on_poll()
        result = self.op()
        if result is PENDING:
            if self.now() < self.until:
                self.quiet += 1
                if self.quiet > QUIET_POLLS:
                    self.st["cyc"] += WARP_CYCLES
                return
            result = TIMEOUT
        self.quiet, self.result, self.op = 0, result, None
        self.answered += 1
        self.to_host.release()
        self.to_cpu.acquire()                    # the client runs now, up to its next request or its end
        if self.finished:
            self.st["stop"] = "idle"
            self.mu.emu_stop()

    def word(self, a):
        return int.from_bytes(self.mu.mem_read(a, 4), "little")

    def put(self, a, value):
        self.mu.mem_write(a, struct.pack("<I", value & 0xFFFFFFFF))

    def clocked(self, bit, name):
        if self.word(APB1EN) & bit:
            return True
        self.problems.append("access to %s without its clock enable bit" % name)
        return False

    def on_usb_read(self, uc, access, addr, size, value, ud):
        leave_it_block(uc)
        off = (addr & ~3) - USBD
        if off < 0x54 and self.clocked(USBD_BIT, "USBD"):
            if off == INTF:
                self.on_poll()
            self.put(addr & ~3, self.usb.read(off))

    def on_usb_write(self, uc, access, addr, size, value, ud):
        leave_it_block(uc)
        off = (addr & ~3) - USBD
        if off < 0x54 and self.clocked(USBD_BIT, "USBD"):
            self.usb.write(off, value)

    def on_spi1_read(self, uc, access, addr, size, value, ud):
        leave_it_block(uc)
        a = (addr & ~3) - SPI1
        if a == 0x08:
            self.put(SPI1 + 8, 2 | self.fpga.rbne)
        elif a == 0x0C:
            self.put(SPI1 + 0x0C, self.fpga.rx)
            self.fpga.rbne = False

    def on_spi1_write(self, uc, access, addr, size, value, ud):
        leave_it_block(uc)
        if (addr & ~3) == SPI1 + 0x0C and self.clocked(SPI1_BIT, "SPI1"):
            self.fpga.data(value & 0xFF)

    def on_pin_write(self, uc, access, addr, size, value, ud):
        """The chip select of the FPGA flash (PB12) and the power hold (PA1), through GPIOx_BOP (0x10) and GPIOx_BC (0x14). PA1 low ends the run.
        HYPOTHESIS: the supply is gone at once and with the charger in too; a scope on the 3.3 V rail at the end of an install."""
        leave_it_block(uc)
        a = addr & ~3
        for port, pin in ((GPIOB, 12), (GPIOA, 1)):
            high = a == port + 0x10 and value >> pin & 1
            low = (a == port + 0x14 and value >> pin & 1) or (a == port + 0x10 and value >> 16 + pin & 1 and not high)
            if port == GPIOB and (high or low):
                self.fpga.cs(bool(low))
            elif low:
                self.end, self.st["stop"] = End.OFF, "idle"
                self.mu.emu_stop()

    def on_copy(self, uc, access, addr, size, value, ud):
        """The first write to the link address: the start code begins its loop over the image."""
        leave_it_block(uc)
        if self.held_at_copy is None:
            self.held_at_copy = self.hold.output and self.hold.high

    def on_adc_read(self, uc, access, addr, size, value, ud):
        """ADC0 (GD32F30x manual): a calibration or conversion is over at the next read; the two results are chosen:
        battery 4.0 V, supply 3.3 V. HYPOTHESIS: no time passes in a conversion."""
        leave_it_block(uc)
        a = addr & ~3
        if a == ADC0:
            self.put(a, self.word(a) | 2)
        elif a == ADC0 + 8:
            self.put(a, self.word(a) & ~(1 << 22 | 0xC))
        elif a == ADC0 + 0x4C:
            self.put(a, {15: 3402, 17: 1489}.get(self.word(ADC0 + 0x34) & 31, 0))

    def on_boot_read(self, uc, access, addr, size, value, ud):
        if self.bad_cell is not None and addr <= self.bad_cell < addr + size and ("erase", self.bad_cell & -PAGE_BYTES, 0) in self.flash_ops:
            uc.mem_write(self.bad_cell, bytes([uc.mem_read(self.bad_cell, 1)[0] & 0xFE]))

    def on_apb1_reset(self, uc, access, addr, size, value, ud):
        leave_it_block(uc)
        if value & USBD_BIT:
            self.usb.clear()

    def prepare(self, mu, st):
        link, _ = E.header_of(self.image)
        self.mu, self.st, self.usb = mu, st, UsbDevice(mu)
        if self.start is Start.IN_RAM:
            mu.mem_write(link, self.image)
            E.set_state(mu, st, E.Monitor(), E.CLEAN)
        else:                                    # the RAM holds junk: the program in the flash has to bring the image there
            state = AT_JUMP if self.start is Start.UPDATE_FILE else E.CLEAN
            E.set_state(mu, st, E.Monitor(), dict(state, sp=self.word(self.start.value)))
            if self.start is Start.UPDATE_FILE:
                self.put(B.RCU_APB2EN, AT_JUMP_APB2EN)
            self.hold = PowerHold(output=self.start is Start.UPDATE_FILE)
            self.hold.prepare(mu, st)
            mu.hook_add(UC_HOOK_MEM_WRITE, self.on_copy, begin=link, end=link + 3)
        E.skip_delays(mu, st, E.Monitor(), self.image, link)
        mu.mem_map(INFO, 0x1000)
        mu.mem_write(INFO, self.info)
        self.put(IDCODE, CHIP_ID)
        self.put(GPIOB + 8, 0xFFFF)              # HYPOTHESIS: the FPGA leaves the SPI1 lines still and high; a scope on them
        for kind, hook, first, last in (
                (UC_HOOK_MEM_READ, self.on_usb_read, USBD, USBD + 0x5F), (UC_HOOK_MEM_WRITE, self.on_usb_write, USBD, USBD + 0x5F),
                (UC_HOOK_MEM_READ, self.on_spi1_read, SPI1, SPI1 + 0x1F), (UC_HOOK_MEM_WRITE, self.on_spi1_write, SPI1, SPI1 + 0x1F),
                (UC_HOOK_MEM_READ, self.on_adc_read, ADC0, ADC0 + 0x4F), (UC_HOOK_MEM_WRITE, self.on_apb1_reset, APB1RST, APB1RST + 3),
                (UC_HOOK_MEM_WRITE, self.on_pin_write, GPIOA, GPIOB + 0x1F), (UC_HOOK_MEM_READ, self.on_boot_read, FLASH_BASE, APP_BASE - 1)):
            mu.hook_add(kind, hook, begin=first, end=last)
        self.client.start()                      # not earlier: its first request needs the USB device made above

    def progress(self):
        """Changes as long as the image does something for its host: requests answered, watchdog kicks."""
        return self.answered, self.st["fw"].kicks if hasattr(self, "st") else 0

    def state(self):
        """One line for a run that stands still."""
        if not hasattr(self, "st"):
            return "the image was not started"
        return "polls %d, answered %d, model time %.3f s, kicks %d, D+ pull-up %s, PC %#x, SP %#x, client %s, USB registers %s" % (
            self.polls, self.answered, self.now(), self.st["fw"].kicks, self.st["attach"], self.mu.reg_read(UC_ARM_REG_PC),
            self.mu.reg_read(UC_ARM_REG_SP), "ended" if self.finished else "waits" if self.op else "runs", " ".join("%x" % r for r in self.usb.regs))

    def run(self, job):
        """Run the image with `job()` as the client until the job is over or the image stops; the run_boot result."""
        def client():
            try:
                job()
            finally:
                self.finished = True
                self.to_cpu.release()
        self.client = threading.Thread(target=client, daemon=True)
        link, entry = E.header_of(self.image)
        r = B.run_boot(self.start_flash, b"", max_insn=MAX_INSN, prepare=self.prepare, ranges=((FLASH_BASE, STATUS_PAGE),), jump=False,
                       nor=lambda _: self.drive, entry=self.start.value or (None, link + entry), inject_at=dict(ops=self.flash_ops))
        if r.reset:
            self.end = End.RESET
        if self.end is not End.RUNS_ON:
            self.unfinished = unfinished_writes(r.fmc, self.drive, self.fpga)
        self.ended = "the unit was reset" if r.reset else r.fault or ("the unit was switched off" if self.end is End.OFF else "the run is over")
        self.to_host.release()
        self.client.join(CLIENT_END_S)
        return r


# ---------------------------------------------------------------- the USB host


class UsbPort:
    """A USB host that enumerates the device and opens its serial port; the client carries the bytes of the two bulk endpoints itself."""

    def __init__(self, machine):
        self.m, self.address = machine, 0
        self.data_out = self.data_in = self.usb_id = None

    def sleep(self, seconds):
        self.m.call(lambda: PENDING, seconds)

    def bus(self, op, what, wait_s=2.0):
        got = self.m.call(op, wait_s)
        if got is TIMEOUT or got == "stall":
            raise StepFail("USB: %s: %s" % (what, "STALL" if got == "stall" else "no answer within %.0f s" % wait_s))
        return got

    def control(self, what, request_type, request, value, index, length=0, data=b""):
        usb, address = self.m.usb, self.address
        length = len(data) or length
        packet = struct.pack("<BBHHH", request_type, request, value, index, length)
        self.bus(lambda: usb.host_setup(address, packet), what + " SETUP")
        if request_type & 0x80:
            got = b""
            while len(got) < length:
                part = self.bus(lambda: usb.host_in(address, 0), what + " data")
                got += part
                if len(part) < 8:
                    break
            self.bus(lambda: usb.host_out(address, 0, b""), what + " status")
            return got
        for i in range(0, len(data), 8):
            self.bus(lambda: usb.host_out(address, 0, data[i:i + 8]), what + " data")
        if self.bus(lambda: usb.host_in(address, 0), what + " status") != b"":
            raise StepFail("USB: %s: the status packet is not empty" % what)
        return b""

    def bus_reset(self):
        usb, self.address = self.m.usb, 0
        self.bus(lambda: usb.host_reset() or True, "bus reset")
        self.bus(lambda: True if usb.answers(0) else PENDING, "the device after a bus reset")

    def reopen(self):
        """The cable is in: attach, bus reset, the requests of a PC (USB 2.0 9.1.2, 9.4), then the serial port is opened (CDC: line coding, DTR)."""
        usb = self.m.usb
        self.bus(lambda: True if self.m.st["attach"] else PENDING, "the pull-up of D+", 5.0)
        self.bus_reset()
        self.control("GET_DESCRIPTOR device, 64 bytes", 0x80, 6, 0x0100, 0, 64)
        self.bus_reset()
        self.control("SET_ADDRESS", 0x00, 5, 7, 0)
        self.address = 7
        device = self.control("GET_DESCRIPTOR device", 0x80, 6, 0x0100, 0, 18)
        if len(device) != 18:
            raise StepFail("USB: a device descriptor of %d bytes" % len(device))
        self.usb_id = struct.unpack_from("<HH", device, 8)
        head = self.control("GET_DESCRIPTOR configuration, 9 bytes", 0x80, 6, 0x0200, 0, 9)
        total = struct.unpack_from("<H", head, 2)[0]
        config = self.control("GET_DESCRIPTOR configuration", 0x80, 6, 0x0200, 0, total)
        if len(config) != total:
            raise StepFail("USB: a configuration of %d bytes, %d announced" % (len(config), total))
        at, ends = 0, {}
        while at < total and config[at]:
            if config[at + 1] == 5 and config[at + 3] & 3 == 2:                 # a bulk endpoint
                ends[config[at + 2] >> 7] = config[at + 2] & 15
            at += config[at]
        self.data_out, self.data_in = ends[0], ends[1]
        self.control("SET_CONFIGURATION", 0x00, 9, config[5], 0)
        usb.fresh_toggles()
        self.control("SET_LINE_CODING", 0x21, 0x20, 0, 0, data=struct.pack("<IBBB", 115200, 0, 0, 8))
        self.control("SET_CONTROL_LINE_STATE", 0x21, 0x22, 1, 0)


# ---------------------------------------------------------------- the steps


class Log:
    """The step lines: each printed at once and kept as (name, problem or None)."""

    def __init__(self):
        self.results = []

    def tell(self, name, problems, seconds, polls=0, model_s=0.0, note=""):
        problem = "; ".join(problems[:3])
        self.results.append((name, problem or None))
        print("step %d %s %s (%.1f s, %d polls, %.3f s model time)%s" % (
            len(self.results), name, "FAIL: " + problem if problem else "PASS", seconds, polls, model_s, " " + note if note else ""), flush=True)

    def failed(self):
        return [name for name, problem in self.results if problem]


class Bench:
    """One start of the loader image on this flash. The client is `job` of a subclass: it runs its parts through `step`.
    After `run`: `r` = the run_boot result, `log` = the steps."""
    VERDICT = "ramloader_e2e_emu"
    child = None                                 # the process of the client, when it is one
    off_is_the_end = False                       # a step took the release of PA1 as its end; any other release is a problem

    def __init__(self, image, flash, log, label="", start=Start.IN_RAM):
        rnd = random.Random(1227)
        info = bytearray(rnd.randbytes(0x1000))
        struct.pack_into("<H", info, 0x7E0, FLASH_SIZE // 1024)
        drive, fpga = rnd.randbytes(0x40000).ljust(8 << 20, b"\xff"), rnd.randbytes(0x20000).ljust(2 << 20, b"\xff")
        self.flash0, self.log, self.label = bytes(flash), log, label
        self.nor0 = drive, fpga
        self.m = Machine(image, self.flash0, bytes(info), Nor(drive), FpgaNor(fpga), start)
        self.port, self.r, self.over = UsbPort(self.m), None, False
        self.step_name = "before the first step"

    def step(self, name, work):
        """Run a part of the client's work and print its line; a failure is told once, in the innermost part."""
        self.step_name = name = self.label + name
        begin, polls, model = time.monotonic(), self.m.polls, self.m.now()
        problems = []
        try:
            return work()
        except (StepFail, MachineStopped) as err:
            problems.append(str(err))
            raise
        except Exception as err:
            problems.append("%s: %s" % (type(err).__name__, err))       # a fault of this tool or the client: named, never a PASS
            raise
        finally:
            self.log.tell(name, problems, time.monotonic() - begin, self.m.polls - polls, self.m.now() - model)

    def enumeration(self):
        self.port.reopen()
        if self.port.usb_id != USB_ID:
            raise StepFail("USB id %04x:%04x" % self.port.usb_id)

    def power_held(self):
        """The power hold of a start from the flash: the user may let go of the power key before the loader itself runs."""
        if not self.m.held_at_copy:
            raise StepFail("PA1 is low when the start code begins the loop over the loader: the scope goes off with the power key")

    def power_problems(self):
        if self.m.end is not End.OFF or self.off_is_the_end:
            return []
        return ["the power hold PA1 was released" + "".join(", the write into the %s was not complete" % name for name in self.m.unfinished)]

    def overdue(self):
        """Another reason to end the run now, or None."""
        return None

    def watch(self):
        """A thread: ends the process when the image neither answered the host nor kicked the watchdog for STALL_S. A kick counts because the
        image computes for minutes without a poll (a CRC-32 of the drive) and kicks meanwhile."""
        seen, since = None, time.monotonic()
        while not self.over:
            time.sleep(1)
            progress = self.m.progress()
            if progress != seen or self.m.ended:
                seen, since = progress, time.monotonic()
            why = "STALL" if time.monotonic() - since > STALL_S else self.overdue()
            if why and not self.over:
                if self.child and self.child.poll() is None:
                    self.child.kill()
                print("%s in step '%s': %s\nVERDICT %s FAIL" % (why, self.step_name, self.m.state(), self.VERDICT), flush=True)
                os._exit(1)

    def run(self):
        begin = time.monotonic()
        threading.Thread(target=self.watch, daemon=True).start()
        r = self.r = self.m.run(self.job)
        self.over = True
        problems = r.violations + r.watchdog + self.m.fpga.violations + self.m.problems + self.power_problems() + [r.fault] * bool(r.fault)
        for name, nor, start in zip(("drive", "FPGA flash"), (self.m.drive, self.m.fpga), self.nor0):
            problems += ["the %s changed" % name] * (bytes(nor.image) != start)
        self.log.tell(self.label + "chip models: no violation", problems, time.monotonic() - begin, self.m.polls, self.m.now())


# ---------------------------------------------------------------- the judgment of a flash


def compare(log, name, flash, dump, boot, app):
    """Every byte of the end flash by the rule of ramloader_end_flash.py."""
    begin, problems = time.monotonic(), []
    for row in compare_ranges(flash, expected(dump, boot, app)):
        if row["count"]:
            problems.append("%s: %d bytes differ, the first at %#010x" % (row["what"], row["count"], row["first"] or row["start"]))
        print("  0x%08X..0x%08X %7d B %s %s" % (row["start"], row["start"] + row["bytes"], row["bytes"], "DIFFERS" if row["count"] else "same", row["what"]),
              flush=True)
    log.tell(name, problems, time.monotonic() - begin)


def start_bootloader(log, name, flash, drive, want_app, after=None):
    """Our bootloader on this flash: it starts the app, or it reaches the USB rescue. `after`: the run_boot result whose own reset leads here
    (its reset flags and the RAM that survives); None: a power-on (boot_own_emu.py: junk in the RAM, only the flash is kept)."""
    begin = time.monotonic()
    cause, kept = (after.reset_flags | B.SOFTWARE, after.kept) if after else (B.POWER_ON, None)
    r = B.run_boot(flash, drive, max_insn=B.KEY_INSN, cause=cause, kept=kept)
    problems = B.common(r, flash, drive)
    if want_app:
        problems += [] if r.jump else ["the app was not started: %s" % (r.fault or ("rescue" if r.attach else "no jump"))]
        note = "jump to %#010x, MSP %#010x" % r.jump if r.jump else ""
    else:
        problems += B.rescue_loop_problems(r) + ["the app was started"] * bool(r.jump)
        note = "USB attached, %d polls of the rescue loop" % r.st["gpa_reads"]
    log.tell(name, problems, time.monotonic() - begin, note=note)


class PowerHold:
    """The power hold PA1 of a start: its level and mode as the start code sets them (GPIOx_CTL0, _OCTL, _BOP, _BC). It begins low; `output`:
    its mode at the begin."""

    def __init__(self, output=False):
        self.high, self.output, self.dropped = False, output, False

    def prepare(self, mu, st):
        mu.hook_add(UC_HOOK_MEM_WRITE, self.on_write, begin=GPIOA, end=GPIOA + 0x1F)

    def on_write(self, uc, access, addr, size, value, ud):
        a = (addr & ~3) - GPIOA
        if a == 0:
            self.output = value >> 4 & 0xF in (1, 2, 3)                 # push-pull output, any speed
        elif a == 0x0C:
            self.high = bool(value & 2)
        elif a == 0x10 and value & (2 | 2 << 16):
            self.high = bool(value & 2)
        elif a == 0x14 and value & 2:
            self.high = False
        self.dropped |= self.output and not self.high


def start_original(log, name, flash, dump):
    """A reset on a cut flash: the interim page 0 hands over to the app of the dump."""
    begin, hold = time.monotonic(), PowerHold()
    base = ORIGINAL_APP_BASE - FLASH_BASE
    sp, reset = struct.unpack_from("<II", dump, base)
    r = B.run_boot(flash, b"\xff" * PAGE_BYTES, prepare=hold.prepare)
    vtor = int.from_bytes(r.mu.mem_read(VTOR, 4), "little")
    problems = r.violations + r.watchdog + ["the start wrote the flash"] * bool(r.ops)
    if r.jump != (reset & ~1, sp):
        problems.append("reached %s, wanted %#010x with MSP %#010x" % ("%#010x with MSP %#010x" % r.jump if r.jump else r.fault or "a reset", reset & ~1, sp))
    if vtor != ORIGINAL_APP_BASE:
        problems.append("VTOR %#010x" % vtor)
    if not (hold.high and hold.output) or hold.dropped:
        problems.append("PA1 is not driven high all the time (level %d, output %d, was low %d)" % (hold.high, hold.output, hold.dropped))
    if bytes(flash[base:STATUS_PAGE - FLASH_BASE]) != dump[base:STATUS_PAGE - FLASH_BASE]:
        problems.append("the original app is not whole")
    log.tell(name, problems, time.monotonic() - begin, note="at %#010x, VTOR %#010x, PA1 %s" % ((r.jump or (0, 0))[0], vtor, "high" if hold.high else "low"))


def cut_points(ops):
    """Numbers of flash operations done at a cut: after the interim page 0, in the middle of a page behind it, before the last erase of page 0."""
    first, last = [i for i, op in enumerate(ops) if op[:2] == ("erase", FLASH_BASE)][:2]
    pages = [i for i, op in enumerate(ops) if op[0] == "erase" and first < i < last]
    half = PAGE_BYTES // 8                # words of half a page
    # written: the bootloader may leave pages empty
    written = [i for i in pages if ops[i + half][0] != "erase" and ops[i + half][1] // PAGE_BYTES == ops[i][1] // PAGE_BYTES]
    return pages[0], written[len(written) // 2] + half, last


if __name__ == "__main__":
    sys.exit("ramloader_e2e_emu.py is a library: run ramloader_e2e_tool.py")
