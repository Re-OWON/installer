#!/usr/bin/env python3
"""ramloader_model.py equals the loader source (hds307s/ramloader/src): its constants and area table are those the source evaluates to, and
it keeps the write rules of src/engine, each with the error the loader names.
The deadlines of rl_wire.js are checked against that source too. Reads the loader source and, through node, rl_wire.js. Writes nothing, opens no port. rc 0 = PASS.
Run: python3 -I installer/common/ramloader_model_test.py (cwd hds307s/)."""
import json
import os
import re
import struct
import subprocess
import sys
import time
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
import flashmap  # noqa: E402
import ramloader_model as M  # noqa: E402
import ramloader_wire as W  # noqa: E402
from loader_on_pty import wire  # noqa: E402
from ramloader_model import app_blob, blob, boot_blob, fpga_blob  # noqa: E402

UNIT64K = 65536


def run_tests(namespace, name):
    """Run every test_* function of `namespace` (a module's globals()) in file order; the first failure ends the run with its traceback."""
    tests = [(test, fn) for test, fn in sorted(namespace.items()) if test.startswith("test_") and callable(fn)]
    tests.sort(key=lambda item: item[1].__code__.co_firstlineno)
    started = time.monotonic()
    for test, fn in tests:
        t0 = time.monotonic()
        try:
            fn()
        except BaseException:
            print("FAIL %s" % test)
            raise
        print("ok   %-52s %.2f s" % (test, time.monotonic() - t0))
    print("%s: %d tests passed in %.1f s" % (name, len(tests), time.monotonic() - started))


class Session:
    """The requests of a host over the link of ramloader_wire.py: HELLO, then the proof with the CRC-32 that the internal flash has now."""

    def __init__(self, port):
        self.port, self.link = port, W.Link(port)
        self.begin()

    def begin(self):
        self.ask("HELLO", bytes([W.PROTOCOL]))
        internal = self.port.model.unit.memory["internal"]
        self.ask("PROOF", struct.pack("<I", zlib.crc32(internal)), length=len(internal))

    def ask(self, kind, payload=b"", **size):
        return self.link.ask(kind, payload, W.reply_deadline_s(**size))

    def stream(self, command, area, flags, start, data):
        """CHECK, WRITE or BOOT of `data` from the byte `start` of the area on, piece by piece."""
        erase = self.port.model.unit.areas[area][5] if command == "WRITE" else 0
        for offset in range(0, len(data), W.PIECE_BYTES):
            piece = data[offset:offset + W.PIECE_BYTES]
            head = struct.pack("<BBIIII", W.AREAS[area], flags, start, offset, len(data), zlib.crc32(data))
            end = offset + len(piece)
            reply = self.ask(command, head + piece, length=len(data) if end == len(data) else 0, unit_bytes=erase)
            assert struct.unpack("<IB", reply) == (end, end == len(data)), (command, offset, reply)

    def write_area(self, area, data):
        flags = W.UNFREEZE if area == "fpga_b" else 0
        self.stream("CHECK", area, flags, 0, data)
        self.stream("WRITE", area, flags, 0, data)

    def boot_image(self, image):
        self.stream("BOOT", "boot", 0, 0, image)
        self.ask("COMMIT", struct.pack("<II", len(image), zlib.crc32(image)))

    def jump_record(self):
        return W.JUMP_RECORDS.get(self.ask("STATUS")[-1])


def proven_session(unit=None, faults=None):
    port = M.EmuPort(unit or M.Unit.small(), faults)
    return port, Session(port)


def half_cut(faults, port_getter, offset=70 * W.PIECE_BYTES):
    done = []

    def cut(command, at):
        if command == "WRITE" and at >= offset and not done:
            done.append(at)
            faults.cut_at = port_getter().sent
    return cut


class Source:
    """The constants of one file of the loader, evaluated from its text when they are asked for. `modules`: the names of its `use`s."""

    def __init__(self, path, **modules):
        with open(os.path.join(HERE, "..", "ramloader", "src", path)) as file:
            self.text = file.read()
        self.modules = modules

    def __getitem__(self, name):
        if name in self.modules:
            return self.modules[name]
        found = re.search(r"\bconst %s: [^=]+ = ([^;]+(?:; \d+\])?);" % name, self.text)
        if not found:
            raise KeyError(name)
        return self.value(found[1])

    __getattr__ = __getitem__

    def value(self, text):
        for old, new in ((r'u32::from_le_bytes\(\*(b"\w+")\)', r"int.from_bytes(\1, 'little')"), (r" as \w+", ""), (r"\bimage::", "image."),
                         (r"\.end\b", ".stop"), (r"^(\w+)\.\.(\w+)$", r"range(\1, \2)")):
            text = re.sub(old, new, text)
        return eval(text, {}, self)


def loader_areas(layout, areas):
    """The rows of layout.rs `spec` and the row of areas.rs `geometry` for the whole internal flash: (start, length, unit, rule)."""
    rows = {}
    for name, kind, args in re.findall(r"Area::(\w+) => (internal|spi1)\(([^)]+)\),", layout.text):
        start, end, *unit, rule = args.split(", ")
        unit = layout.value(unit[0]) if kind == "internal" else layout.image.BLOCK
        rows[name] = (layout.value(start), layout.value(end) - layout.value(start), unit, rule)
    for source, begin, name in ((layout, "Area::Drive => Spec {", "Drive"), (areas, "None => Geo {", "Internal")):
        fields = dict(re.findall(r"(\w+): ([^,]+),", source.text.split(begin)[1].split("}")[0]))
        rows[name] = (*(source.value(fields[key]) for key in ("start", "size", "unit")), fields["rule"])
    rules = {"Rule::ReadOnly": W.ACCESS_READ_ONLY, "Rule::Whole": W.ACCESS_WHOLE, "Rule::Range": W.ACCESS_UNITS,
             "Rule::RangeUnfrozen": W.ACCESS_UNITS_FLAG}
    return {re.sub(r"(?<!^)([A-Z])", r"_\1", name).lower(): (*row[:3], rules[row[3]]) for name, row in rows.items()}


def loader_values():
    image, boot = Source("fpga_image.rs"), Source("bootwrite.rs")
    layout = Source("layout.rs", image=image)
    areas = Source("areas.rs", CALIBRATION=layout.CALIBRATION, FLASH_BASE=layout.FLASH_BASE)
    formats, engine = Source("formats.rs", FLASH_BASE=layout.FLASH_BASE), Source("engine/mod.rs")
    base = layout.FLASH_BASE
    values = {
        "FLOOR_MV": Source("battery.rs").FLASH_MIN_READING_MV, "FLASH_BASE": base, "PAGE": layout.PAGE,
        "APP_AT": layout.APP_BASE - base, "APP_BASE": layout.APP_BASE, "BOOT_BYTES": layout.APP_BASE - base,
        "RECORD_AT": layout.RECORD - base, "APP_MAX": layout.APP_MAX, "RECORD_PAGE": layout.RECORD_PAGE - layout.APP_BASE,
        "RAM_START": layout.RAM_START, "RAM_END": layout.RAM_END, "ORIGINAL_BOOTLOADER_END": layout.ORIGINAL_BOOTLOADER_END,
        "INTERNAL_BYTES": layout.CALIBRATION.stop - base, "OPT_ADDRESS": layout.OPT.start, "OPT_BYTES": len(layout.OPT),
        "FPGA_BLOCK": image.BLOCK, "HELD_AT": image.HELD_AT, "HELD_LEN": image.HELD_LEN, "JUMP_RECORD": bytes(image.JUMP_RECORD),
        "JUMP_RECORD_AT": image.JUMP_RECORD_AT, "SPI1_SIZE": image.SPI1_SIZE, "DRIVE_BYTES": layout.DRIVE_BYTES, "WINDOW": engine.WINDOW,
        "BOOTLOADER_MAX": boot.BOOTLOADER_MAX, "RECORD_MAGIC": struct.pack("<I", formats.APP_MAGIC),
        "MARKER_AT": formats.BOOT_MARKER_AT - base, "MARKER": struct.pack("<2I", *formats.BOOT_MARKER),
        "ORIGINAL_CODE_BYTES": formats.ORIGINAL_CODE_BYTES, "ORIGINAL_CODE_CRCS": tuple(formats.ORIGINAL_CODE_CRCS),
        "ORIGINAL_APP_BASE": Source("app_start.rs").ORIGINAL_APP_BASE,
        "DRIVE_IDS": tuple(int.from_bytes(bytes(jedec), "big") for jedec in Source("spi_flash.rs").DRIVE_IDS),
    }
    return values | {"area " + name: row for name, row in loader_areas(layout, areas).items()}


def model_values():
    unit = M.Unit.real()
    owners = {"SPI1_SIZE": len(unit.memory["spi1"])}
    owners |= {name: getattr(flashmap, name) for name in ("FLASH_BASE", "APP_BASE", "BOOTLOADER_MAX", "ORIGINAL_APP_BASE")}
    owners |= {name: getattr(M, name) for name in loader_values() if hasattr(M, name)}
    return owners | {"area " + name: (*row[3:], row[2]) for name, row in unit.areas.items()}


def differing(mine, loader):
    return sorted(name for name in mine.keys() | loader.keys() if name not in mine or name not in loader or mine[name] != loader[name])


def planted(value):
    """A value of the same form, one step beside `value`."""
    if isinstance(value, tuple):
        return (*value[:-1], value[-1] + 1)
    return value[::-1] if isinstance(value, bytes) else value + 1


def test_constants_and_areas_are_those_of_the_loader_source():
    mine, loader = model_values(), loader_values()
    assert differing(mine, loader) == [], [(name, mine.get(name), loader.get(name)) for name in differing(mine, loader)]
    for name, value in mine.items():
        assert differing(mine | {name: planted(value)}, loader) == [name], name


def test_slot_b_of_the_loader_is_the_one_of_the_fpga():
    """The fault: a restore image written where the FPGA does not look for it, so a scope with a broken slot A stays dark."""
    sys.path.insert(0, os.path.join(HERE, "..", "firmware", "fpga"))
    from common.flash_map import RELOAD_SLOTS
    assert Source("fpga_image.rs").SLOT_B == RELOAD_SLOTS["B"][1] << 16


def refused(name, fn):
    """`fn` ends with the loader's refusal `name`."""
    try:
        fn()
    except W.Refused as err:
        assert W.REASONS[err.reason] == name, W.REASONS[err.reason]
        return
    raise AssertionError("not refused: %s" % name)


def test_the_deadline_of_commit_counts_what_the_loader_writes():
    """rl_wire.js commitDeadlineS against the sources of its numbers. The fault: the client gives a commit up that goes on, and says so."""
    deadline = wire().DEADLINE
    start, run = Source("app_start.rs").text, Source("run.rs").text
    words = int(re.search(r"const WORDS: usize = (\d+) \+ CODE.len\(\) \+ CONSTANTS.len\(\);", start)[1])
    words += sum(int(re.search(r"const %s: \[u32; (\d+)\]" % name, start)[1]) for name in ("CODE", "CONSTANTS"))
    busy_s = Source("fmc.rs").BUSY_TIMEOUT_MS / 1000
    assert Source("swap.rs").TRIES == Source("engine/mod.rs").TRIES == deadline["UNIT_TRIES"] and deadline["UNIT_TRY_S"] == 2 * busy_s
    assert deadline["SIGN_S"] == deadline["UNIT_TRIES"] * (words + 2) * busy_s
    send_s = int(re.search(r"const SEND_DEADLINE_CYCLES: u32 = (\d+) \* SYSCLK_HZ;", run)[1])
    linger_ms = int(re.search(r"const LINGER_CYCLES: u32 = (\d+) \* CYCLES_PER_MS;", run)[1])
    assert deadline["COMMIT_REPLY_S"] == 2 * send_s + linger_ms / 1000


def test_fpga_image_loses_block_0_first_and_gets_its_held_bytes_last():
    """stream.rs pre_erase_mark, write_mark: block 0 is equal, one byte of block 1 is not."""
    port, session = proven_session()
    unit, model, image = port.model.unit, port.model, bytearray(fpga_blob(70000, 71))
    session.write_area("fpga_a", bytes(image))
    image[-1] ^= 1
    model.erased, model.programmed, seen = [], [], []

    def look(command, offset):
        if command == "WRITE" and offset >= UNIT64K:
            seen.append(unit.bytes_of("fpga_a", 0, 4096))
    model.on_piece = look
    session.write_area("fpga_a", bytes(image))
    assert model.erased == [("fpga_a", 0), ("fpga_a", UNIT64K)], model.erased
    assert seen and set(seen) == {bytes(image[:0x180]) + b"\xFF" * 0x80 + bytes(image[0x200:4096])}
    assert unit.bytes_of("fpga_a", 0, len(image)) == image and not model.unfinished


def test_cut_fpga_write_loses_block_0_again_when_it_is_resumed():
    faults = M.Faults()
    port, session = proven_session(faults=faults)
    port.model.on_piece = half_cut(faults, lambda: port)
    image = fpga_blob(150000, 72)
    try:
        session.write_area("fpga_a", image)
    except W.LinkLost:
        port.reopen()
        session.link.reconnect()
        session.begin()
        session.write_area("fpga_a", image)
    assert port.reopened == 1 and port.model.erased.count(("fpga_a", 0)) == 2, port.model.erased
    assert port.model.unit.bytes_of("fpga_a", 0, len(image)) == image


def test_a_whole_slot_b_gets_the_jump_record_but_not_over_foreign_bytes():
    """The cases of engine/jump_record.rs: a scope without the record stays dark when slot A is broken."""
    foreign = M.JUMP_RECORD[:17] + b"\x0E" + M.JUMP_RECORD[18:]
    half = M.JUMP_RECORD[:12] + b"\xFB" + b"\xFF" * 9           # the power went while the record was programmed
    for found, says, left in ((b"\xFF" * 22, "record written", M.JUMP_RECORD), (half, "record written", M.JUMP_RECORD),
                              (M.JUMP_RECORD, "record present", M.JUMP_RECORD), (foreign, "record foreign", foreign)):
        port, session = proven_session()
        unit = port.model.unit
        unit.put("gap", unit.record_in_gap, found)
        assert session.jump_record() is None
        session.write_area("fpga_b", fpga_blob(5000, 74))
        assert session.jump_record() == says
        assert unit.bytes_of("gap", unit.record_in_gap, 22) == left, says


def test_equal_last_fpga_block_keeps_what_lies_behind_its_last_window():
    """stream.rs block_dirty: windows behind the end of the image are not compared, so such an image is equal and nothing is written."""
    port, session = proven_session()
    unit, model, image = port.model.unit, port.model, fpga_blob(70000, 73)
    session.write_area("fpga_a", image)
    unit.put("fpga_a", 2 * UNIT64K - 4, b"user")
    model.erased = []
    session.write_area("fpga_a", image)
    assert model.erased == [] and unit.bytes_of("fpga_a", 2 * UNIT64K - 4, 4) == b"user"


def test_write_uses_up_its_check():
    """stream.rs open: the second WRITE of the same stream needs a CHECK of its own; a CHECK that begins forgets the one before."""
    port, session = proven_session()
    data = blob(5000, 74)
    session.write_area("drive", data)
    refused("NotChecked", lambda: session.stream("WRITE", "drive", 0, 0, data))
    session.stream("CHECK", "drive", 0, 0, data)
    port.model.stream_glitch[("CHECK", 0)] = 1
    refused("CrcMismatch", lambda: session.stream("CHECK", "drive", 0, 0, data))
    refused("NotChecked", lambda: session.stream("WRITE", "drive", 0, 0, data))


def test_commit_needs_an_app_that_starts():
    """commit.rs may_replace: ours = an app that is valid by its record, original = the vectors of an app."""
    for layout, at in (("ours", M.APP_AT + 100), ("ours", M.RECORD_AT + 4), ("original", M.ORIGINAL_APP_AT + 3)):
        unit = M.Unit.small(layout)
        unit.memory["internal"][at] ^= 1
        port, session = proven_session(unit)
        before = bytes(unit.memory["internal"])
        refused("NotReady", lambda: session.boot_image(boot_blob(5000, 75)))
        assert bytes(unit.memory["internal"]) == before


def test_commit_on_a_scope_with_a_wrong_flash_chip_writes_nothing():
    """commit.rs commit, engine/mod.rs chips_ok: the original bootloader stays, and the refusal names the chip."""
    for name, jedec, chip in (("jedec_fpga", "c84014", "FPGA"), ("jedec_drive", "ef4017", "drive")):
        unit = M.Unit.small("original")
        setattr(unit, name, bytes.fromhex(jedec))
        port, session = proven_session(unit)
        before = bytes(unit.memory["internal"])
        try:
            session.boot_image(boot_blob(5000, 75))
            raise AssertionError("not refused: %s" % name)
        except W.Refused as err:
            told = str(err)
        assert bytes(unit.memory["internal"]) == before
        assert jedec in told and chip in told, told


def test_the_sentence_of_a_wrong_flash_chip_is_that_of_rl_wire():
    """rl_wire.js chipSentence owns the text. The fault: the tools tell a tester two things about one scope."""
    details = 0xF0C84014, 0xF0FFFFFF, 0xD0EF4017, 0xD0000000
    program = "console.log(JSON.stringify(%s.map((d) => require(process.argv[1]).refusalSentence(%d, %d, d))))" % (
        list(details), M.REASON["FlashFault"], W.KINDS["COMMIT"])
    told = subprocess.run(["node", "-e", program, os.path.join(HERE, "rl_wire.js")], check=True, timeout=60, capture_output=True, text=True).stdout
    assert json.loads(told) == [W.refusal_sentence(M.REASON["FlashFault"], W.KINDS["COMMIT"], detail) for detail in details]


def test_bootloader_ends_below_its_area():
    """bootwrite.rs BOOTLOADER_MAX."""
    port, session = proven_session()
    refused("OutOfRange", lambda: session.stream("BOOT", "boot", 0, 0, boot_blob(flashmap.BOOTLOADER_MAX + 1, 76)))
    assert port.model.executed["COMMIT"] == 0
    longest = boot_blob(flashmap.BOOTLOADER_MAX, 77)
    session.boot_image(longest)
    assert port.model.unit.bytes_of("boot", 0, len(longest)) == longest


def piece(session, command, area, offset, data, total=None):
    """One data piece of the stream `total` (default: `data` is the whole stream), sent alone."""
    total = data if total is None else total
    head = struct.pack("<BBIIII", W.AREAS[area], 0, 0, offset, len(total), zlib.crc32(total))
    return session.ask(command, head + data)


def test_piece_without_an_open_stream_is_refused():
    """stream.rs feed, commit.rs boot_piece."""
    port, session = proven_session()
    data = boot_blob(3000, 80)
    for command, area in (("CHECK", "drive"), ("WRITE", "drive"), ("BOOT", "boot")):
        refused("WrongPhase", lambda: piece(session, command, area, 1000, data[1000:2000], data))


def test_image_without_the_form_of_ours_is_refused():
    """stream.rs form_check, commit.rs is_our_bootloader: NotReady when the whole image is in, nothing is written."""
    port, session = proven_session()
    for command, area, whole, at in (("CHECK", "app", app_blob(3000, 81), 4), ("CHECK", "fpga_a", fpga_blob(70000, 81), 0x3F),
                                     ("BOOT", "boot", boot_blob(3000, 81), 4), ("BOOT", "boot", boot_blob(3000, 81), M.MARKER_AT)):
        wrong = bytearray(whole)
        wrong[at] ^= 1
        session.stream(command, area, 0, 0, whole)
        refused("NotReady", lambda: session.stream(command, area, 0, 0, bytes(wrong)))
    assert not port.model.erased and port.model.boot_ready is None


def test_short_images_are_out_of_range():
    """stream.rs bounds."""
    port, session = proven_session()
    refused("OutOfRange", lambda: session.stream("CHECK", "app", 0, 0, app_blob(8)[:7]))
    refused("OutOfRange", lambda: session.stream("CHECK", "fpga_a", 0, 0, fpga_blob(0x200)[:0x1FF]))
    session.stream("CHECK", "fpga_a", 0, 0, fpga_blob(0x200))


def test_layout_and_flag_are_asked_for_a_write_after_its_check():
    """stream.rs open, write_gate: on the original layout a CHECK passes and a WRITE without one is NotChecked, with one ReadOnly."""
    for layout, area, data in (("original", "drive", blob(5000, 82)), ("ours", "fpga_b", fpga_blob(5000, 82))):
        port, session = proven_session(M.Unit.small(layout))
        refused("NotChecked", lambda: session.stream("WRITE", area, 0, 0, data))
        session.stream("CHECK", area, 0, 0, data)
        refused("ReadOnly", lambda: session.stream("WRITE", area, 0, 0, data))


def test_app_that_starts_alone_is_not_overwritten():
    """stream.rs write_gate: page 0 holds the vectors of a valid app, as after a fault of COMMIT."""
    unit, app = M.Unit.small(), app_blob(3000, 83)
    unit.put("boot", 0, unit.bytes_of("app", 0, 8))
    port, session = proven_session(unit)
    session.stream("CHECK", "app", 0, 0, app)
    refused("NotReady", lambda: session.stream("WRITE", "app", 0, 0, app))
    assert not port.model.erased


def test_window_that_differs_from_the_check_is_refused_before_its_erase():
    """stream.rs process_unit: the detail is the offset of the window."""
    port, session = proven_session()
    data = blob(3 * 4096, 84)
    session.stream("CHECK", "drive", 0, 0, data)
    port.model.stream_glitch[("WRITE", 5 * W.PIECE_BYTES)] = 1
    before = port.model.unit.bytes_of("drive", 4096, 8192)
    try:
        session.stream("WRITE", "drive", 0, 0, data)
    except W.Refused as err:
        assert (W.REASONS[err.reason], err.detail) == ("CrcMismatch", 4096), err
    else:
        raise AssertionError("not refused")
    assert port.model.erased == [("drive", 0)] and port.model.unit.bytes_of("drive", 4096, 8192) == before


def test_flash_that_does_not_read_back_is_a_crc_mismatch():
    """stream.rs finalize: a unit loses a bit after it was written."""
    port, session = proven_session()
    data = blob(8192, 85)
    session.stream("CHECK", "drive", 0, 0, data)

    def damage(command, offset):
        if offset == 5 * W.PIECE_BYTES:
            port.model.unit.memory["drive"][100] ^= 1
    port.model.on_piece = damage
    refused("CrcMismatch", lambda: session.stream("WRITE", "drive", 0, 0, data))


def test_open_stream_keeps_the_crc_unit():
    """engine/mod.rs crc, proof, commit.rs commit: refused while a CHECK is open; PROOF is taken behind a passed one."""
    port, session = proven_session()
    boot, data = boot_blob(5000, 86), blob(5000, 86)
    session.stream("BOOT", "boot", 0, 0, boot)
    piece(session, "CHECK", "drive", 0, data[:1000], data)
    proof = struct.pack("<I", zlib.crc32(port.model.unit.memory["internal"]))
    for kind, payload in (("COMMIT", struct.pack("<II", len(boot), zlib.crc32(boot))), ("PROOF", proof),
                          ("CRC", struct.pack("<BII", W.AREAS["drive"], 0, 4))):
        refused("WrongPhase", lambda: session.ask(kind, payload))
    session.stream("CHECK", "drive", 0, 0, data)
    session.ask("PROOF", proof)
    assert port.model.checked, "the PROOF ended the passed CHECK"


def hello_of(port):
    """HELLO as today's Hello of rl_session.js and helloTrailer of rl_wire.js read it, and the head alone as an older loader sends it."""
    (kind, payload), = raw(port, ("HELLO", bytes([W.PROTOCOL])))
    assert kind == W.KINDS["HELLO"] | W.REPLY_FLAG
    program = """const [wire, session, hex] = process.argv.slice(1), W = require(wire), S = require(session);
        const payload = new Uint8Array(Buffer.from(hex, "hex")), h = new S.Hello(payload), rows = Object.keys(h.areas).length;
        const at = S.HELLO_HEAD + rows * S.ROW_BYTES;
        console.log(JSON.stringify({rows, layout: h.layout(), drive: W.toHex(h.jedecDrive), fpga: W.toHex(h.jedecFpga), bytes: payload.length - at,
          trailer: W.helloTrailer(payload.subarray(at)), older: W.helloTrailer(payload.subarray(at, at)), length: W.HELLO_TRAILER.LENGTH}));"""
    paths = [os.path.join(HERE, name) for name in ("rl_wire.js", "rl_session.js")]
    return json.loads(subprocess.run(["node", "-e", program, *paths, payload.hex()], check=True, timeout=60, capture_output=True, text=True).stdout)


def test_a_backup_leaves_out_what_the_loader_does_not_read():
    """engine/mod.rs hello, spi_flash.rs chip_reads. The fault: the backup of a board with another drive chip, or with an FPGA that still loads,
    stops in the middle, or holds bytes that a small chip repeats."""
    fpga_areas = ("fpga_a", "gap", "fpga_b")
    for name, value, left_out, detail in (("jedec_drive", bytes([0xC8, 0x40, 0x17]), (), None), ("jedec_drive", bytes([0xEF, 0x40, 0x17]), (), None),
                                          ("jedec_drive", bytes([0xEF, 0x40, 0x16]), ("drive",), 0xD0EF4016),
                                          ("jedec_drive", b"\xFF" * 3, ("drive",), 0xD0FFFFFF), ("spi1_quiet", False, fpga_areas, None)):
        port, session = proven_session()
        unit = port.model.unit
        setattr(unit, name, value)
        told = hello_of(port)
        assert (told["rows"], told["layout"], told["drive"]) == (len(W.AREAS), "ours", unit.jedec_drive.hex()), told
        assert told["fpga"] == (unit.jedec_fpga.hex() if unit.spi1_quiet else "ffffff") and told["bytes"] == told["length"], told
        assert told["trailer"] == {"unreadable": sum(1 << W.AREAS[area] for area in left_out), "fpgaIdRead": unit.spi1_quiet, "ownCopy": None}, told
        assert told["older"] == {"unreadable": 0, "fpgaIdRead": True, "ownCopy": None}, told
        for area, code in W.AREAS.items():
            first = struct.pack("<BII", code, 0, 4)
            if area in left_out:
                expected = "FlashFault", unit.areas[area][3] if detail is None else detail
                assert [refusal(session, kind, first) for kind in ("READ", "CRC")] == [expected] * 2, (name, area)
            else:
                assert pipelined(port, ("READ", first), ("CRC", first)) == ["ok", "ok"], (name, area)


def test_a_check_against_a_chip_that_is_not_read_is_refused():
    """stream.rs unit_equals_flash. The fault: a restore tells a tester that the files are checked, and is refused only at its first write."""
    for name, value, area in (("jedec_drive", bytes([0xEF, 0x40, 0x16]), "drive"), ("spi1_quiet", False, "fpga_a")):
        port, session = proven_session()
        setattr(port.model.unit, name, value)
        data = {"drive": blob, "fpga_a": fpga_blob}[area](900, 97)
        assert refusal(session, "CHECK", chunk(area, 0, data, data)) == ("FlashFault", 0), area
        assert port.model.checked is None and port.model.stream is None


def test_reads_of_the_internal_flash_are_whole_words():
    """layout.rs read_ok; engine/mod.rs read_reason: a length above the area is malformed."""
    port, session = proven_session()
    refused("OutOfRange", lambda: session.ask("CRC", struct.pack("<BII", W.AREAS["app"], 2, 4)))
    refused("BadPayload", lambda: session.ask("CRC", struct.pack("<BII", W.AREAS["opt"], 0, M.OPT_BYTES + 4)))


def raw(port, *requests):
    """The replies (kind, payload) to requests that reach the loader in one read of the port. They pass by the host's link, which asks for
    IMAGE before its first BOOT."""
    seq, frames = port.model.next_seq, b""
    for at, (kind, payload) in enumerate(requests):
        frames += W.encode(W.KINDS[kind], seq + at & 0xFFFF, payload)
    replies = [W.FrameReader().feed(frame)[0] for frame, _ in port.model.feed(frames)]
    return [(kind, payload) for kind, _, payload in replies]


def refusal(session, kind, payload):
    """The loader's refusal of one request as (reason, detail)."""
    (code, body), = raw(session.port, (kind, payload))
    assert code == W.ERROR_KIND, "not refused: %s" % kind
    session.link.seq = session.port.model.next_seq       # the link did not see this request
    reason, asked, detail = struct.unpack("<BBI", body)
    assert asked == W.KINDS[kind]
    return W.REASONS[reason], detail


def pipelined(port, *requests):
    """The replies to `raw`: a refusal by its name, else "ok"."""
    return [W.REASONS[payload[0]] if kind == W.ERROR_KIND else "ok" for kind, payload in raw(port, *requests)]


def chunk(area, offset, data, total, flags=0):
    """The payload of one data piece of the stream `total`."""
    return struct.pack("<BBIIII", W.AREAS[area], flags, 0, offset, len(total), zlib.crc32(total)) + data


def test_requests_behind_an_accepted_commit():
    """engine piece, open_boot, commit: WrongPhase until run_commit has written, which the main loop calls after the requests it holds."""
    port, session = proven_session()
    boot, data = boot_blob(3000, 90), blob(1000, 90)
    session.stream("BOOT", "boot", 0, 0, boot)
    commit = ("COMMIT", struct.pack("<II", len(boot), zlib.crc32(boot)))
    got = pipelined(port, commit, commit, ("CHECK", chunk("drive", 0, data, data)), ("BOOT", chunk("boot", 0, boot[:1000], boot)), ("STATUS", b""))
    assert got == ["ok", "WrongPhase", "WrongPhase", "WrongPhase", "ok"], got
    assert port.model.unit.bytes_of("boot", 0, len(boot)) == boot and port.model.committed is None
    assert pipelined(port, ("CHECK", chunk("drive", 0, data, data))) == ["ok"]


def test_a_commit_ends_the_passed_check_and_holds_a_proof_back():
    """engine/mod.rs forget_check and proof: only an accepted COMMIT does it, a refused one keeps the CHECK."""
    port, session = proven_session()
    boot, data = boot_blob(3000, 93), blob(1000, 93)
    proof = ("PROOF", struct.pack("<I", zlib.crc32(port.model.unit.memory["internal"])))
    session.stream("BOOT", "boot", 0, 0, boot)
    session.stream("CHECK", "drive", 0, 0, data)
    assert pipelined(port, ("COMMIT", struct.pack("<II", len(boot), 0))) == ["CrcMismatch"]
    assert port.model.checked, "a refused COMMIT ended the CHECK"
    got = pipelined(port, ("COMMIT", struct.pack("<II", len(boot), zlib.crc32(boot))), proof, ("WRITE", chunk("drive", 0, data, data)))
    assert got == ["ok", "WrongPhase", "WrongPhase"], got
    assert port.model.checked is None
    assert pipelined(port, ("WRITE", chunk("drive", 0, data, data))) == ["NotChecked"]


def test_piece_longer_than_its_stream_is_malformed_before_the_stream_is_looked_at():
    """request.rs chunk refuses it, so the engine never sees it: no WrongPhase, no BadOffset, and at offset 0 the open stream stays."""
    port, session = proven_session()
    data, other = blob(2000, 91), blob(500, 92)
    assert refusal(session, "WRITE", chunk("drive", 1500, bytes(501), data)) == ("BadPayload", 0)
    piece(session, "CHECK", "drive", 0, data[:1000], data)
    assert refusal(session, "WRITE", chunk("drive", 1500, bytes(501), data)) == ("BadPayload", 0)
    assert refusal(session, "CHECK", chunk("drive", 1500, bytes(501), data)) == ("BadPayload", 0)
    assert refusal(session, "CHECK", chunk("drive", 0, bytes(501), other)) == ("BadPayload", 0)
    piece(session, "CHECK", "drive", 1000, data[1000:], data)
    assert port.model.checked


def test_continuing_piece_is_asked_for_its_kind_before_its_offset():
    """stream.rs, commit.rs boot_piece."""
    port, session = proven_session()
    data, boot = blob(3000, 93), boot_blob(3000, 93)
    piece(session, "CHECK", "drive", 0, data[:1000], data)
    assert refusal(session, "WRITE", chunk("drive", 2000, data[2000:], data)) == ("WrongPhase", 0)
    assert refusal(session, "BOOT", chunk("boot", 1000, boot[1000:2000], boot)) == ("WrongPhase", 0)
    assert refusal(session, "CHECK", chunk("drive", 2000, data[2000:], data)) == ("BadOffset", 1000)


def test_payload_is_read_area_first_and_whole():
    """request.rs decode: an unknown area before a wrong length; RESET and OFF carry nothing; any version of a HELLO is answered."""
    port, session = proven_session()
    for kind in ("CRC", "READ", "CHECK", "WRITE", "BOOT"):
        assert refusal(session, kind, b"\xEE") == ("NoSuchArea", 0), kind
        assert refusal(session, kind, b"") == refusal(session, kind, bytes([W.AREAS["boot"]])) == ("BadPayload", 0), kind
    for kind in ("RESET", "OFF"):
        assert refusal(session, kind, b"x") == ("BadPayload", 0) and not port.model.gone
    assert refusal(session, "HELLO", b"") == ("BadPayload", 0)
    assert session.ask("HELLO", bytes([W.PROTOCOL + 1]))[0] == W.PROTOCOL


def test_range_is_judged_after_the_size_of_a_reply_and_after_an_open_stream():
    """request.rs decode (READ), engine/mod.rs crc."""
    port, session = proven_session()
    size, data = port.model.unit.areas["drive"][4], blob(2000, 94)
    assert refusal(session, "READ", struct.pack("<BII", W.AREAS["drive"], size - 4, W.MAX_PAYLOAD + 4)) == ("BadPayload", 0)
    outside = struct.pack("<BII", W.AREAS["drive"], size - 4, 8)
    assert refusal(session, "READ", outside) == refusal(session, "CRC", outside) == ("OutOfRange", 0)
    piece(session, "CHECK", "drive", 0, data[:1000], data)
    assert refusal(session, "CRC", outside) == ("WrongPhase", 0)


def test_refused_boot_ends_an_open_check_only_on_a_layout_that_is_not_ours():
    """commit.rs open_boot: to tell whose layout it is takes the CRC unit of the open stream."""
    for layout, area_length, reason, left in (("ours", flashmap.BOOTLOADER_MAX + 1, "OutOfRange", 1000), ("unknown", 3000, "ReadOnly", 0),
                                              ("original", flashmap.BOOTLOADER_MAX + 1, "OutOfRange", 0)):
        port, session = proven_session(M.Unit.small(layout))
        data, boot = blob(2000, 95), boot_blob(area_length, 95)
        piece(session, "CHECK", "drive", 0, data[:1000], data)
        assert refusal(session, "BOOT", chunk("boot", 0, boot[:1000], boot)) == (reason, 0), layout
        assert struct.unpack_from("<BBI", session.ask("STATUS", b""))[2] == left, layout


def test_write_gate_names_the_battery_reading_a_dead_chip_and_a_busy_bus():
    """engine/mod.rs battery_ok; stream.rs write_gate: chips_ok, the ids of the chip and of the flash chip of the area, after the proof, before the
    layout."""
    for name, value, area, expected in (("battery_mv", 3400, "drive", ("BatteryLow", 3400)), ("chip_id", 0, "app", ("FlashFault", 0)),
                                        ("jedec_drive", bytes([0xEF, 0x40, 0x17]), "drive", ("FlashFault", 0xD0EF4017)),
                                        ("jedec_fpga", bytes([0xC8, 0x40, 0x14]), "fpga_b", ("FlashFault", 0xF0C84014)),
                                        ("spi1_quiet", False, "app", ("BusBusy", 0))):
        port, session = proven_session()
        data = {"app": app_blob, "drive": blob, "fpga_b": fpga_blob}[area](900, 96)
        session.stream("CHECK", area, 0, 0, data)
        setattr(port.model.unit, name, value)
        assert refusal(session, "WRITE", chunk(area, 0, data, data)) == expected, name
        assert port.model.checked and not port.model.erased


def test_a_write_asks_no_flash_chip_of_another_area_and_commit_asks_both():
    """engine/mod.rs chips_ok: a scope with a dead drive chip takes an app and an FPGA image, one with a dead FPGA flash an app and drive files;
    COMMIT replaces the bootloader of neither."""
    for name, detail, others in (("jedec_drive", 0xD0FFFFFF, (("app", app_blob), ("fpga_a", fpga_blob))),
                                 ("jedec_fpga", 0xF0FFFFFF, (("app", app_blob), ("drive", blob)))):
        port, session = proven_session()
        setattr(port.model.unit, name, bytes([0xFF] * 3))
        for area, make in others:
            data = make(900, 98)
            session.write_area(area, data)
            assert port.model.unit.bytes_of(area, 0, len(data)) == data, (name, area)
        image = boot_blob(3000)
        session.stream("BOOT", "boot", 0, 0, image)
        assert refusal(session, "COMMIT", struct.pack("<II", len(image), zlib.crc32(image))) == ("FlashFault", detail), name


def test_equal_image_is_not_read_back():
    """stream.rs finalize: a WRITE of the image CHECK found in the flash ends without a look at the flash."""
    port, session = proven_session()
    image = fpga_blob(5000, 97)
    session.write_area("fpga_a", image)
    session.stream("CHECK", "fpga_a", 0, 0, image)
    port.model.unit.memory["spi1"][4000] ^= 1
    session.stream("WRITE", "fpga_a", 0, 0, image)


if __name__ == "__main__":
    if len(sys.argv) != 1:
        sys.exit("no arguments are taken")
    run_tests(globals(), "ramloader_model_test")
