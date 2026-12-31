#!/usr/bin/env python3
"""The command line tool reowon.mjs against the built RAM loader image, host only: the machine of ramloader_e2e_emu.py (the image under Unicorn on
models of the USB device, the flash controller, the ADC and both NOR flashes) with the tool as the host. The tool runs unchanged as a Node child
process; its serial port is the slave of a pseudo terminal, and a pump carries the bytes between the master and the bulk endpoints of the model.
First `status`, `backup` and `install` of one release file on the dump of the original flash; the end flash is judged by ramloader_end_flash.py
and started, both FPGA slots are compared with the images of the release file. Every install but that of --update-app begins on the original
firmware, so it must end with the unit switched off (PA1 released) once every write is complete; the start of the end flash is a power-on. The flash behind the
bootloader alone must start the rescue, and the flash of a cut at three places of the bootloader write must start the original app. With --after-cut
a new loader then runs `backup` and `install` on the flash of the middle cut, which still starts the original app, judged in the same way.
With --update-app then, on the installed flash, `backup` and `install` of a release file that differs in the app alone: only the app may be
written, the unit must restart (not switch off), and the bootloader must start the new app from that reset, not from a power-on.
With --round-trip then, on the installed flash, `backup` and `restore` (the result
compared with the start byte by byte; not started: the emulator has no model for the original bootloader, it fails on the untouched DUMP too),
and `backup` and `install` again. No serial port of a device and no unit is opened.

With --from-update-file the first start is not a loader in the RAM: the flash is what the original bootloader leaves of our Scope.upp (its app area
= the app section of loader_start.py, all else of DUMP), and the run begins at its jump into that section; and the flash of the first cut, behind the
interim page 0, runs from the reset vector until `status` has its answer: page 0, start code, loader. Both begin with PA1 (power hold) low, and it
must be high before the start code copies the loader.

Usage: ramloader_e2e_tool.py ELF DUMP BOOTLOADER APP [--from-update-file] [--after-cut] [--update-app APP2] [--round-trip | --made-backup] [--fault NAME]
  ELF: cargo build --release --bin hds307s-ramloader in ramloader (any build: nothing here knows an address of it)
  DUMP: the 512 KB internal flash of a unit with the original firmware; BOOTLOADER, APP: the files to install (APP may be the update file of a release).
       The release file is made of the image of this ELF, BOOTLOADER, APP and two made-up FPGA
       images; the tool is a copy of the one beside this script with the pin of this ELF. ramloader.pin is neither read nor written.
  --from-update-file: see above. Not with --round-trip: the way back needs the app of OWON's file, which this flash does not hold.
  --update-app APP2: the app of the update (the update file of a release or the image itself), another one than APP. Not with --fault.
  --made-backup: the short run: this script writes the backup of the start (that of --update-app too), the tool runs `status` and `install`.
       A short APP makes it shorter still.
  --fault NAME: one planted fault (FAULTS); PASS = exactly the step the fault belongs to FAILs.
Reads the files named and the tool; writes only into a fresh temporary directory (release file, copy of the tool, backups, the tool's output).
Prints `step N <name> PASS|FAIL` as each step ends, the lines of the tool behind it, and a VERDICT line.
Exit: 0 PASS, 1 FAIL, 2 usage, 97 refused on a machine that is not the build host.
Needs unicorn, arm-none-eabi-objcopy, node and the serial package (`npm ci` in cli/).

How the bytes travel: the pump is the client thread of the machine, so the image and the pump never run at the same time, while the tool is a
process of its own and runs in real time. At each poll of the image the pump does at most one transaction that changes the device: a waiting
packet of the tool (OUT) or, when the device takes none, a packet of the loader (IN). With nothing to carry the pump waits IDLE_WALL_S for the
terminal and lets the image poll for IDLE_MODEL_S, so the time of the model never runs ahead of the real time.
The clock of the tool: the emulated image is far slower than the unit (the loader's CRC-32 of the 8 MB drive takes minutes here, the tool waits
87 s for it), so the tool's Node process is started with a preload (SLOW_CLOCK) that makes its clock and its timers SLOWER times slower. The
tool's files are unchanged; its deadlines are not proven by this run. HYPOTHESIS: the loader does not depend on the real time between two
packets; the unit run."""
import argparse
import copy
import hashlib
import json
import os
import pty
import re
import select
import shutil
import subprocess
import sys
import tempfile
import termios
import time
import tty
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)   # -I drops the script dir from sys.path
sys.path.insert(0, os.path.join(HERE, "..", "common"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "bitstream"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "package"))
import boot_own_emu as B  # noqa: E402
import loader_start  # noqa: E402
import ramloader_e2e_emu as M  # noqa: E402
import ramloader_emu as E  # noqa: E402
import ramloader_pin as P  # noqa: E402
import reowon_rig  # noqa: E402
from boot_own_app_emu import FpgaNor, Nor  # noqa: E402
from flashmap import APP_BASE, CALIBRATION, FLASH_BASE, ORIGINAL_APP_BASE, RECORD_BYTES, STATUS_PAGE  # noqa: E402
from heavy_guard import heavy_guard  # noqa: E402
from loader_on_pty import ORIGINAL_IMAGE_BYTES, ORIGINAL_IMAGE_CRC, made_up_fpga  # noqa: E402
from ramloader_model import JUMP_RECORD, JUMP_RECORD_AT  # noqa: E402

NODE = shutil.which("node")
IDLE_WALL_S, IDLE_MODEL_S = 0.002, 0.001
COMMAND_WALL_S = 3600                            # a command of the tool that runs longer, with an image that is alive: a state dump and exit 1
SLOWER = 50
SLOW_CLOCK = "data:text/javascript," + (
    "const now = performance.now.bind(performance), set = globalThis.setTimeout;"
    "performance.now = () => now() / %d;"
    "globalThis.setTimeout = (run, ms, ...rest) => set(run, ms * %d, ...rest);" % (SLOWER, SLOWER))
CHILD_END_S = 60                                 # real time the tool has to end once the unit is gone (below CLIENT_END_S)
RUNS_ON, RESET, OFF = M.End.RUNS_ON, M.End.RESET, M.End.OFF
SLOT_B_AT, RESTORE_IMAGE_BYTES = 0x100000, 0x10000   # ramloader/src/areas.rs, in the FPGA flash; one 64 KB block, so nothing behind it changes
FPGA_IMAGE_BYTES = 0x30000                       # of the release file: longer than what the made-up FPGA flash of Bench holds at the start


def end_problem(code, said, end, wanted, unfinished):
    """Why a command did not end as it must, or None. `code`: the exit code of the tool (None: it did not end), `said`: its lines, `end`, `wanted`:
    M.End, `unfinished`: the memories whose last write was not complete at that end."""
    last = said[-1] if said else "no line"
    if code is None:
        return "%s and the tool has not ended %d s later: %s" % (end.value, CHILD_END_S, last)
    if code:
        return "the tool ended with %d%s: %s" % (code, "" if end is RUNS_ON else " and " + end.value, last)
    if end is not wanted:
        return "the tool ended with 0 and %s, wanted: %s" % (end.value, wanted.value)
    if unfinished:
        return "%s before the last write was complete: %s" % (end.value, ", ".join(unfinished))
    return None


class ToolBench(M.Bench):
    """One start of the loader image on `flash`: the commands [(step name, arguments of the tool, wanted M.End)] run one after the other.
    `nors`: the content of the drive and of the FPGA flash at the start (None: that of Bench).
    `bad_cell`: (step name, address) plants that fault of the machine when the step begins.
    After `run`: `start_nors` = the start of both flashes, `finished` = every command ended as wanted."""
    VERDICT = "ramloader_e2e_tool"

    def __init__(self, bed, flash, commands, label="", nors=None, bad_cell=None, start=M.Start.IN_RAM):
        super().__init__(bed.loader[0], flash, bed.log, label, start)
        self.bed, self.commands, self.planted = bed, commands, bad_cell
        if nors:
            self.m.drive, self.m.fpga = Nor(nors[0]), FpgaNor(nors[1])
            self.nor0 = nors
        self.start_nors, self.finished = self.nor0, False
        self.master, self.slave = pty.openpty()  # the slave stays open here: the master never sees a hang-up between two commands
        tty.setraw(self.slave)
        self.waiting, self.runs, self.child, self.since = b"", 0, None, time.monotonic()

    def expect_fpga(self, end):
        """What the FPGA flash must hold at the end, for a run that writes it: `run` compares with it instead of the start."""
        self.nor0 = self.nor0[0], end

    def transaction(self):
        """The op of one poll: OUT of the next waiting packet, else IN."""
        usb, port = self.m.usb, self.port
        if self.waiting:
            got = usb.host_out(port.address, port.data_out, self.waiting[:64])
            if got is not M.PENDING:
                return "out", got
        got = usb.host_in(port.address, port.data_in)
        return got if got is M.PENDING else ("in", got)

    def pump(self, child):
        """Carry bytes until the tool has ended."""
        busy, out_since, self.waiting = False, self.m.now(), b""
        while child.poll() is None:
            if select.select([self.master], [], [], 0 if busy or self.waiting else IDLE_WALL_S)[0]:
                if not self.waiting:
                    out_since = self.m.now()
                self.waiting += os.read(self.master, 4096)
            got = self.m.call(self.transaction, IDLE_MODEL_S)
            busy = got is not M.TIMEOUT
            if not busy:
                if self.waiting and self.m.now() - out_since > M.WRITE_TIMEOUT_S:
                    raise M.StepFail("USB: the loader takes no packet of the tool for %.0f s of its time" % M.WRITE_TIMEOUT_S)
                continue
            way, what = got
            if what in ("stall", "discarded"):
                raise M.StepFail("USB: the data endpoint (%s) answers %s" % (way, what))
            if way == "out":
                self.waiting, out_since = self.waiting[64:], self.m.now()
            elif what:
                os.write(self.master, what)

    def open_port(self, dtr):
        """What a PC sends when a program opens (dtr 1) or closes the serial port."""
        if dtr:
            termios.tcflush(self.slave, termios.TCIOFLUSH)
            self.port.control("SET_LINE_CODING", 0x21, 0x20, 0, 0, data=b"\x00\xc2\x01\x00\x00\x00\x08")
        self.port.control("SET_CONTROL_LINE_STATE", 0x21, 0x22, dtr, 0)

    def command(self, name, args, wanted):
        if self.planted and self.planted[0] == name:
            self.m.bad_cell = self.planted[1]
        self.runs += 1
        out = os.path.join(self.bed.work, "%s%d.out" % (self.label.replace(" ", "_").replace(":", ""), self.runs))
        self.open_port(1)
        end = RUNS_ON
        yes = self.bed.yes_to_the_image(self.m.fpga.image) if args[0] == "install" else []
        argv = [NODE, "--import", SLOW_CLOCK, self.bed.tool, "--port", os.ttyname(self.slave), *args, *yes]
        with open(out, "w") as f, subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=f, stderr=subprocess.STDOUT) as child:
            self.child, self.since = child, time.monotonic()
            try:
                self.pump(child)
                if wanted is not RUNS_ON and child.returncode == 0:
                    self.port.sleep(1.0)
            except M.MachineStopped:
                end = self.m.end
                if end is RUNS_ON:
                    raise
            finally:
                if child.poll() is None and end is RUNS_ON:
                    child.kill()
            try:
                code = child.wait(CHILD_END_S)
            except subprocess.TimeoutExpired:
                child.kill()
                code = None
        with open(out) as f:
            said = f.read().splitlines()
        for line in said:
            print("    | " + line, flush=True)
        problem = end_problem(code, said, end, wanted, self.m.unfinished)
        if problem:
            raise M.StepFail(problem)
        if end is RUNS_ON:
            self.open_port(0)
        self.off_is_the_end = end is OFF
        self.judge_said(args[0], said)

    def judge_said(self, command, said):
        """What the lines `said` of a `command` that ended as wanted must tell."""
        if command == "status":
            judge_status("\n".join(said))

    def job(self):
        try:
            self.step("enumeration", self.enumeration)
            if self.m.start is not M.Start.IN_RAM:
                self.step("power hold before the loop of the start code", self.power_held)
            for name, args, wanted in self.commands:
                self.step(name, lambda: self.command(self.label + name, args, wanted))
            self.finished = True
        except Exception as err:                                        # noqa: BLE001  told by its step; one between two steps is told here
            if not self.log.failed():
                self.log.tell(self.label + "tool", ["%s: %s" % (type(err).__name__, err)], 0.0)

    def overdue(self):
        """A tool that never ends while the image polls on."""
        return "TOO LONG" if time.monotonic() - self.since > COMMAND_WALL_S else None

    def run(self):
        try:
            super().run()
        finally:
            os.close(self.master)
            os.close(self.slave)

    def nors(self):
        return bytes(self.m.drive.image), bytes(self.m.fpga.image)


class Bed:
    """What every start shares: the loader image, the files to install, the release file made of them, the copy of the tool that pins its loader
    (`change`: a planted fault of it, see tool_copy), the log, the temporary directory. `boot` and `app` None: a run that installs nothing."""

    def __init__(self, loader, pin_line, boot, app, work, change=None):
        self.loader, self.boot, self.app, self.work, self.log = loader, boot, app, work, M.Log()
        self.fpga_image, self.restore_image = made_up_fpga(FPGA_IMAGE_BYTES, 5), made_up_fpga(RESTORE_IMAGE_BYTES, 6)
        self.tool = reowon_rig.tool_copy(work, pin_line, change)
        self.release = self.release_file("REOWON.UPP") if boot else None

    @classmethod
    def of_elf(cls, elf, boot, app, work, change=None):
        """The Bed of a finished build `elf` of the loader."""
        image, path = E.build_image(elf, work), os.path.join(work, "loader.bin")
        with open(path, "wb") as f:
            f.write(image)
        pin_line = P.pin_of_build(elf, path)
        return cls((image, P.parse(pin_line)), pin_line, boot, app, work, change)

    def release_file(self, name):
        path, fmt = os.path.join(self.work, name), reowon_rig.update_file
        package = fmt.Package("0" * 40, APP_BASE, self.loader[0], self.boot, self.app, fmt.Fpga(self.fpga_image, 1, 1), self.restore_image, "hds307s")
        with open(path, "wb") as f:
            f.write(fmt.build(package))
        return path

    def with_app(self, app):
        """This bed with a release file that differs in the app alone."""
        other = copy.copy(self)
        other.app = app
        other.release = other.release_file("UPDATE.UPP")
        return other

    def folder(self, name):
        return os.path.join(self.work, name)

    def status(self):
        return "status", ["status"], RUNS_ON

    def backup(self, name):
        return "backup", ["backup", self.folder(name)], RUNS_ON

    def made_backup(self, name, bench):
        """The folder that `backup` would leave of the start of `bench`, with what `install` reads of its manifest."""
        drive, fpga = bench.start_nors
        os.mkdir(self.folder(name))
        files = {"internal.bin": bench.flash0, "option.bin": bench.m.info[0x7E0:0x810], "drive.bin": drive, "fpga.bin": fpga}
        for file, data in files.items():
            with open(os.path.join(self.folder(name), file), "wb") as f:
                f.write(data)
        record = {"chip_id": "%08x" % M.CHIP_ID, "jedec_drive": M.JEDEC, "jedec_fpga": M.JEDEC, "files": {
            file: {"length": len(data), "crc32": "%08x" % zlib.crc32(data), "sha256": hashlib.sha256(data).hexdigest()} for file, data in files.items()}}
        with open(os.path.join(self.folder(name), "manifest.json"), "w", encoding="utf-8") as f:
            json.dump(record, f)

    def install(self, backup, end=OFF):
        return "install", ["install", self.release, "--backup", self.folder(backup)], end

    def yes_to_the_image(self, fpga):
        """The option an install needs on the FPGA flash `fpga`: slot A holds neither the image of this release file nor the original image of the
        board `hds307s`. So it is on the made-up flash of Bench."""
        known = fpga.startswith(self.fpga_image) or zlib.crc32(fpga[:ORIGINAL_IMAGE_BYTES]) == ORIGINAL_IMAGE_CRC
        return [] if known else ["--unknown-original-image"]

    def restore(self, original, now):
        return "restore", ["restore", self.folder(original), "--backup", self.folder(now)], RUNS_ON

    def installed_fpga(self, start):
        """The FPGA flash `start` behind an install: both slots and, where a program can still set it, the jump record (engine/jump_record.rs)."""
        end, record = bytearray(start), slice(JUMP_RECORD_AT, JUMP_RECORD_AT + len(JUMP_RECORD))
        end[:len(self.fpga_image)] = self.fpga_image
        end[SLOT_B_AT:SLOT_B_AT + len(self.restore_image)] = self.restore_image
        if all(have & want == want for have, want in zip(start[record], JUMP_RECORD)):
            end[record] = JUMP_RECORD
        return bytes(end)

    def judge_ids(self, backup):
        """The chip ids that HELLO named to the tool (the manifest of a backup)."""
        with open(os.path.join(self.folder(backup), "manifest.json")) as f:
            told = json.load(f)
        got = told["jedec_drive"], told["jedec_fpga"], int(told["chip_id"], 16) & 0xFFF
        self.log.tell("the chip ids in the backup", [] if got == ("c84017", "c84017", 0x414) else [repr(got)], 0.0)

    def slot_a_bytes(self, backup):
        """The length of FPGA slot A as the loader told it to the tool (the manifest of a backup)."""
        with open(os.path.join(self.folder(backup), "manifest.json")) as f:
            parts = json.load(f)["files"]["fpga.bin"]["parts"]
        return next(part["length"] for part in parts if part["area"] == "fpga_a")


# ---------------------------------------------------------------- the judgment of the end


def judge_status(said):
    """What `status` must tell on the original firmware: the battery of the ADC model (4.0 V), nothing unfinished, and only the bootloader
    writable, as a whole."""
    battery = re.search(r"battery (\d+) mV", said)
    writable = [m.groups() for m in re.finditer(r"^  (\w+) .* access (\d)$", said, re.M) if m[2] != "0"]
    if not battery or not 3900 <= int(battery[1]) <= 4100 or "Unfinished areas: none." not in said or writable != [("boot", "1")]:
        raise M.StepFail("battery %s, writable areas %r; wanted 3900 to 4100 mV, the bootloader whole, nothing unfinished" % (
            battery and battery[1], writable))


def judge(log, name, got, want, ranges, notes=()):
    """`got`, `want`: (internal flash, drive, FPGA flash). Every range (what, chip, first, end) is printed and must be the same; `notes`: {what: text}."""
    begin, problems, notes = time.monotonic(), [], dict(notes)
    for what, chip, first, end in ranges:
        have, wanted = got[chip][first:end], want[chip][first:end]
        wrong = [i for i, (a, b) in enumerate(zip(have, wanted)) if a != b]
        count = len(wrong) + abs(len(have) - len(wanted))
        if count:
            problems.append("%s: %d bytes differ, the first at %#x" % (what, count, first + (wrong[0] if wrong else min(len(have), len(wanted)))))
        print("  %-10s 0x%06X..0x%06X %8d B %s %s%s" % (("internal", "drive", "FPGA flash")[chip], first, end, end - first, "DIFFERS" if count else "same",
                                                 what, notes.get(what, "")), flush=True)
    log.tell(name, problems, time.monotonic() - begin)


def judge_installed(bed, bench, before):
    """The end of an install that `bench` ran: every memory against the release file and the start (`before`: its internal flash), then the start of
    the end flash: from the reset of the loader if that ended the run, else a power-on."""
    log, label, (drive, fpga), image = bed.log, bench.label, bench.start_nors, len(bed.fpga_image)
    M.compare(log, label + "end flash byte by byte", bench.r.flash, before, bed.boot, bed.app)
    judge(log, label + "FPGA slots: the two images of the release file", (b"", *bench.nors()), (b"", drive, bed.installed_fpga(fpga)),
          (("FPGA image of the release file", 2, 0, image), ("FPGA flash behind the image: restore image and jump record, else as before", 2, image, len(fpga)),
           ("drive, as before", 1, 0, len(drive))))
    after, how = (bench.r, "restart by the loader") if bench.m.end is RESET else (None, "start of the end flash")
    M.start_bootloader(log, label + how + ": our app", bench.r.flash, drive, True, after)


def judge_restored(log, name, got, start, slot_a):
    """`got`, `start`: (internal flash, drive, FPGA flash) behind `restore` and before the first install, with the FPGA flash behind slot A as the install left it. All must be the same but the app
    record, which the loader leaves erased (ramloader/README.md "Way back", stream 2)."""
    record, status, cal = (a - FLASH_BASE for a in (STATUS_PAGE - RECORD_BYTES, STATUS_PAGE, CALIBRATION))
    erased = "app record: erased, not restored"
    want = start[0][:record] + b"\xFF" * RECORD_BYTES + start[0][status:], *start[1:]
    judge(log, name, got, want, (
        ("internal flash below the app record", 0, 0, record), (erased, 0, record, status), ("status page", 0, status, cal),
        ("calibration and all behind it", 0, cal, len(start[0])), ("drive", 1, 0, len(start[1])), ("FPGA slot A", 2, 0, slot_a),
        ("FPGA flash behind slot A", 2, slot_a, len(start[2]))), {erased: " (the start held %s)" % start[0][record:status].hex()})


# fault -> (what is planted, the step that must fail, needs --round-trip)
FAULTS = {
    "restart-for-off": ("the tool restarts the unit after the first install in place of switching it off", "install", False),
    "bad-cell": ("one byte in page 3 of the bootloader reads wrong from the erase of its page on", "install", False),
    "restore-bad-cell": ("one byte in page 3 of the original bootloader reads wrong from the erase of its page on, in restore", "way back: restore", True),
}


TOOL_CHANGES = {"restart-for-off": ("rl_session.js", 'ENDS.RESTARTED_NEW_IMAGE : ENDS.SWITCHED_OFF;', 'ENDS.RESTARTED_NEW_IMAGE : ENDS.RESTARTED_NEW_IMAGE;')}  # fault -> `change` of tool_copy


def bad_cell(image):
    return FLASH_BASE + next(i for i in range(M.BAD_CELL_FROM, len(image)) if image[i] & 1)


def updated_flash(dump, image):
    """The internal flash behind the update of the original bootloader with our Scope.upp: it erases the app area up to the status page."""
    at, end = ORIGINAL_APP_BASE - FLASH_BASE, STATUS_PAGE - FLASH_BASE
    return dump[:at] + loader_start.app_section(image).ljust(end - at, b"\xFF") + dump[end:]


def judge_cuts(bed, first, dump, app):
    """The starts of the flash behind the bootloader alone and of the flash cut at three places of its write (`app`: the name of
    what must start there); gives the flashes of the cuts."""
    log, ops = bed.log, first.r.ops
    # the COMMIT of the bootloader writes its sign at 0x0800C000 first, so the bootloader is whole behind the last write below the app
    app_begins = 1 + max(i for i, op in enumerate(ops) if op[1] < APP_BASE)
    M.start_bootloader(log, "start after the bootloader alone: rescue", bytes(B.apply_ops(dump, ops, app_begins)), first.start_nors[0], False)
    cuts = M.cut_points(ops)
    for k in cuts:
        name = "cut after flash operation %d of %d: %s" % (k, app_begins, app)
        M.start_original(log, name, bytes(B.apply_ops(dump, ops, k)), dump)
    return [bytes(B.apply_ops(dump, ops, k)) for k in cuts]


def after_cut(bed, flash, dump):
    """A new start of the loader on the cut flash finishes the install; the drive and the FPGA flash are those of the first start."""
    again = ToolBench(bed, flash, [bed.backup("cut"), bed.install("cut")], "after the cut: ")
    again.expect_fpga(bed.installed_fpga(again.start_nors[1]))
    again.run()
    if again.finished:
        judge_installed(bed, again, dump)


def loader_from_cut(bed, flash):
    """A power-on of the cut flash over the start code: the loader answers `status` as before the install."""
    ToolBench(bed, flash, [bed.status()], "power-on after the cut: ", start=M.Start.RESET).run()


def first_install(bed, dump, fault, made_backup, start):
    """`status`, `backup` (unless `made_backup`) and `install` on the dump; the bench, or None when the run ends here."""
    log, commands = bed.log, [bed.status()] + [bed.backup("original")] * (not made_backup) + [bed.install("original")]
    planted = ("install", bad_cell(bed.boot)) if fault == "bad-cell" else None
    first = ToolBench(bed, dump, commands, bad_cell=planted, start=start)
    if made_backup:
        bed.made_backup("original", first)
    if not planted:                                  # the bootloader goes first: the fault leaves slot A as it is
        first.expect_fpga(bed.installed_fpga(first.start_nors[1]))
    first.run()
    if planted:
        M.start_original(log, "start after the fault: the original app", first.r.flash, dump)
        return None
    if first.finished:
        bed.judge_ids("original")
        judge_installed(bed, first, dump)
    return None if log.failed() else first


def update_app(bed, first, app, made_backup):
    """On the installed flash: `backup` (unless `made_backup`) and `install` of a release file with another app and all else as in the flash."""
    bed, flash = bed.with_app(app), bytes(first.r.flash)
    commands = [bed.backup("ours")] * (not made_backup) + [bed.install("ours", RESET)]
    update = ToolBench(bed, flash, commands, "app update: ", first.nors())
    if made_backup:
        bed.made_backup("ours", update)
    update.run()
    if update.finished:
        written = (("bootloader", [op for op in update.r.ops if op[1] < APP_BASE]), ("drive", update.m.drive.writes), ("FPGA flash", update.m.fpga.writes))
        bed.log.tell("app update: no write but the app", ["the %s: %d erases and programs" % (what, len(ops)) for what, ops in written if ops], 0.0)
        judge_installed(bed, update, flash)


def way_back(bed, first, dump, fault):
    """On the installed flash: `backup`, `restore` and the judgment of the result; then `backup` and `install` on it again."""
    log, (drive, fpga) = bed.log, first.start_nors
    planted = ("way back: restore", bad_cell(dump)) if fault == "restore-bad-cell" else None
    back = ToolBench(bed, first.r.flash, [bed.backup("installed"), bed.restore("original", "installed")], "way back: ", first.nors(), planted)
    slot_a = bed.slot_a_bytes("original")
    kept = fpga[:slot_a] + first.nors()[1][slot_a:]              # the way back writes slot A only: slot B stays as the install wrote it
    back.expect_fpga(kept)
    back.run()
    if log.failed():
        return
    flash = bytes(back.r.flash)
    judge_restored(log, "way back: every memory against the start", (flash, *back.nors()), (dump, drive, kept), slot_a)
    if log.failed():
        return
    again = ToolBench(bed, flash, [bed.backup("restored"), bed.install("restored")], "again: ", back.nors())
    again.expect_fpga(bed.installed_fpga(fpga))
    again.run()
    if again.finished:
        judge_installed(bed, again, dump)


def app_bytes(path):
    """The app out of `path`: the update file of a release or the image itself."""
    with open(path, "rb") as f:
        blob = f.read()
    fmt = reowon_rig.update_file
    return fmt.parse(blob).app if blob.startswith(fmt.MAGIC) else blob


def main():
    p = argparse.ArgumentParser(description="reowon.mjs against the RAM loader image on chip models (see the head of this file).", allow_abbrev=False)
    for name in ("elf", "dump", "bootloader", "app"):
        p.add_argument(name)
    p.add_argument("--from-update-file", action="store_true")
    p.add_argument("--after-cut", action="store_true")
    p.add_argument("--update-app", metavar="APP2")
    way = p.add_mutually_exclusive_group()
    way.add_argument("--round-trip", action="store_true")
    way.add_argument("--made-backup", action="store_true")
    p.add_argument("--fault", choices=sorted(FAULTS))
    a = p.parse_args()
    heavy_guard("ramloader_e2e_tool.py",
                "run -i IN -- python3 installer/cli/ramloader_e2e_tool.py ELF DUMP BOOTLOADER APP")
    for path in (a.elf, a.dump, a.bootloader, a.app, *[a.update_app] * bool(a.update_app)):
        if not os.path.isfile(path):
            p.error("no such file: %s" % path)
    if a.fault and (a.after_cut or a.update_app):
        p.error("a run with a fault has no --after-cut and no --update-app")
    if a.fault and FAULTS[a.fault][2] != a.round_trip:
        p.error("the fault %s belongs to the run %s --round-trip" % (a.fault, "with" if FAULTS[a.fault][2] else "without"))
    if a.from_update_file and a.round_trip:
        p.error("--from-update-file has no --round-trip")
    if NODE is None:
        p.error("node is not installed")
    with open(a.dump, "rb") as f:
        dump = f.read()
    if len(dump) != M.FLASH_SIZE:
        p.error("%s has %d bytes, not %d" % (a.dump, len(dump), M.FLASH_SIZE))
    with open(a.bootloader, "rb") as f:
        boot = f.read()
    app, app2 = app_bytes(a.app), app_bytes(a.update_app) if a.update_app else None
    if app2 == app:
        p.error("APP2 is the same app as APP")
    begin = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="ramloader_e2e_tool.") as work:
        bed = Bed.of_elf(a.elf, boot, app, work, TOOL_CHANGES.get(a.fault))
        if a.from_update_file:
            dump = updated_flash(dump, bed.loader[0])
        first = first_install(bed, dump, a.fault, a.made_backup, M.Start.UPDATE_FILE if a.from_update_file else M.Start.IN_RAM)
        cuts = judge_cuts(bed, first, dump, "the start code" if a.from_update_file else "the original app") if first and not a.fault else None
        if cuts and a.from_update_file and not bed.log.failed():
            loader_from_cut(bed, cuts[0])
        if cuts and a.after_cut and not bed.log.failed():
            after_cut(bed, cuts[1], dump)
        if first and app2 and not bed.log.failed():
            update_app(bed, first, app2, a.made_backup)
        if first and a.round_trip:
            way_back(bed, first, dump, a.fault)
    failed = bed.log.failed()
    if a.fault:
        print("fault %s: %s; steps that failed: %s" % (a.fault, FAULTS[a.fault][0], ", ".join(failed) or "none"))
    good = failed == ([FAULTS[a.fault][1]] if a.fault else [])
    print("VERDICT ramloader_e2e_tool %s (%.0f s)" % ("PASS" if good else "FAIL", time.monotonic() - begin))
    return 0 if good else 1


if __name__ == "__main__":
    sys.exit(main())
