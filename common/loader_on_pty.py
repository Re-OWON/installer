"""A loader behind a pseudo terminal, for the tests that run the command line tool (reowon.mjs) as a user does. The loader is the program
`ramloader-host` (ramloader/host/README.md): the protocol and the write engine of the loader image over chip files.
Reads: rl_wire.js through node (the numbers of the protocol), the sources in ramloader/ (cargo builds the program).
Writes: one temporary directory per unit and per terminal. A library; opens no port of a scope."""
import collections
import functools
import json
import os
import pty
import random
import select
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import traceback
import tty
import types
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
import flashmap  # noqa: E402

NODE = shutil.which("node")
RAMLOADER = os.path.join(HERE, "..", "ramloader")
TARGET = "x86_64-unknown-linux-gnu"
# the program answers in milliseconds, so only a program that hangs reaches it
ANSWER_SECONDS = 20

RAM_END = 0x20010000
# ramloader/src/formats.rs BOOT_MARKER_AT (from the flash base), BOOT_MARKER, APP_MAGIC
MARKER_AT, MARKER, RECORD_MAGIC = 0x40, b"REOWBOOT", b"ReOW"
RECORD_AT = flashmap.APP_BASE + flashmap.APP_MAX - flashmap.FLASH_BASE
APP_AT, ORIGINAL_APP_AT = flashmap.APP_BASE - flashmap.FLASH_BASE, flashmap.ORIGINAL_APP_BASE - flashmap.FLASH_BASE
# the page a first install puts its sign into, from the flash base:
# ramloader/src/engine/sign.rs SIGN_PAGE
START_CODE_AT = ORIGINAL_APP_AT - flashmap.PAGE_BYTES
CHIP_BYTES = {"internal.bin": flashmap.FLASH_END - flashmap.FLASH_BASE, "option.bin": 48, "drive.bin": 8 << 20, "fpga.bin": 2 << 20}
# area: its chip file and where it begins in it (ramloader/src/layout.rs spec)
AREA_AT = {
    "internal": ("internal.bin", 0), "boot": ("internal.bin", 0), "app": ("internal.bin", APP_AT),
    "status": ("internal.bin", flashmap.STATUS_PAGE - flashmap.FLASH_BASE), "cal": ("internal.bin", flashmap.CALIBRATION - flashmap.FLASH_BASE),
    "opt": ("option.bin", 0), "drive": ("drive.bin", 0), "fpga_a": ("fpga.bin", 0), "gap": ("fpga.bin", 0xC0000), "fpga_b": ("fpga.bin", 0x100000)}
# What HELLO names instead of the real lengths, so that a backup is 1.7 MB instead of 10.5 MB. Only
# the last area of a chip can be shorter: the tool wants the areas of one file without a hole.
SHORT_AREAS = {"drive": 0x10000, "fpga_b": 0x20000}
# rl_session.js DISPLAY_AT: a 1 in the first byte is a display of type 1, else in the second one of type 2; from the start of `cal`
DISPLAY_TYPE_AT, TYPE_1, TYPE_2 = 0x7C, b"\1\0", b"\0\1"
# The model tag and the version text in the area `cal` (rl_session.js TAG_AT, VERSION_AT, 20 bytes each) and those of an HDS307S, a scope of
# the board `parallel`.
TAG_AT, TAG_BYTES, TAG_OURS = 0x3C, 20, b"HDS272SE_1"
VERSION_AT, VERSION_OURS = 0x14, b"V8.8.2"
# ramloader/README.md "Commands", the reply of HELLO; the last field counts the rows
HELLO_HEAD = struct.Struct("<BHHI3s3sHB")
HELLO_ROW = struct.Struct("<BBIII")                      # area, access, start, length, unit bytes


# ---------------------------------------------------------------- the program and the protocol
@functools.cache
def build_program():
    """The path of ramloader-host, built from the sources of this checkout."""
    cargo = os.path.expanduser("~/.cargo/bin/cargo")
    subprocess.run([cargo, "build", "--release", "--quiet", "-p", "ramloader-host", "--target", TARGET], cwd=RAMLOADER, check=True)
    return os.path.abspath(os.path.join(RAMLOADER, "target", TARGET, "release", "ramloader-host"))


def loader_pin(program):
    """The pin of the image the program names, by its own --info."""
    return json.loads(subprocess.run([program, "--info"], stdout=subprocess.PIPE, check=True).stdout)["pin"]


RunningImage = collections.namedtuple("RunningImage", "image_length header_crc read_only_length read_only_crc")


@functools.cache
def running_image():
    """The four numbers the program answers to IMAGE, in the form ramloader_pin.py writes into a pin."""
    pin = loader_pin(build_program())
    return RunningImage(pin["image_length"], int(pin["header_crc"], 16), pin["read_only_length"], int(pin["read_only_crc"], 16))


@functools.cache
def wire():
    """The numbers of rl_wire.js: its tables by their names there, and the names of the kinds and areas by code."""
    script = "const w = require(process.argv[1]); " \
        "console.log(JSON.stringify([w.WIRE, w.KINDS, w.WRITE_KINDS, w.AREAS, w.REASONS, w.DEADLINE, Array.from(w.SYNC)]))"
    told = subprocess.run([NODE, "-e", script, os.path.join(HERE, "rl_wire.js")], stdout=subprocess.PIPE, check=True).stdout
    numbers, kinds, write_kinds, areas, reasons, deadline, sync = json.loads(told)
    return types.SimpleNamespace(**numbers, KINDS=kinds, WRITE_KINDS=write_kinds, AREAS=areas, DEADLINE=deadline, SYNC=bytes(sync),
                                 REASONS={int(code): name for code, name in reasons.items()},
                                 KIND_NAMES={code: name for name, code in kinds.items()}, AREA_NAMES={code: name for name, code in areas.items()})


class FrameSplitter:
    """Cuts a stream of whole, good frames (what the tool and the program send) into frames; `buf` is the start of the next one."""

    def __init__(self):
        self.buf = b""

    def feed(self, data):
        self.buf += data
        frames, head = [], wire().HEADER_LEN
        while len(self.buf) >= head:
            end = head + int.from_bytes(self.buf[head - 2:head], "little") + wire().CRC_LEN
            if len(self.buf) < end:
                break
            frame, self.buf = self.buf[:end], self.buf[end:]
            assert frame.startswith(wire().SYNC) and with_payload(frame, payload_of(frame)) == frame, "not a frame: %s" % frame[:32].hex()
            frames.append(frame)
        return frames


def kind_code(frame):
    return frame[len(wire().SYNC)]


def payload_of(frame):
    return frame[wire().HEADER_LEN:-wire().CRC_LEN]


def sequence_of(frame):
    return int.from_bytes(frame[len(wire().SYNC) + 1:wire().HEADER_LEN - 2], "little")


def request(kind_name, sequence, payload=b""):
    """The frame of a request, as rl_wire.js encode makes it."""
    return with_payload(wire().SYNC + struct.pack("<BHH", wire().KINDS[kind_name], sequence, 0) + bytes(wire().CRC_LEN), payload)


def with_payload(frame, payload):
    """The frame with another payload, its length and CRC-32 right."""
    changed = frame[:wire().HEADER_LEN - 2] + struct.pack("<H", len(payload)) + payload
    return changed + struct.pack("<I", zlib.crc32(changed))


# ---------------------------------------------------------------- made-up contents of the chips
def made_up_app(n, seed):
    """An app: its vectors are the end of the RAM and an address in the app."""
    return struct.pack("<II", RAM_END, flashmap.APP_BASE + 0x101) + random.Random(seed).randbytes(n - 8)


def made_up_fpga(n, seed):
    """An FPGA image: the preamble and the words before the first frame."""
    data = bytearray(random.Random(seed).randbytes(n))
    data[0x20:0x24], data[0x38:0x40] = b"\xCC\x55\xAA\x33", b"\xC3\x00\x00\x06\x00\x00\x00\x01"
    return bytes(data)


def made_up_bootloader(n, seed):
    """A bootloader: its vectors are the end of the RAM and an address in it, and it has the marker of ours."""
    data = bytearray(random.Random(seed).randbytes(n))
    struct.pack_into("<II", data, 0, RAM_END, flashmap.FLASH_BASE + 0x145)
    data[MARKER_AT:MARKER_AT + len(MARKER)] = MARKER
    return bytes(data)


def forged_crc_tail(prefix, target, suffix=b""):
    """The 4 bytes that, between `prefix` and `suffix`, give the whole the CRC-32 `target`. CRC-32 is affine over GF(2) in those bytes: the
    32 unit vectors make 32 columns, an XOR basis over them solves the 32 equations. A unit of the original layout needs flash whose
    first 0x8004 bytes have the CRC-32 of the original bootloader, and that bootloader's bytes are not in the repository."""
    base = zlib.crc32(prefix + bytes(4) + suffix)
    # (reduced column, the set of tail bits whose columns made it); insertion order
    basis = []
    for bit in range(32):
        column, made = zlib.crc32(prefix + (1 << bit).to_bytes(4, "little") + suffix) ^ base, 1 << bit
        for pivot, how in basis:
            if column ^ pivot < column:
                column, made = column ^ pivot, made ^ how
        assert column, "the CRC-32 map of the tail is not invertible"
        basis.append((column, made))
    want, tail = base ^ target, 0
    for pivot, how in basis:
        if want ^ pivot < want:
            want, tail = want ^ pivot, tail ^ how
    assert want == 0
    return tail.to_bytes(4, "little")


def internal_flash(layout):
    """512 KB with a bootloader and an app that start: "ours", or "original" (its first 0x8004 bytes have the known CRC-32)."""
    flash = bytearray(random.Random(1).randbytes(CHIP_BYTES["internal.bin"]))
    # random bytes are never a sign of ours
    flash[MARKER_AT:MARKER_AT + len(MARKER)] = bytes(len(MARKER))
    flash[RECORD_AT:RECORD_AT + len(RECORD_MAGIC)] = bytes(len(RECORD_MAGIC))
    struct.pack_into("<II", flash, 0, RAM_END, flashmap.FLASH_BASE + 0x145)
    at = AREA_AT["cal"][1] + DISPLAY_TYPE_AT
    flash[at:at + len(TYPE_1)] = TYPE_1
    for field, text in (TAG_AT, TAG_OURS), (VERSION_AT, VERSION_OURS):
        at = AREA_AT["cal"][1] + field
        flash[at:at + TAG_BYTES] = text.ljust(TAG_BYTES, b"\0")
    if layout == "ours":
        flash[MARKER_AT:MARKER_AT + len(MARKER)] = MARKER
        app = made_up_app(4 * flashmap.PAGE_BYTES, 2)
        flash[APP_AT:APP_AT + len(app)] = app
        struct.pack_into("<4sII", flash, RECORD_AT, RECORD_MAGIC, len(app), zlib.crc32(app))
    else:
        assert layout == "original", layout
        end = flashmap.ORIGINAL_CODE_BYTES
        flash[end - 4:end] = forged_crc_tail(bytes(flash[:end - 4]), flashmap.ORIGINAL_CODE_CRCS[0])
        flash[START_CODE_AT:ORIGINAL_APP_AT] = b"\xFF" * flashmap.PAGE_BYTES
        struct.pack_into("<II", flash, ORIGINAL_APP_AT, RAM_END, flashmap.ORIGINAL_APP_BASE + 0x101)
    return flash


# rl_report.js FPGA_IMAGE_BYTES, and the original image of the board `parallel` in ORIGINAL_IMAGES of rl_session.js
ORIGINAL_IMAGE_BYTES, ORIGINAL_IMAGE_CRC = 742437, 0x62732C27


@functools.cache
def fpga_flash(layout, original_crc=ORIGINAL_IMAGE_CRC):
    """The used start of the FPGA flash, slot A: an image of ours, or made-up bytes with the CRC-32 `original_crc` over the length of an
    original image. Erased behind the start: the program loads those bytes at once."""
    if layout == "ours":
        return made_up_fpga(0x30000, CHIP_BYTES["fpga.bin"])
    data = random.Random(CHIP_BYTES["fpga.bin"]).randbytes(0x30000 - 4)
    return data + forged_crc_tail(data, original_crc, b"\xFF" * (ORIGINAL_IMAGE_BYTES - 0x30000))


# the size of the flash in KB, as an HDS307S tells it, then made-up bytes
OPTION_BYTES = struct.pack("<H", CHIP_BYTES["internal.bin"] >> 10) + random.Random(3).randbytes(CHIP_BYTES["option.bin"] - 2)


# ---------------------------------------------------------------- the unit
class EngineUnit:
    """The chips of a unit in files, and the loader that runs on them: it starts with the first bytes it gets and is gone after `end`
    ("reset", "off", "power cut") until `restart`. `changes`: (erase or program, chip, address, length) of all that it did to the
    flash. `unfinished`: the names of the areas it calls so."""

    def __init__(self, layout="ours"):
        self.battery_mv, self.chip_id = 4000, 0x0F300E04
        self.directory = tempfile.TemporaryDirectory(prefix="owon_unit.")
        self.process, self.end, self.changes, self.unfinished = None, None, [], set()
        contents = {"internal.bin": internal_flash(layout), "option.bin": OPTION_BYTES, "fpga.bin": fpga_flash(layout)}
        for name, size in CHIP_BYTES.items():
            # erased behind the start: the program loads those bytes at once
            data = contents.get(name) or random.Random(size).randbytes(0x30000)
            with open(self.path(name), "wb") as f:
                f.write(data + b"\xFF" * (size - len(data)))
        self.put("fpga_b", 0, random.Random(4).randbytes(SHORT_AREAS["fpga_b"]))
        with open(self.path("settings.txt"), "w", encoding="utf-8") as f:
            f.write("battery_mv = %d\nchip_id = 0x%08X\n" % (self.battery_mv, self.chip_id))

    def path(self, name):
        return os.path.join(self.directory.name, name)

    def bytes_of(self, area, offset, length):
        name, base = AREA_AT[area]
        with open(self.path(name), "rb") as f:
            f.seek(base + offset)
            return f.read(length)

    def put(self, area, offset, data):
        """Changes a chip. The program reads the files at its start only, so a loader that runs is started again."""
        self.stop()
        name, base = AREA_AT[area]
        with open(self.path(name), "r+b") as f:
            f.seek(base + offset)
            f.write(data)

    def set(self, **settings):
        """Changes lines of settings.txt (ramloader/host/README.md); the loader takes them with the next bytes it gets."""
        with open(self.path("settings.txt"), encoding="utf-8") as f:
            lines = dict(line.rstrip("\n").split(" = ") for line in f)
        with open(self.path("settings.txt"), "w", encoding="utf-8") as f:
            f.writelines("%s = %s\n" % line for line in (lines | settings).items())

    def layout(self):
        """What the flash alone says (ramloader/src/formats.rs is_ours, is_original)."""
        flash = self.bytes_of("internal", 0, CHIP_BYTES["internal.bin"])
        if flash[MARKER_AT:MARKER_AT + len(MARKER)] == MARKER or flash[RECORD_AT:RECORD_AT + len(RECORD_MAGIC)] == RECORD_MAGIC:
            return "ours"
        return "original" if flashmap.is_original_bootloader(flash) else "unknown"

    def start(self):
        self.process = subprocess.Popen([build_program(), self.directory.name], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        # bytes: given to the program, got from it, and both as its last `served` line counts them
        self.sent, self.got, self.served, self.replied = 0, 0, -1, -1
        self.lines, self.end = b"", None
        self.until_idle()

    def stop(self):
        """Closes the port of the program, which ends it."""
        if self.process is not None:
            self.process.stdin.close()
            self.process.wait(ANSWER_SECONDS)
            self.process.stdout.close()
            self.process.stderr.close()
        self.process = self.end = None

    def restart(self):
        """The unit is switched on again and its loader started: the chips as they are, the RAM of the loader new."""
        self.stop()
        self.start()

    def deliver(self, data):
        """All the loader answers to these bytes. A unit that is gone takes nothing."""
        if self.end is not None:
            return b""
        if self.process is None:
            self.start()
        self.process.stdin.write(data)
        self.process.stdin.flush()
        self.sent += len(data)
        return self.until_idle()

    def until_idle(self):
        """The replies until the program has served all it got, or has ended: for the request it ends with it tells no `served`."""
        replies, out, err = b"", self.process.stdout, self.process.stderr
        open_pipes = [out, err]
        while open_pipes and (self.end is not None or (self.served, self.replied) != (self.sent, self.got)):
            ready = select.select(open_pipes, [], [], ANSWER_SECONDS)[0]
            assert ready, "ramloader-host: no end and no answer (served %d of %d bytes)" % (self.served, self.sent)
            for pipe in ready:
                data = os.read(pipe.fileno(), 65536)
                if not data:
                    open_pipes.remove(pipe)
                elif pipe is out:
                    replies += data
                    self.got += len(data)
                else:
                    *lines, self.lines = (self.lines + data).split(b"\n")
                    for line in lines:
                        self.told(line.decode())
        assert open_pipes or self.end in ("reset", "off", "power cut"), "ramloader-host: %s" % (self.end or "ended without a word")
        return replies

    def told(self, line):
        words = line.split(" ")
        if words[0] == "served":
            self.served, self.replied = int(words[1]), int(words[3])
            self.unfinished = set() if words[5] == "-" else {wire().AREA_NAMES[int(code)] for code in words[5].split(",")}
        elif words[0] in ("erase", "program"):
            self.changes.append((words[0], words[1], int(words[2], 0), int(words[3], 0)))
        else:
            self.end = line.removeprefix("end: ") if self.end is None else self.end + "\n" + line

    def close(self):
        self.stop()
        self.directory.cleanup()


# ---------------------------------------------------------------- the terminal
def name_port(slave):
    """A path of its own for the pseudo terminal `slave`. Not its /dev/pts name: that number is free again at the close, and a test
    that runs beside this one may get it, so a tool that opens the port of an unplugged scope again would talk to another scope."""
    path = os.path.join(tempfile.mkdtemp(prefix="owon_port."), "port")
    os.symlink(os.ttyname(slave), path)
    return path


def unname_port(path):
    """Before the close of the terminal; a second call does nothing."""
    shutil.rmtree(os.path.dirname(path), ignore_errors=True)


class PtyPort:
    """A pseudo terminal with a loader behind it; `path` is the port a tool opens. A subclass has `answer(data)` for the bytes of the
    tool, appends the name of each request to `kinds` (repeats included) and hands each reply to `reply`. `on_reply(kind name, frame,
    how many of this kind)` gives the frame to send, None for silence, or b"" to take the unit off the bus. `image`: the numbers of
    the loader image that runs. `requests.buf`: the bytes of a request that is not whole yet."""

    def __init__(self, image, requests, on_reply=None):
        self.image, self.requests, self.on_reply = image, requests, on_reply or (lambda kind, frame, count: frame)
        self.kinds = []
        self.master, self.slave = pty.openpty()
        tty.setraw(self.slave)
        self.path = name_port(self.slave)
        self.stop, self.error = threading.Event(), None
        self.thread = threading.Thread(target=self.serve, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.stop.set()
        self.thread.join(5)
        self.unplug()
        assert self.error is None, self.error

    def unplug(self):
        unname_port(self.path)
        for name in ("slave", "master"):
            fd = getattr(self, name)
            if fd is not None:
                setattr(self, name, None)
                os.close(fd)

    def serve(self):
        try:
            while not self.stop.is_set() and self.master is not None:
                if select.select([self.master], [], [], 0.05)[0]:
                    self.answer(os.read(self.master, 4096))
        except Exception:  # noqa: BLE001     told by __exit__ in the thread of the test
            self.error = traceback.format_exc()

    def reply(self, frame):
        """Sends the reply to the last request as `on_reply` wants it; False when the unit has left the bus."""
        name = self.kinds[-1]
        frame = self.on_reply(name, frame, self.kinds.count(name))
        if frame == b"":
            self.unplug()
            return False
        if frame is not None:
            os.write(self.master, frame)
        return True


class LoaderOnPty(PtyPort):
    """The loader of an EngineUnit. Two ports may have one unit, one after the other: the loader runs on. The end of a port closes the
    unit. `executed`: how many requests of each kind it took, no repeat and no refusal. `order`: (kind, area) of each BOOT and WRITE
    among them, one entry per run of pieces, and (kind, "") of each RESET and OFF. `areas`: name -> (access, start, length, unit
    bytes) and `hello`: its other fields, as its last HELLO reply told the tool."""

    def __init__(self, unit, on_reply=None):
        super().__init__(running_image(), FrameSplitter(), on_reply)
        self.unit, self.replies, self.previous = unit, FrameSplitter(), None
        self.executed, self.order, self.areas, self.hello = collections.Counter(), [], {}, {}

    def __exit__(self, *exc):
        try:
            super().__exit__(*exc)
        finally:
            self.unit.close()

    def answer(self, data):
        repeated = False
        for frame in self.requests.feed(data):
            self.kinds.append(wire().KIND_NAMES[kind_code(frame)])
            repeated, self.previous = frame == self.previous, frame
        for frame in self.replies.feed(self.unit.deliver(data)):
            if kind_code(frame) != wire().ERROR_KIND:
                if not repeated:
                    self.took(self.kinds[-1], payload_of(self.previous))
                if self.kinds[-1] == "HELLO":
                    frame = self.shorter_areas(frame)
            if not self.reply(frame):
                return

    def took(self, name, payload):
        self.executed[name] += 1
        if name in ("BOOT", "WRITE", "RESET", "OFF"):
            entry = (name, wire().AREA_NAMES[payload[0]] if payload else "")
            if not payload or self.order[-1:] != [entry]:
                self.order.append(entry)

    def shorter_areas(self, frame):
        """The HELLO reply with the lengths of SHORT_AREAS; the loader still serves the rest of those areas."""
        payload = bytearray(payload_of(frame))
        protocol, version, _battery, chip_id, jedec_drive, jedec_fpga, _unfinished, rows = HELLO_HEAD.unpack_from(payload)
        self.areas = {}
        self.hello = {"chip_id": "%08x" % chip_id, "jedec_drive": jedec_drive.hex(), "jedec_fpga": jedec_fpga.hex(), "loader_version": version,
                      "protocol": protocol}
        for at in range(HELLO_HEAD.size, HELLO_HEAD.size + rows * HELLO_ROW.size, HELLO_ROW.size):
            code, access, start, length, unit_bytes = HELLO_ROW.unpack_from(payload, at)
            name = wire().AREA_NAMES[code]
            assert SHORT_AREAS.get(name, 0) <= length, (name, length)
            row = access, start, SHORT_AREAS.get(name, length), unit_bytes
            HELLO_ROW.pack_into(payload, at, code, *row)
            self.areas[name] = row
        assert set(SHORT_AREAS) <= set(self.areas), self.areas
        return with_payload(frame, bytes(payload))
