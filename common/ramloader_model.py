#!/usr/bin/env python3
"""A model of the RAM loader for tests: memories, the sequence rules, the commands and the refusals of
ramloader/README.md, and a serial port (EmuPort) with a virtual clock and injectable faults. Host only; no port, no scope.
Every behaviour cites its place in the README ("Sequence numbers", "Commands", "Write engine", "Error reply") or in
ramloader/src/protocol/link.rs (Session::answer). What the README leaves open is marked ASSUMPTION.
Reads: nothing. Writes: nothing. A library; run directly it is refused."""
import os
import random
import struct
import sys
import zlib
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
import flashmap  # noqa: E402
import ramloader_pin as P  # noqa: E402
import ramloader_wire as W  # noqa: E402
from loader_on_pty import forged_crc_tail  # noqa: E402
from ramloader_wire import AREAS, KINDS  # noqa: E402

REASON = {name: code for code, name in W.REASONS.items()}
NO_DETAIL = 0
FLOOR_MV = 3500              # ramloader/src/battery.rs FLASH_MIN_READING_MV
SCAN_BYTES_PER_S = 2_000_000
INTERNAL_BYTES = 0x80000
OPT_ADDRESS, OPT_BYTES = 0x1FFFF7E0, 48  # ramloader/src/layout.rs OPT: flash size, unique id, option bytes
BOOT_WRITE_S = 4.0           # the write of the bootloader after COMMIT (a stand-in: not measured)
MODEL_IMAGE = W.LoaderImage(22504, 0x5A17C3E8, 22400, 0x90D2461B)     # what the model names in its IMAGE reply (made-up CRCs)
MODEL_PIN = P.pin_text("5e" * 32, MODEL_IMAGE)
ORIGINAL_CODE_BYTES, ORIGINAL_CODE_CRCS = flashmap.ORIGINAL_CODE_BYTES, flashmap.ORIGINAL_CODE_CRCS
MARKER_AT, MARKER = 0x40, b"REOWBOOT"                           # ramloader/src/formats.rs BOOT_MARKER_AT (from the flash base), BOOT_MARKER
RECORD_AT, RECORD_MAGIC = 0x7CFF0, b"ReOW"                      # layout.rs RECORD (from the flash base), formats.rs APP_MAGIC
APP_AT, BOOT_BYTES, PAGE = 0x6000, 0x6000, 2048                 # layout.rs APP_BASE (from the flash base), the BOOT area, PAGE
APP_MAX = RECORD_AT - APP_AT                                    # layout.rs APP_MAX: an app ends below its record
RECORD_PAGE = APP_MAX // PAGE * PAGE                            # layout.rs RECORD_PAGE, as an offset in the app area
ORIGINAL_APP_AT = flashmap.ORIGINAL_APP_BASE - flashmap.FLASH_BASE
ORIGINAL_BOOTLOADER_END = 0x08008800                            # layout.rs
RAM_START, RAM_END = 0x20000000, 0x20010000                     # layout.rs
FPGA_BLOCK = 65536                                              # ramloader/src/fpga_image.rs BLOCK
HELD_AT, HELD_LEN = 0x180, 0x80                                 # fpga_image.rs: the bytes of a slot that a WRITE programs last
FPGA_SLOTS = ("fpga_a", "fpga_b")
JUMP_RECORD = bytes.fromhex("ffffffffffffffffcc55aa33c9000006031000002ecd")            # fpga_image.rs JUMP_RECORD
SPI1_SIZE = 0x200000                                            # fpga_image.rs SPI1_SIZE, the bytes of the configuration flash
DRIVE_IDS = 0xC22017, 0xC84017                                  # spi_flash.rs DRIVE_IDS
DRIVE_BYTES = 0x800000                                          # layout.rs DRIVE_BYTES
JUMP_RECORD_AT = 0x0D0000                                       # fpga_image.rs JUMP_RECORD_AT, in the configuration flash
WINDOW = 4096                # ramloader/src/engine WINDOW: the engine checks, erases and programs window by window


def app_record(length, crc):
    """formats.rs valid_app reads it: magic, length and CRC-32 of the app."""
    return struct.pack("<4sII", RECORD_MAGIC, length, crc)


def vectors_ok(stack, reset, length):
    """formats.rs vectors_ok: a stack pointer in the RAM and a Thumb reset vector inside `length` bytes from our app base."""
    base = flashmap.APP_BASE
    return RAM_START < stack <= RAM_END and stack % 4 == 0 and reset & 1 == 1 and base + 8 <= reset < base + length


def own_app(image):
    """stream.rs form_check of an app."""
    return vectors_ok(*struct.unpack_from("<II", image), len(image))


def own_fpga_image(image):
    """fpga_image.rs is_own_image: the preamble and the multiboot trigger."""
    return image[0x20:0x24] == b"\xCC\x55\xAA\x33" and image[0x38:0x3C] == b"\xC3\x00\x00\x06" and image[0x3F] & 1 == 1


def own_bootloader(image):
    """commit.rs is_our_bootloader."""
    stack, reset = struct.unpack_from("<II", image.ljust(8, b"\xFF"))
    return (RAM_START < stack <= RAM_END and stack % 4 == 0 and reset & 1 == 1 and 0 <= reset - flashmap.FLASH_BASE < len(image)
            and image[MARKER_AT:MARKER_AT + len(MARKER)] == MARKER)


def blob(n, seed=5):
    """Made-up content for --emu runs and tests: the same bytes for the same seed."""
    return random.Random(seed).randbytes(n)


def app_blob(n, seed=5):
    """A made-up app of the form the loader asks for (own_app)."""
    return struct.pack("<II", RAM_END, flashmap.APP_BASE + 0x101) + blob(n, seed)[8:]


def fpga_blob(n, seed=5):
    """A made-up FPGA image of the form the loader asks for (own_fpga_image)."""
    data = bytearray(blob(n, seed))
    data[0x20:0x24], data[0x38:0x40] = b"\xCC\x55\xAA\x33", b"\xC3\x00\x00\x06\x00\x00\x00\x01"
    return bytes(data)


def boot_blob(n, seed=5):
    """A made-up bootloader of the form the loader asks for (own_bootloader)."""
    data = bytearray(blob(n, seed))
    struct.pack_into("<II", data, 0, RAM_END, flashmap.FLASH_BASE + 0x145)
    data[MARKER_AT:MARKER_AT + len(MARKER)] = MARKER
    return bytes(data)


def names_room_for(jedec, size):
    """spi_flash.rs names_room_for: the third byte of the ID is the size of the chip as a power of two."""
    return jedec[2] < 32 and 1 << jedec[2] >= size


class Unit:
    """The memories of the unit and its area table. Areas are views into three memories: the internal flash, the drive and the
    configuration flash (SPI1)."""

    def __init__(self, drive_bytes, spi1_slots, seed=1, layout="ours", record_in_gap=0):
        rng = random.Random(seed)
        a, gap, b = spi1_slots
        self.memory = {"internal": bytearray(rng.randbytes(INTERNAL_BYTES)), "opt": bytearray(rng.randbytes(OPT_BYTES)),
                       "drive": bytearray(rng.randbytes(drive_bytes)), "spi1": bytearray(rng.randbytes(a + gap + b))}
        self.set_flash_kb(INTERNAL_BYTES >> 10)
        # area: (memory, base in it, access, start in the loader's address space, length, unit bytes)
        self.areas = {
            "internal": ("internal", 0, W.ACCESS_READ_ONLY, 0x08000000, INTERNAL_BYTES, 4),
            "boot": ("internal", 0, W.ACCESS_WHOLE, 0x08000000, BOOT_BYTES, PAGE),
            "app": ("internal", APP_AT, W.ACCESS_WHOLE, 0x08006000, 0x77000, PAGE),
            "status": ("internal", 0x7D000, W.ACCESS_READ_ONLY, 0x0807D000, 0x800, PAGE),
            "cal": ("internal", 0x7D800, W.ACCESS_READ_ONLY, 0x0807D800, 0x2800, PAGE),
            "opt": ("opt", 0, W.ACCESS_READ_ONLY, OPT_ADDRESS, OPT_BYTES, 4),
            "drive": ("drive", 0, W.ACCESS_UNITS, 0, drive_bytes, 4096),
            "fpga_a": ("spi1", 0, W.ACCESS_UNITS, 0, a, 65536),
            "gap": ("spi1", a, W.ACCESS_READ_ONLY, a, gap, 65536),
            "fpga_b": ("spi1", a + gap, W.ACCESS_UNITS_FLAG, a + gap, b, 65536),
        }
        self.record_in_gap = record_in_gap                                  # erased, as on a scope that never had the record
        self.put("gap", record_in_gap, b"\xFF" * len(JUMP_RECORD))
        self.battery_mv = 4000
        self.chip_id = 0x0F300E04
        self.spi1_quiet = True           # device.rs spi1_quiet: no other master drives the bus of the FPGA flash
        self.jedec_drive, self.jedec_fpga = bytes([0xC8, 0x40, 0x17]), bytes([0xC8, 0x40, 0x15])
        flash = self.memory["internal"]
        flash[MARKER_AT:MARKER_AT + len(MARKER)] = bytes(len(MARKER))       # random bytes are never a sign of ours
        flash[RECORD_AT:RECORD_AT + len(RECORD_MAGIC)] = bytes(len(RECORD_MAGIC))
        if layout != "unknown":                                             # a reset starts a bootloader
            struct.pack_into("<II", flash, 0, RAM_END, flashmap.FLASH_BASE + 0x145)
        if layout == "ours":                                                # our bootloader and a valid app: COMMIT asks for both
            flash[MARKER_AT:MARKER_AT + len(MARKER)] = MARKER
            struct.pack_into("<II", flash, APP_AT, RAM_END, flashmap.APP_BASE + 0x101)
            self.memory["spi1"][0x20:0x24], self.memory["spi1"][0x38:0x40] = b"\xCC\x55\xAA\x33", b"\xC3\x00\x00\x06\x00\x00\x00\x01"   # an image of ours in slot A
            flash[RECORD_AT:RECORD_AT + 12] = app_record(4 * PAGE, zlib.crc32(flash[APP_AT:APP_AT + 4 * PAGE]))
        elif layout == "original":
            flash[ORIGINAL_CODE_BYTES - 4:ORIGINAL_CODE_BYTES] = forged_crc_tail(bytes(flash[:ORIGINAL_CODE_BYTES - 4]), ORIGINAL_CODE_CRCS[0])
            struct.pack_into("<II", flash, ORIGINAL_APP_AT, RAM_END, flashmap.ORIGINAL_APP_BASE + 0x101)
        else:
            assert layout == "unknown", layout

    def set_flash_kb(self, kb):
        """The size of its flash that the processor tells in the first half word of OPT."""
        struct.pack_into("<H", self.memory["opt"], 0, kb)

    def layout(self):
        """Decided by the flash alone (formats.rs is_ours, is_original): "ours" = the marker of our
        bootloader or the magic of the app record; "original" = not ours and the CRC-32 of the first
        0x8004 bytes is that of the original bootloader; else "unknown"."""
        flash = self.memory["internal"]
        if flash[MARKER_AT:MARKER_AT + len(MARKER)] == MARKER or flash[RECORD_AT:RECORD_AT + len(RECORD_MAGIC)] == RECORD_MAGIC:
            return "ours"
        return "original" if flashmap.is_original_bootloader(flash) else "unknown"

    def starts_alone(self, layout):
        """commit.rs may_replace: page 0 starts the app while the bootloader is written, so on our layout the app must be valid by its
        record (formats.rs valid_app), on the original one its vectors must be those of an app (app_start.rs page_0)."""
        flash = self.memory["internal"]
        if layout == "original":
            stack, reset = struct.unpack_from("<II", flash, ORIGINAL_APP_AT)
            return reset >= flashmap.ORIGINAL_APP_BASE + 8 and vectors_ok(stack, reset, APP_MAX)
        magic, length, crc = struct.unpack_from("<4sII", flash, RECORD_AT)
        return (layout == "ours" and magic == RECORD_MAGIC and 8 <= length <= APP_MAX
                and vectors_ok(*struct.unpack_from("<II", flash, APP_AT), length) and zlib.crc32(flash[APP_AT:APP_AT + length]) == crc)

    def bootloader_starts(self):
        """commit.rs bootloader_starts: page 0 leads into a bootloader and does not hold the vectors of the app."""
        flash = self.memory["internal"]
        return (flashmap.FLASH_BASE <= struct.unpack_from("<I", flash, 4)[0] < ORIGINAL_BOOTLOADER_END
                and flash[:8] != flash[APP_AT:APP_AT + 8])

    @classmethod
    def real(cls, layout="ours"):
        """The sizes of the unit: 8 MB drive, 2 MB configuration flash with slot A below 0xC0000 and slot B from 0x100000."""
        return cls(8 << 20, (0xC0000, 0x40000, 0x100000), layout=layout, record_in_gap=JUMP_RECORD_AT - 0xC0000)

    @classmethod
    def small(cls, layout="ours"):
        """Same layout, small memories, for tests."""
        return cls(0x10000, (0x30000, 0x10000, 0x20000), layout=layout)

    def bytes_of(self, area, offset, length):
        memory, base = self.areas[area][:2]
        return bytes(self.memory[memory][base + offset:base + offset + length])

    def reads_chip(self, memory):
        """spi_flash.rs chip_reads and FpgaFlash::clear_to_use: a drive is read by its size, the FPGA flash on a quiet bus when it answers."""
        if memory == "drive":
            return names_room_for(self.jedec_drive, DRIVE_BYTES)
        return memory != "spi1" or (self.spi1_quiet and self.jedec_fpga not in (b"\x00" * 3, b"\xFF" * 3))

    def put(self, area, offset, data):
        memory, base = self.areas[area][:2]
        self.memory[memory][base + offset:base + offset + len(data)] = data


class Refusal(Exception):
    def __init__(self, name, detail=NO_DETAIL):
        super().__init__(name)
        self.reason, self.detail = REASON[name], detail


class Stream:
    def __init__(self, command, key, flags):
        self.command, self.key, self.flags, self.data = command, key, flags, bytearray()
        self.confirmed = 0               # WRITE: bytes in windows that were compared with the CHECK pass
        self.units_done = 0              # APP and drive: finished units
        self.consumed = 0                # FPGA: bytes in finished windows
        self.block_erased = False        # FPGA: the block of the open window was erased, so its windows are programmed
        self.erase_taken = False         # `first_erase_s` was spent


class LoaderModel:
    """The loader's answers to the bytes of a host. `feed` returns the reply frames, each with the seconds the command took."""

    def __init__(self, unit):
        self.unit = unit
        self.reader = W.FrameReader()
        self.next_seq = None
        self.last_reply = None
        self.unfinished = set()          # README "Write engine": an area with an erased unit and no validity mark
        self.layout_kept = None          # RAM: layout read from the flash at the first need of a start of the loader
        self.jump_record = 0             # reply.rs JumpRecord: 0 none, 1 written, 2 present, 3 foreign
        self.committed = None            # the image of an accepted COMMIT, until run_commit writes it
        self.session_clear()
        self.executed = Counter()        # commands executed, not repeated from the cache
        # (area, offset of the unit) in the order done; an FPGA block 0 is done when its held bytes
        # are written, after all others
        self.erased, self.programmed = [], []
        self.gone = False                # RESET and OFF end the link for good (a unit that is silent from now on)
        self.busy_after = 0.0            # seconds the loader works with no host after the reply it just gave (COMMIT's write)
        self.commit_fault = False        # the write of COMMIT leaves the bootloader half written and BOOT unfinished (a flash fault)
        self.hang_after_commit = False   # the loader never answers again after its COMMIT reply
        self.restart_in_commit = False   # the loader restarts during the write of COMMIT: half written BOOT, `unfinished` back to 0
                                         # (it is RAM: README "Write engine"), no session after the COMMIT reply
        self.image = MODEL_IMAGE
        self.image_changed = False       # the code in RAM differs from the one at the start (README "IMAGE"): COMMIT is refused
        self.no_image_kind = False       # a loader image that is older than the IMAGE request
        self.first_erase_s = 0.0         # seconds of the piece of a WRITE that carries its first erase (stream.rs process_unit)
        self.read_glitch = {}            # (area, offset) -> byte mask, applied once to a READ reply: a transfer fault
        self.stream_glitch = {}          # (command, offset) -> byte mask, applied once to a received piece: a RAM fault
        self.slow = {}                   # command name -> seconds, to model a long command
        self.on_piece = None             # callable(command, offset) before a piece is handled

    def session_clear(self):
        self.proven, self.checked, self.stream, self.boot_ready = False, None, None, None      # an accepted COMMIT outlives a HELLO
        self.image_is_there = False      # the passed CHECK found this very app and its record, or this FPGA image, in the flash
        self.checked_data = b""          # what the passed CHECK received: a WRITE must bring the same
        self.dirty_blocks = set()        # FPGA: the blocks of the image in which the passed CHECK found a differing window

    def layout(self):
        """engine/mod.rs ours(): the flash is read once per start of the loader and the answer kept, so a half written page 0 does
        not change it inside a start; a finished BOOT sets it to ours. Only a restart of the loader forgets it."""
        if self.layout_kept is None:
            self.layout_kept = self.unit.layout()
        return self.layout_kept

    def access_of(self, name):
        """The access of a row now: ours = the table; original = only BOOT whole; unknown = every
        row read only (areas.rs)."""
        layout, access = self.layout(), self.unit.areas[name][2]
        return access if layout == "ours" else W.ACCESS_WHOLE if layout == "original" and name == "boot" else W.ACCESS_READ_ONLY

    # README "Sequence numbers"; link.rs Session::answer
    def feed(self, data):
        out = []
        for kind, seq, payload in self.reader.feed(data):
            reply = self.answer(kind, seq, payload)
            if reply is not None:
                out.append(reply)
        self.run_commit()
        return out

    def idle(self):
        out = [r for r in (self.answer(*f) for f in self.reader.idle()) if r is not None]
        self.run_commit()
        return out

    def answer(self, kind, seq, payload):
        if self.gone:
            return None
        if kind != KINDS["HELLO"] and self.next_seq != seq:
            if self.next_seq is not None and self.last_reply is not None and seq == (self.next_seq - 1) & 0xFFFF:
                return self.last_reply[0], 0.0     # repeated byte for byte, not executed again
            name, detail = ("BadSequence", self.next_seq) if self.next_seq is not None else ("NeedHello", 0)
            return W.encode(W.ERROR_KIND, seq, struct.pack("<BBI", REASON[name], kind, detail)), 0.0
        self.next_seq = (seq + 1) & 0xFFFF
        try:
            reply_kind, body, cost = self.execute(kind, payload)
            frame = W.encode(reply_kind | W.REPLY_FLAG, seq, body)
        except Refusal as err:
            frame, cost = W.encode(W.ERROR_KIND, seq, struct.pack("<BBI", err.reason, kind, err.detail)), 0.0
        self.last_reply = (frame, cost)
        return frame, cost

    def execute(self, kind, payload):
        name = W.KIND_NAMES.get(kind)
        if name is None or (name == "IMAGE" and self.no_image_kind):
            raise Refusal("UnknownKind")
        self.executed[name] += 1
        body, cost = getattr(self, "do_" + name.lower())(payload), self.slow.get(name, 0.0)
        if isinstance(body, tuple):
            body, cost = body[0], cost + body[1]
        return kind, body, cost

    # README "Commands". The payload is read in the order of request.rs decode: its area, the values of a range, then what is left over
    def do_hello(self, payload):
        if len(payload) != 1:            # engine/mod.rs hello: every version is answered, the host judges the one in the reply
            raise Refusal("BadPayload")
        self.session_clear()
        unit = self.unit
        rows = b"".join(struct.pack("<BBIII", AREAS[n], self.access_of(n), start, length, ub) for n, (_, _, _, start, length, ub) in unit.areas.items())
        mask = sum(1 << AREAS[n] for n in self.unfinished)
        unreadable = sum(1 << AREAS[n] for n, row in unit.areas.items() if not unit.reads_chip(row[0]))
        jedec_fpga = unit.jedec_fpga if unit.spi1_quiet else b"\xFF" * 3          # nobody asks the chip on a busy bus
        return struct.pack("<BHHI3s3sHB", W.PROTOCOL, 7, unit.battery_mv, unit.chip_id, unit.jedec_drive, jedec_fpga, mask,
                           len(unit.areas)) + rows + struct.pack("<HB", unreadable, unit.spi1_quiet)

    @staticmethod
    def area_named(payload):
        """request.rs area: the first byte, judged before the length of the payload."""
        if not payload:
            raise Refusal("BadPayload")
        if payload[0] not in W.AREA_NAMES:
            raise Refusal("NoSuchArea")
        return W.AREA_NAMES[payload[0]]

    def area_range(self, payload):
        """request.rs range."""
        name = self.area_named(payload)
        if len(payload) != struct.calcsize("<BII"):
            raise Refusal("BadPayload")
        _, offset, length = struct.unpack("<BII", payload)
        if length == 0 or offset + length >= 1 << 32:
            raise Refusal("BadPayload")
        return name, offset, length

    def may_read(self, name, offset, length):
        """layout.rs read_ok, engine/mod.rs read_reason: a length above the area is malformed; the internal flash is read in words."""
        memory, _, _, _, size, _ = self.unit.areas[name]
        if length > size:
            raise Refusal("BadPayload")
        if offset + length > size or (memory in ("internal", "opt") and (offset % 4 or length % 4)):
            raise Refusal("OutOfRange")
        self.chip_reads(name, offset)

    def chip_reads(self, name, offset, names_drive=True):
        """engine/mod.rs read_refusal: a drive the loader does not read is named by its ID, any other fault by its address. The compare of a
        CHECK names the address alone. Not modelled: a read of the FPGA flash looks at the bus once per READ_CLEARED_BYTES only."""
        unit = self.unit
        memory, start = unit.areas[name][0], unit.areas[name][3]
        if not unit.reads_chip(memory):
            raise Refusal("FlashFault", self.chip_detail("spi0") if memory == "drive" and names_drive else start + offset)

    def chip_detail(self, space):
        """engine/mod.rs chip_refusal: the mark of the chip and its ID."""
        mark, jedec = (0xF0, self.unit.jedec_fpga) if space == "spi1" else (0xD0, self.unit.jedec_drive)
        return int.from_bytes(bytes([mark]) + jedec, "big")

    def flash_stream_open(self):
        """An open CHECK or WRITE owns the one CRC unit of the loader; a BOOT stream does not."""
        return self.stream is not None and self.stream.command != "BOOT"

    def do_crc(self, payload):
        name, offset, length = self.area_range(payload)
        if self.flash_stream_open():
            raise Refusal("WrongPhase")
        self.may_read(name, offset, length)
        return struct.pack("<I", zlib.crc32(self.unit.bytes_of(name, offset, length))), length / SCAN_BYTES_PER_S

    def do_read(self, payload):
        name, offset, length = self.area_range(payload)
        if length > W.MAX_PAYLOAD:
            raise Refusal("BadPayload")
        self.may_read(name, offset, length)
        data = bytearray(self.unit.bytes_of(name, offset, length))
        for (g_area, g_offset), mask in list(self.read_glitch.items()):
            if g_area == name and offset <= g_offset < offset + length:
                data[g_offset - offset] ^= mask
                del self.read_glitch[(g_area, g_offset)]
        return bytes(data)

    def do_proof(self, payload):
        if len(payload) != 4:
            raise Refusal("BadPayload")
        if self.flash_stream_open() or self.committed:      # engine/mod.rs proof: a passed CHECK does not matter
            raise Refusal("WrongPhase")
        mine = zlib.crc32(self.unit.bytes_of("internal", 0, INTERNAL_BYTES))
        if struct.unpack("<I", payload)[0] != mine:
            raise Refusal("CrcMismatch", mine)
        self.proven = True
        return b"", INTERNAL_BYTES / SCAN_BYTES_PER_S

    def do_image(self, payload):
        if payload:
            raise Refusal("BadPayload")
        if self.flash_stream_open():
            raise Refusal("WrongPhase")
        return W.LoaderImage.LAYOUT.pack(*self.image)

    def do_status(self, payload):
        if payload:
            raise Refusal("BadPayload")
        stream = self.stream
        phase = 4 if self.boot_ready or self.committed else 3 if stream and stream.command == "WRITE" else 1 if stream else 2 if self.checked else 0
        area = stream.key[0] if stream else 0
        return struct.pack("<BBIHHB", phase, area, len(stream.data) if stream else 0, self.unit.battery_mv,
                           sum(1 << AREAS[n] for n in self.unfinished), self.jump_record)

    def put_jump_record(self):
        """engine/jump_record.rs: only where a program, which clears bits, still leads to the record, behind a whole slot B."""
        found = self.unit.bytes_of("gap", self.unit.record_in_gap, len(JUMP_RECORD))
        allows = all(have & want == want for have, want in zip(found, JUMP_RECORD))
        self.jump_record = 2 if found == JUMP_RECORD else 1 if allows else 3
        if self.jump_record == 1:
            self.unit.put("gap", self.unit.record_in_gap, JUMP_RECORD)

    def do_reset(self, payload):
        if payload:
            raise Refusal("BadPayload")
        self.gone = True
        return b""

    do_off = do_reset

    def do_commit(self, payload):
        if len(payload) != 8:
            raise Refusal("BadPayload")
        length, crc = struct.unpack("<II", payload)
        if not self.boot_ready or self.committed or self.flash_stream_open():
            raise Refusal("WrongPhase")
        if (length, crc) != self.boot_ready[:2]:
            raise Refusal("CrcMismatch", self.boot_ready[1])
        # ASSUMPTION: README Error reply says NotReady for "an area unfinished"; an unfinished BOOT itself must not block its own retry
        if not self.proven or self.unfinished - {"boot"} or not self.unit.starts_alone(self.layout()):
            raise Refusal("NotReady")
        self.battery_ok()
        self.chips_ok("spi1", "spi0")
        if self.image_changed:
            raise Refusal("ImageChanged", self.image.read_only_crc ^ 1)
        self.checked = None                      # engine/mod.rs forget_check: a WRITE behind this needs its CHECK again
        self.committed = self.boot_ready
        return b""

    def battery_ok(self):
        """engine/mod.rs battery_ok: the detail is the reading."""
        if self.unit.battery_mv < FLOOR_MV:
            raise Refusal("BatteryLow", self.unit.battery_mv)

    def chips_ok(self, *spaces):
        """engine/mod.rs chips_ok, spi_flash.rs chip_fits: a WRITE asks the chip of its area, COMMIT both; the detail is the mark of the chip and
        its id."""
        unit = self.unit
        if unit.chip_id == 0:
            raise Refusal("FlashFault")
        if not unit.spi1_quiet:
            raise Refusal("BusBusy")
        drive_fits = int.from_bytes(unit.jedec_drive, "big") in DRIVE_IDS
        for space, fits in (("spi1", names_room_for(unit.jedec_fpga, SPI1_SIZE)), ("spi0", drive_fits)):
            if space in spaces and not fits:
                raise Refusal("FlashFault", self.chip_detail(space))

    def run_commit(self):
        """commit.rs run_commit: the main loop calls it when every request it holds is answered."""
        if self.committed is None:
            return
        accepted, self.committed = self.committed, None
        image = accepted[2]
        # README "Data piece": the COMMIT reply is sent, then the loader writes. README Commands/STATUS: it is alive afterwards and
        # answers STATUS and CRC (answer a of main, 12-26); a fault is shown by `unfinished`; it does not restart by itself.
        # commit.rs run_commit: every page of the area is written, the rest behind the image erased; after a fault the image stays in
        # RAM, so the same COMMIT can be sent again
        if self.restart_in_commit:
            self.half_write(image)
            self.next_seq, self.last_reply, self.unfinished, self.layout_kept = None, None, set(), None
            self.session_clear()
        elif self.commit_fault:
            self.half_write(image)
            self.unfinished.add("boot")
            self.boot_ready = accepted
        else:
            self.unit.put("boot", 0, image.ljust(BOOT_BYTES, b"\xFF"))
            self.unfinished.discard("boot")
            self.boot_ready = None
            self.layout_kept = "ours"         # loader: `ours` is set after a finished BOOT, the same session goes on with the rules of ours
        self.busy_after = BOOT_WRITE_S
        self.gone = self.hang_after_commit

    def half_write(self, image):
        """swap.rs: page 0 is written last; until then it holds the vectors of the app."""
        app = ORIGINAL_APP_AT if self.layout() == "original" else APP_AT
        self.unit.put("boot", 0, self.unit.bytes_of("internal", app, 8).ljust(PAGE, b"\xFF") + image[PAGE:max(PAGE, len(image) // 2)])

    def do_check(self, payload):
        return self.piece("CHECK", payload)

    def do_write(self, payload):
        return self.piece("WRITE", payload)

    def do_boot(self, payload):
        return self.piece("BOOT", payload)

    # README "Data piece": every piece repeats the stream; "Write engine": the rules of CHECK and WRITE
    def piece(self, command, payload):
        """Every piece passes request.rs chunk first, so one with more bytes than its stream has left is BadPayload whatever is open, and at
        offset 0 it opens nothing."""
        head, name = struct.Struct("<BBIIII"), self.area_named(payload)
        if len(payload) <= head.size or len(payload) - head.size > W.MAX_PAYLOAD - W.CHUNK_HEADER:
            raise Refusal("BadPayload")
        code, flags, start, offset, total, crc = head.unpack_from(payload)
        data = bytearray(payload[head.size:])
        if flags & ~W.UNFREEZE or offset + len(data) > total or start + total >= 1 << 32 or (command == "BOOT" and name != "boot"):
            raise Refusal("BadPayload")
        key = (code, start, total, crc)
        if self.committed:
            raise Refusal("WrongPhase")
        if offset == 0:
            self.may_open(command, name, start, total, key, flags)
        elif self.stream is None or self.stream.command != command:
            raise Refusal("WrongPhase")
        elif (self.stream.key, len(self.stream.data)) != (key, offset):
            raise Refusal("BadOffset", len(self.stream.data))
        stream = self.stream
        if self.on_piece:
            self.on_piece(command, offset)
        mask = self.stream_glitch.pop((command, offset), 0)
        if mask:
            data[0] ^= mask
        if offset == 0:
            stream = self.stream = Stream(command, key, flags)
            if command == "BOOT":
                self.boot_ready = None
            else:
                self.checked = None      # stream.rs open: a WRITE uses up its CHECK, and a new CHECK forgets the one before
        stream.data += data
        extra = 0.0
        unit_bytes = self.unit.areas[name][5]
        if command == "CHECK" and len(stream.data) >= min(unit_bytes, WINDOW, total):       # stream.rs unit_equals_flash
            try:
                self.chip_reads(name, start, names_drive=False)
            except Refusal:
                self.stream = None
                raise
        if command == "WRITE":
            self.confirm_window(stream, min(unit_bytes, WINDOW))
        if command == "WRITE" and not self.image_is_there:
            erased = len(self.erased)
            if name in FPGA_SLOTS:
                self.program_fpga_windows(name, stream)
            else:
                self.program_ready_units(name, stream, start, unit_bytes)
            if len(self.erased) > erased and not stream.erase_taken:
                stream.erase_taken, extra = True, self.first_erase_s
        if len(stream.data) < total:
            body = struct.pack("<IB", len(stream.data), 0)
        else:
            body = self.finish(command, name, stream, start, crc)
        if not extra:
            return body
        body, cost = body if isinstance(body, tuple) else (body, 0.0)
        return body, cost + extra

    def may_open(self, command, name, start, total, key, flags):
        """stream.rs open, bounds and write_gate, commit.rs open_boot: what the loader asks at the start of a stream, in its order. A CHECK
        writes nothing, so the layout of the flash and the flag of slot B count for a WRITE only."""
        size, unit_bytes, rule = self.unit.areas[name][4], self.unit.areas[name][5], self.unit.areas[name][2]
        if command == "BOOT":
            if self.layout() != "ours" and self.flash_stream_open():
                self.stream = None       # to look at a layout that is not ours takes the CRC unit of the open stream
            if self.access_of(name) == W.ACCESS_READ_ONLY:
                raise Refusal("ReadOnly")
            if start or total > flashmap.BOOTLOADER_MAX:
                raise Refusal("OutOfRange")
            return
        if name == "boot":
            raise Refusal("NotReady")
        if rule == W.ACCESS_READ_ONLY:
            raise Refusal("ReadOnly")
        least, room = (8, APP_MAX) if name == "app" else (HELD_AT + HELD_LEN if name in FPGA_SLOTS else 1, size)
        if start + total > room or total < least or start % unit_bytes or (start and name != "drive"):
            raise Refusal("OutOfRange")
        if command == "CHECK":
            return
        if self.checked != key:
            raise Refusal("NotChecked")
        self.battery_ok()
        if not self.proven or (name == "app" and not self.unit.bootloader_starts() and self.unit.starts_alone("ours")):
            raise Refusal("NotReady")
        self.chips_ok("spi1" if name in FPGA_SLOTS else "spi0" if name == "drive" else "internal")
        if self.layout() != "ours" or (rule == W.ACCESS_UNITS_FLAG and not flags & W.UNFREEZE):
            raise Refusal("ReadOnly")

    def confirm_window(self, stream, step):
        """stream.rs process_unit: a window that differs from the CHECK pass ends the stream before its erase. A piece is shorter than a
        window, so it completes at most one."""
        total, have = stream.key[2], len(stream.data)
        end = total if have == total else have // step * step
        if stream.data[stream.confirmed:end] != self.checked_data[stream.confirmed:end]:
            self.stream = None
            raise Refusal("CrcMismatch", stream.confirmed)
        stream.confirmed = end

    def program_fpga_windows(self, name, stream):
        """stream.rs pre_erase_mark, write_fpga_window: block 0 is erased first, also when it is equal; a later block is erased at its first
        window when CHECK found it dirty, an equal one is left alone; every window of an erased block is programmed, but not the held bytes."""
        total = stream.key[2]
        while stream.consumed < total and len(stream.data) >= min(stream.consumed + WINDOW, total):
            at = stream.consumed
            block, end = at - at % FPGA_BLOCK, min(at + WINDOW, total)
            if at == block:
                stream.block_erased = block == 0 or block in self.dirty_blocks
                if stream.block_erased:
                    self.unfinished.add(name)
                    self.erased.append((name, block))
                    self.unit.put(name, block, b"\xFF" * FPGA_BLOCK)
            if stream.block_erased:
                for first, last in ((at, end),) if block or at else ((0, HELD_AT), (HELD_AT + HELD_LEN, end)):
                    self.unit.put(name, first, bytes(stream.data[first:last]))
                if block and (end % FPGA_BLOCK == 0 or end == total):
                    self.programmed.append((name, block))
            stream.consumed = end

    def fpga_dirty_blocks(self, name, image):
        """stream.rs unit_equals_flash, block_dirty: compared by windows, 0xFF behind the image up to the end of its last window only."""
        windows = range(0, len(image), WINDOW)
        return {at - at % FPGA_BLOCK for at in windows if self.unit.bytes_of(name, at, WINDOW) != image[at:at + WINDOW].ljust(WINDOW, b"\xFF")}

    def program_ready_units(self, name, stream, start, unit_bytes):
        """Units whose bytes are all in: erase and program the ones that differ from the flash (equal ones are skipped). Of an app the
        record page is erased first of all (stream.rs pre_erase_mark)."""
        total = stream.key[2]
        if name == "app" and not stream.units_done and len(stream.data) >= min(PAGE, total):
            self.unfinished.add(name)
            self.erased.append((name, RECORD_PAGE))
            self.unit.put(name, RECORD_PAGE, b"\xFF" * PAGE)
        while True:
            first = (start // unit_bytes + stream.units_done) * unit_bytes          # area offset of the unit
            lo, hi = max(first, start), min(first + unit_bytes, start + total)
            if lo >= hi or start + len(stream.data) < hi:
                break
            new = bytes(stream.data[lo - start:hi - start])
            if name != "drive":
                # README "Write engine": the last page of an app is erased whole and reads 0xFF behind it; a drive sector keeps its bytes
                # behind the stream
                end = min(first + unit_bytes, self.unit.areas[name][4])
                new, hi = new + b"\xFF" * (end - hi), end
            if self.unit.bytes_of(name, lo, hi - lo) != new:
                self.unfinished.add(name)
                if (name, first) != ("app", RECORD_PAGE):       # that page was erased with the old record
                    self.erased.append((name, first))
                self.programmed.append((name, first))
                self.unit.put(name, lo, new)
            stream.units_done += 1

    def holds_app(self, app, crc):
        """stream.rs unit_equals_flash and equal_image: every page of the app with its erased rest, up to the record, and the record itself."""
        pages = app.ljust(-(-len(app) // PAGE) * PAGE, b"\xFF")[:APP_MAX]
        return self.unit.bytes_of("app", 0, len(pages)) == pages and self.unit.bytes_of("app", APP_MAX, 12) == app_record(len(app), crc)

    def finish(self, command, name, stream, start, crc):
        mine = zlib.crc32(bytes(stream.data))
        self.stream = None
        if mine != crc:
            raise Refusal("CrcMismatch", mine)
        total = len(stream.data)
        cost = 0.0
        if command == "CHECK":
            image = bytes(stream.data)
            if (name == "app" and not own_app(image)) or (name in FPGA_SLOTS and not own_fpga_image(image)):
                raise Refusal("NotReady")
            self.checked, self.checked_data = stream.key, image
            self.dirty_blocks = self.fpga_dirty_blocks(name, image) if name in FPGA_SLOTS else set()
            self.image_is_there = self.holds_app(image, crc) if name == "app" else name in FPGA_SLOTS and not self.dirty_blocks
        elif command == "WRITE" and self.image_is_there:                    # stream.rs finalize: nothing was written, nothing is read back
            self.unfinished.discard(name)
        elif command == "WRITE":
            held = slice(HELD_AT, HELD_AT + HELD_LEN if name in FPGA_SLOTS else HELD_AT)
            there = bytearray(self.unit.bytes_of(name, start, total))
            # stream.rs readback_crc: the held bytes are not in the flash yet
            there[held] = stream.data[held]
            back = zlib.crc32(there)
            if back != crc:
                raise Refusal("CrcMismatch", back)
            if name != "drive":         # stream.rs write_mark: the record or the held bytes come last
                mark_at, mark = (HELD_AT, bytes(stream.data[held])) if name in FPGA_SLOTS else (APP_MAX, app_record(total, crc))
                self.unit.put(name, mark_at, mark)
                self.programmed.append((name, 0 if name in FPGA_SLOTS else RECORD_PAGE))
            self.unfinished.discard(name)
            cost = total / SCAN_BYTES_PER_S
        else:
            if not own_bootloader(bytes(stream.data)):
                raise Refusal("NotReady")
            self.boot_ready = (total, crc, bytes(stream.data))
        if command == "WRITE" and name == "fpga_b":
            self.put_jump_record()
        return struct.pack("<IB", total, 1), cost


class Faults:
    """What the link does to frames: `request(i, frame)` and `reply(i, frame)` return the frame to deliver, changed, or None to lose it
    (i counts frames of this port from 0). `cut_at`: from this request on, nothing passes until the port is opened again."""

    def __init__(self):
        self.request = lambda i, frame: frame
        self.reply = lambda i, frame: frame
        self.cut_at = None
        self.reopen_fails = False


def flip_bit(frame, byte=-1):
    damaged = bytearray(frame)
    damaged[byte] ^= 0x01
    return bytes(damaged)


class EmuPort:
    """A Link port on a model: virtual clock, replies ready `cost` seconds after the loader gets to the request. It reaches no unit, so
    its pin is that of the model's image and not ramloader.pin."""

    def __init__(self, unit, faults=None):
        self.model, self.faults = LoaderModel(unit), faults or Faults()
        self.t, self.busy_until, self.last_rx = 0.0, 0.0, 0.0
        self.queue = []                 # (ready time, frame)
        self.down = False
        self.pin_text = MODEL_PIN
        self.sent = self.replies = self.reopened = 0

    def now(self):
        return self.t

    def loader_pin(self):
        return P.parse(self.pin_text)

    def sleep(self, seconds):
        self.receive(seconds)

    def send(self, data):
        index, self.sent = self.sent, self.sent + 1
        if self.faults.cut_at is not None and index >= self.faults.cut_at:
            self.down = True
        data = None if self.down else self.faults.request(index, data)
        if data is None:
            return
        if self.model.reader.buf and self.t - self.last_rx >= W.IDLE_S:
            self.take(self.model.idle())
        self.last_rx = self.t
        self.take(self.model.feed(data))

    def take(self, replies):
        for frame, cost in replies:
            index, self.replies = self.replies, self.replies + 1
            frame = self.faults.reply(index, frame)
            self.busy_until = max(self.t, self.busy_until) + cost
            if frame is not None and not self.down:
                self.queue.append((self.busy_until, frame))
            self.busy_until += self.model.busy_after
            self.model.busy_after = 0.0

    def receive(self, wait_s):
        until = self.t + wait_s
        ready = [item for item in self.queue if item[0] <= until]
        if ready:
            first = min(ready, key=lambda item: item[0])
            self.queue.remove(first)
            self.t = max(self.t, first[0])
            return first[1]
        self.t = until
        if self.model.reader.buf and self.t - self.last_rx >= W.IDLE_S:
            self.take(self.model.idle())
        return b""

    def reopen(self):
        if self.faults.reopen_fails:
            raise OSError("the port is not there")
        self.down, self.queue, self.faults.cut_at = False, [], None
        self.model.reader = W.FrameReader()
        self.reopened += 1


if __name__ == "__main__":
    sys.exit("ramloader_model.py is a library: ramloader_model_test.py runs it")
