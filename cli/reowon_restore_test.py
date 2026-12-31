#!/usr/bin/env python3
"""`reowon.mjs restore` (rl_restore.js) as a user runs it: a Node process on a pseudo terminal, behind which the protocol and the write engine
of the loader image answer (loader_on_pty.py builds and runs them), over chip files. The cases judge what the tool sends (flag, order, ranges,
bytes), what is in the chips after it, what it refuses and what it tells of the flash it finds. Each mutant of the last case must fail its own case.
Reads: a copy of the tool (reowon_rig.py) and its serial package. Writes: temporary directories and the build of ramloader-host in
ramloader/target. Opens no port of a scope. Exit 0 all passed, 1 not, 2 on an argument.
Run: python3 -I cli/reowon_restore_test.py"""
import atexit
import concurrent.futures
import contextlib
import functools
import hashlib
import json
import os
import re
import shutil
import signal
import struct
import sys
import tempfile
import time
import traceback
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "common"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "package"))
import upp  # noqa: E402
from loader_start import START_CODE_BYTES  # noqa: E402
from loader_on_pty import (  # noqa: E402
    APP_AT, AREA_AT, CHIP_BYTES, NODE, ORIGINAL_APP_AT, RECORD_AT, EngineUnit, FrameSplitter, LoaderOnPty, kind_code, running_image, wire,
    with_payload)
from reowon_rig import changed_tool, pinned_tool, release  # noqa: E402
from reowon_test import holds, new_backup, node, one_sentence, reowon, stopped  # noqa: E402

ORIGINAL_FLAG = 2                    # ramloader/src/protocol/request.rs ORIGINAL
RECORD_BYTES = 16                    # ramloader/README.md "Way back": erased, not written
WINDOW = 4096                        # ramloader/src/engine/mod.rs WINDOW, written at once
# area, flags, start, offset, total, crc: ramloader/README.md CHECK / WRITE, rl_session.js `stream`
HEAD = struct.Struct("<BBIIII")


class RecordingLoader(LoaderOnPty):
    """`streams`: [command, area, start, bytes] of each CHECK and WRITE stream the loader took; `flags`: all their flag bytes."""

    def __init__(self, unit):
        super().__init__(unit)
        self.streams, self.flags = [], set()

    def took(self, name, payload):
        super().took(name, payload)
        if name in ("CHECK", "WRITE"):
            area, flags, start, offset, _total, _crc = HEAD.unpack_from(payload)
            self.flags.add(flags)
            if offset == 0:
                self.streams.append([name, wire().AREA_NAMES[area], start, bytearray()])
            self.streams[-1][3] += payload[HEAD.size:]


class SilentLoader(LoaderOnPty):
    """Loses each request from the WRITE number `silent_from` on, until `back_after_s` later (None: never again). `since`: when that began."""

    def __init__(self, unit, silent_from, back_after_s):
        super().__init__(unit)
        self.silent_from, self.back_after_s, self.since, self.arriving = silent_from, back_after_s, None, FrameSplitter()

    def answer(self, data):
        for frame in self.arriving.feed(data):
            if self.since is None and wire().KIND_NAMES[kind_code(frame)] == "WRITE" and self.kinds.count("WRITE") + 1 == self.silent_from:
                self.since = time.monotonic()
            if self.since is None or self.back_after_s is not None and time.monotonic() - self.since >= self.back_after_s:
                super().answer(frame)


@functools.cache
def after_an_install():
    """A directory with the chips of a unit that had the original firmware and has ours installed (`chips`), the backup of before (`original`)
    and the one of now (`now`)."""
    directory = tempfile.TemporaryDirectory(prefix="restore_start.")
    atexit.register(directory.cleanup)
    tmp, unit = directory.name, EngineUnit("original")
    with LoaderOnPty(unit) as loader:
        os.rename(new_backup(loader, tmp), os.path.join(tmp, "original"))
        file, parts = release(tmp)
        run = reowon(loader, "install", file, "--backup", os.path.join(tmp, "original"))
        assert run.returncode == 0 and unit.layout() == "ours", run.stderr
        holds(unit, parts)
        unit.restart()
        os.rename(new_backup(loader, tmp), os.path.join(tmp, "now"))
        os.mkdir(os.path.join(tmp, "chips"))
        for name in CHIP_BYTES:
            shutil.copyfile(unit.path(name), os.path.join(tmp, "chips", name))
    return tmp


@contextlib.contextmanager
def installed_unit(port=RecordingLoader):
    """A unit as `after_an_install` left it, its loader started new, with both backups. Gives (loader, paths, unit)."""
    unit = EngineUnit("original")
    with tempfile.TemporaryDirectory() as tmp, port(unit) as loader:
        for name in CHIP_BYTES:
            shutil.copyfile(os.path.join(after_an_install(), "chips", name), unit.path(name))
        paths = {"tmp": tmp}
        for backup in ("original", "now"):
            paths[backup] = shutil.copytree(os.path.join(after_an_install(), backup), os.path.join(tmp, backup))
        yield loader, paths, unit


def restore(loader, paths, tool=None, original="original", now="now"):
    return reowon(loader, "restore", paths[original], "--backup", paths[now], tool=tool)


def file_of(paths, backup, name):
    with open(os.path.join(paths[backup], name), "rb") as f:
        return f.read()


def nothing_sent(loader):
    assert not {"CHECK", "WRITE", "BOOT", "COMMIT", "RESET"} & set(loader.kinds), loader.kinds


def the_three_streams(tool=None):
    with installed_unit() as (loader, paths, unit):
        run = restore(loader, paths, tool)
        assert run.returncode == 0 and run.stderr == "", (run.stdout, run.stderr)
        internal, fpga = file_of(paths, "original", "internal.bin"), file_of(paths, "original", "fpga.bin")
        want = [("fpga_a", 0, fpga[:SLOT_BYTES]), ("app", ORIGINAL_APP_AT - APP_AT, internal[ORIGINAL_APP_AT:RECORD_AT]),
                ("boot", 0, internal[:ORIGINAL_APP_AT])]
        got = [(command, area, start, bytes(data)) for command, area, start, data in loader.streams]
        order = [row[:3] for row in got]
        assert order == [(command, area, start) for area, start, _ in want for command in ("CHECK", "WRITE")], "order %r" % order
        for i, (area, _start, data) in enumerate(want):
            for command, _, _, sent in got[2 * i:2 * i + 2]:
                assert len(sent) == len(data), "range of %s %s: %d bytes, wanted %d" % (command, area, len(sent), len(data))
                assert sent == data, "bytes of %s %s" % (command, area)
        assert loader.flags == {ORIGINAL_FLAG}, "flags %r" % loader.flags
        assert loader.kinds.count("PROOF") == 1 and "RESET" not in loader.kinds, loader.kinds
        behind = RECORD_AT + RECORD_BYTES
        restored = internal[:RECORD_AT] + b"\xFF" * RECORD_BYTES + file_of(paths, "now", "internal.bin")[behind:]
        assert unit.bytes_of("internal", 0, len(restored)) == restored, "internal flash after the restore"
        holds(unit, {"fpga_a": fpga[:SLOT_BYTES]})
        assert unit.layout() == "original" and not unit.unfinished, (unit.layout(), unit.unfinished)
        assert run.stdout.count("Wrote ") == 3, run.stdout
        assert run.stdout.endswith("all three parts. Switch the scope off and on: it starts the original firmware. 16 bytes behind the app "
                                   "stay erased, the backup holds other bytes there.\n"), run.stdout


def test_restore_sends_fpga_slot_a_the_app_and_the_bootloader_with_the_original_flag():
    the_three_streams()


MODEL_AT = 0x7D850                   # rl_restore.js MODEL_AT
SERIAL_AT = 0x7D828                  # rl_restore.js SCOPE_NAME: 20 bytes before the tag
TAG_AT = 0x7D83C                     # rl_session.js TAG_AT
VERSION_AT = 0x7D814                 # rl_session.js VERSION_AT
OWON_APP_BYTES = 458684             # the app section of OWON's V8.8.2 file; the bytes here are made up


def change_backup(paths, folder, change):
    """`change(data)` on internal.bin of the backup `folder`, and its manifest beside it."""
    data = bytearray(file_of(paths, folder, "internal.bin"))
    change(data)
    with open(os.path.join(paths[folder], "internal.bin"), "wb") as f:
        f.write(data)
    path = os.path.join(paths[folder], "manifest.json")
    with open(path, encoding="utf-8") as f:
        record = json.load(f)
    record["files"]["internal.bin"].update(crc32="%08x" % zlib.crc32(data), sha256=hashlib.sha256(data).hexdigest())
    with open(path, "w", encoding="utf-8") as f:
        json.dump(record, f)


def name_the_scope(paths, unit, model, tag, folders=("original", "now"), version=b"V8.8.2"):
    """The model, its tag and the version of its original firmware in the backups `folders`, and in the flash of `unit`."""
    names = (MODEL_AT, model), (TAG_AT, tag), (VERSION_AT, version)

    def change(data):
        for at, name in names:
            data[at:at + 20] = name.ljust(20, b"\0")
    for folder in folders:
        change_backup(paths, folder, change)
    for at, name in names:
        unit.put("cal", at - AREA_AT["cal"][1], name.ljust(20, b"\0"))


def put_the_loader_package_into(paths, unit, model=b"HDS307S", tag=b"HDS272SE_1", version=b"V8.8.2"):
    """The original backup as it is after the update by our Scope.upp on a scope of `model`: start code and loader image in the place of the app."""
    def change(data):
        data[ORIGINAL_APP_AT:RECORD_AT] = b"\xFF" * (RECORD_AT - ORIGINAL_APP_AT)
        struct.pack_into("<II", data, ORIGINAL_APP_AT, 0x20002000, 0x0800C809)
        struct.pack_into("<I", data, ORIGINAL_APP_AT + START_CODE_BYTES, 0xD2444C52)              # ramloader/src/image_header.rs MAGIC
    change_backup(paths, "original", change)
    name_the_scope(paths, unit, model, tag, version=version)


def update_file(paths, name, app, tag=b"HDS272SE_1"):
    path = os.path.join(paths["tmp"], name)
    with open(path, "wb") as f:
        plain = bytearray(upp.stock_package(app))
        plain[upp.MODEL:upp.MODEL + upp.MODEL_LEN] = tag.ljust(upp.MODEL_LEN, b"\0")
        f.write(upp.encode(bytes(plain)))
    return path


@contextlib.contextmanager
def with_an_owon_app():
    """A made-up app that starts, and the tool with the pin of it in the place of OWON's: (tool, app)."""
    app = struct.pack("<II", 0x20008000, 0x0800C901) + bytes(i * 7 % 251 for i in range(OWON_APP_BYTES - 8))
    pin = "23f322cc4e8a143450fb2d9317530d2cc31cbee430ed073ee417b1fd859151c8"
    with changed_tool("rl_restore.js", pin, hashlib.sha256(app).hexdigest(), running_image()) as tool:
        yield tool, app


def test_the_app_of_owon_is_not_written_to_a_scope_with_another_board():
    """The update file of the HDS307S is right, the scope (a made-up model) is not: without the stop its app goes into the flash of another scope."""
    with with_an_owon_app() as (tool, app), installed_unit() as (loader, paths, unit):
        put_the_loader_package_into(paths, unit, b"HDS999S", b"HDS999S_LS")
        run = reowon(loader, "restore", paths["original"], "--backup", paths["now"], "--owon-file", update_file(paths, "owon.upp", app), tool=tool)
        one_sentence(run, "There is no Re:OWON image for the board of the HDS999S: nothing was written. You can send us report.txt: see INSTALL.md. The scope holds only the loader now.")
        assert loader.kinds == [], loader.kinds


def test_the_first_backup_of_another_scope_is_refused_before_anything_is_sent():
    """The fault: the first backup of an HDS307S goes into a scope with the other board and the same chips, and its FPGA image drives pins of the converter.
    With equal tags the serial number tells two scopes apart; no text names it."""
    ours, other, serial = (b"HDS307S", b"HDS272SE_1"), (b"HDS2102S", b"HDS2102S_LS"), b"90817263"
    for now, tags in (other, " (model tags HDS272SE_1 and HDS2102S_LS)"), (ours, ""):
        with installed_unit() as (loader, paths, unit):
            name_the_scope(paths, unit, *ours, folders=("original",))
            name_the_scope(paths, unit, *now, folders=("now",))
            change_backup(paths, "original", lambda data: data.__setitem__(slice(SERIAL_AT, SERIAL_AT + 20), serial.ljust(20, b"\0")))
            run = restore(loader, paths)
            one_sentence(run, "are of two different scopes%s: nothing is written." % tags)
            assert serial.decode() not in run.stdout + run.stderr, "the serial number is told"
            assert loader.kinds == [], loader.kinds


def test_the_way_back_of_another_model_takes_only_the_update_file_of_that_model_and_names_its_version():
    """The fault: the owner of an HDS272S, HDS242 or HDS2102S has no way back, it takes the file of another model without a word, or it sends him
    to look for a version that OWON does not have for his model."""
    for model, tag, version in (b"HDS272S", b"HDS272S_1", b"V8.8.2"), (b"HDS242", b"HDS242_1", b"V8.8.2"), (b"HDS2102S", b"HDS2102S_LS", b"V4.7.1"):
        with with_an_owon_app() as (tool, app), installed_unit() as (loader, paths, unit):
            put_the_loader_package_into(paths, unit, model, tag, version)
            command, named = ("restore", paths["original"], "--backup", paths["now"], "--owon-file"), f"OWON's {version.decode()} update file"
            one_sentence(reowon(loader, *command[:-1], tool=tool), f"holds no original firmware: name {named}.")
            run = reowon(loader, *command, update_file(paths, "other.upp", app[:-1] + b"\0", tag), tool=tool)
            one_sentence(run, f"other.upp is not {named} for the {model.decode()}: nothing is written.")
            run = reowon(loader, *command, update_file(paths, "foreign.upp", app), tool=tool)
            one_sentence(run, f"foreign.upp is OWON's update file for a scope with the model tag HDS272SE_1, and this scope has the tag {tag.decode()}: nothing is written.")
            assert loader.kinds == [], loader.kinds
            run = reowon(loader, *command, update_file(paths, "own.upp", app, tag), tool=tool)
            assert run.returncode == 0, run.stderr
            assert unit.bytes_of("internal", ORIGINAL_APP_AT, len(app)) == app


def test_a_backup_with_the_loader_in_the_place_of_the_app_needs_the_update_file_of_owon():
    """Without it the way back writes the loader and calls it the original firmware."""
    with with_an_owon_app() as (tool, app), installed_unit() as (loader, paths, unit):
        put_the_loader_package_into(paths, unit)
        good, other = update_file(paths, "owon.upp", app), update_file(paths, "other.upp", app[:-1] + b"\0")
        command = ("restore", paths["original"], "--backup", paths["now"])
        one_sentence(reowon(loader, *command, tool=tool), "holds no original firmware: name OWON's V8.8.2 update file")
        one_sentence(reowon(loader, *command, "--owon-file", other, tool=tool), "other.upp is not OWON's V8.8.2 update file")
        assert loader.kinds == [], loader.kinds
        run = reowon(loader, *command, "--owon-file", good, tool=tool)
        assert run.returncode == 0 and run.stderr == "", (run.stdout, run.stderr)
        want = app + b"\xFF" * (RECORD_AT - ORIGINAL_APP_AT - len(app))
        sent = [(command, bytes(data)) for command, area, _start, data in loader.streams if area == "app"]
        assert sent == [("CHECK", want), ("WRITE", want)], [(command, len(data)) for command, data in sent]
        assert unit.bytes_of("internal", ORIGINAL_APP_AT, len(want)) == want and unit.layout() == "original", unit.layout()


def both_backups_of_another_unit(tool=None):
    with installed_unit() as (loader, paths, unit):
        unit.set(chip_id=unit.chip_id ^ 0x100)
        one_sentence(restore(loader, paths, tool), "of another scope")
        nothing_sent(loader)


def test_a_backup_of_another_unit_is_refused():
    both_backups_of_another_unit()
    with installed_unit() as (loader, paths, unit):
        path = os.path.join(paths["original"], "manifest.json")
        with open(path, encoding="utf-8") as f:
            record = json.load(f)
        record["chip_id"] = "%08x" % (unit.chip_id ^ 0x100)
        with open(path, "w", encoding="utf-8") as f:
            json.dump(record, f)
        one_sentence(restore(loader, paths), "two different scopes")
        assert loader.kinds == [], loader.kinds


def test_a_first_backup_without_the_original_firmware_is_refused_before_the_port_is_opened():
    with installed_unit() as (loader, paths, _unit):
        one_sentence(restore(loader, paths, original="now"), "does not hold the original firmware", "bootloader is another one")
        assert loader.kinds == [], loader.kinds


def test_a_missing_or_changed_file_is_refused_before_the_port_is_opened():
    for backup in ("original", "now"):
        with installed_unit() as (loader, paths, _unit):
            path = os.path.join(paths[backup], "internal.bin")
            data = bytearray(file_of(paths, backup, "internal.bin"))
            data[ORIGINAL_APP_AT + 100] ^= 1
            with open(path, "wb") as f:
                f.write(data)
            damaged = restore(loader, paths)
            one_sentence(damaged, "is damaged: internal.bin", paths[backup])
            # no new backup holds the original firmware
            assert ("another copy" in damaged.stderr, "take a new backup" in damaged.stderr) == (backup == "original", backup == "now"), damaged.stderr
            data[ORIGINAL_APP_AT + 100] ^= 1
            with open(path, "wb") as f:
                f.write(data)
            os.rename(os.path.join(paths[backup], "fpga.bin"), os.path.join(paths["tmp"], "away.bin"))
            missing = restore(loader, paths)
            one_sentence(missing, "No finished backup in " + paths[backup])
            assert ("another copy" in missing.stderr, "take a backup first" in missing.stderr) == (backup == "original", backup == "now"), missing.stderr
            assert loader.kinds == [], loader.kinds


def test_a_backup_that_is_not_the_present_flash_is_refused():
    with installed_unit() as (loader, paths, unit):
        unit.put("app", 20, bytes([unit.bytes_of("app", 20, 1)[0] ^ 1]))
        one_sentence(restore(loader, paths), "is not this scope's flash as it is now", paths["now"])
        nothing_sent(loader)


def test_a_low_battery_is_refused():
    with installed_unit() as (loader, paths, unit):
        unit.set(battery_mv=3499)
        one_sentence(restore(loader, paths), "battery is too low")
        nothing_sent(loader)
        assert "PROOF" not in loader.kinds, loader.kinds


def test_a_restore_without_its_new_backup_says_so():
    one_sentence(node(pinned_tool(running_image()), "restore", "a"), "No backup given", "--backup DIR")


def test_a_restore_with_a_wrong_number_of_folders_is_a_wrong_command_line():
    for args in (["restore"], ["restore", "--backup", "b"], ["restore", "a", "b", "--backup", "c"],
                 ["restore", "a", "--backup", "b", "--boot", "c"]):
        run = node(pinned_tool(running_image()), *args)
        assert run.returncode == 2 and run.stderr.startswith("usage: reowon.mjs"), (args, run.returncode, run.stderr)


def pieces(length):
    return -(-length // 1004)        # rl_wire.js WIRE.PIECE_BYTES


SLOT_BYTES = AREA_AT["gap"][1]       # slot A is all below the gap
SLOT, APP = pieces(SLOT_BYTES), pieces(RECORD_AT - ORIGINAL_APP_AT)
LANDED = pieces(WINDOW)              # the first piece of a WRITE that changes the flash
BOOT_OPEN = ("With FPGA slot A and the app of the original firmware in the flash, the bootloader unfinished: do not switch the scope off, it may "
             "not start again; leave it on USB power, take a new backup")
NOT_READ = ("The state of the scope was not read: do not switch it off. Check the cable, then take a new backup into another folder "
            "and run 'reowon.mjs restore %s --backup NEW_DIR' with it.\n"
            "If 'status' gets no answer twice, with the USB cable plugged in again: INSTALL.md, \"When something is cut\".\n")
LAST_WAY = NOT_READ.splitlines()[1]


def stopped_restore(loader, paths, at, number=signal.SIGINT, tool=None, lines=1):
    return stopped(loader, at, number, "restore", paths["original"], "--backup", paths["now"], tool=tool, lines=lines)


def asked_after_the_stop(loader):
    """The requests since the last HELLO, which begins the reading of the state."""
    return set(loader.kinds[len(loader.kinds) - loader.kinds[::-1].index("HELLO"):])


def test_a_stop_says_what_is_in_the_flash_and_whether_the_scope_may_be_switched_off():
    nothing = ("Stopped. Nothing of the original firmware is in the flash; the scope may be switched off (it then starts the Re:OWON firmware)",)
    for at, number, words in (
            (("CHECK", 3), signal.SIGINT, nothing),
            (("WRITE", LANDED - 1), signal.SIGINT, nothing),
            (("WRITE", LANDED), signal.SIGTERM, ("Stopped. With nothing of the original firmware in the flash, FPGA slot A unfinished",
                                                 "may be switched off", "the Re:OWON firmware, without an image in FPGA slot A")),
            (("WRITE", SLOT + LANDED), signal.SIGINT, ("Stopped. With FPGA slot A of the original firmware in the flash, the app unfinished",
                                                       "may be switched off", "rescue mode")),
            (("WRITE", SLOT + APP + LANDED), signal.SIGINT, ("Stopped. " + BOOT_OPEN,))):
        with installed_unit() as (loader, paths, unit):
            told = stopped_restore(loader, paths, at, number)
            assert (unit.changes == []) == (words is nothing), (at, unit.changes)
            for word in (*words, "reowon.mjs restore %s --backup NEW_DIR" % paths["original"]):
                assert word in told, (word, told)
            assert "--pin" not in told, told
            assert asked_after_the_stop(loader) == {"STATUS", "CRC", "READ"}, loader.kinds[-12:]


def test_a_second_restore_that_writes_nothing_says_what_the_first_one_left():
    with installed_unit() as (first, paths, unit), LoaderOnPty(unit) as second, LoaderOnPty(unit) as third:
        stopped_restore(first, paths, ("WRITE", SLOT + APP + LANDED))
        unit.changes.clear()
        one_sentence(restore(second, paths), "is not this scope's flash as it is now", BOOT_OPEN)
        nothing_sent(second)
        paths["now"] = new_backup(second, paths["tmp"])
        told = stopped_restore(third, paths, ("CHECK", 3))
        assert told.startswith("Stopped. " + BOOT_OPEN) and "WRITE" not in third.kinds and unit.changes == [], (told, unit.changes)


def test_status_with_an_unfinished_bootloader_keeps_the_scope_on():
    """A scope that is switched off here may not start again."""
    with installed_unit() as (first, paths, unit), LoaderOnPty(unit) as loader:
        stopped_restore(first, paths, ("WRITE", SLOT + APP + LANDED))
        assert unit.unfinished == {"boot"}, unit.unfinished
        run = reowon(loader, "status")
        assert run.returncode == 0, run.stderr
        told = run.stdout.splitlines()[-1]
        assert told.startswith(BOOT_OPEN) and "'reowon.mjs restore FIRST_BACKUP --backup NEW_DIR'" in told and "may be switched off" not in told, told


def test_a_link_that_is_gone_gives_the_sentence_of_a_state_that_was_not_read():
    for at in (("STATUS", 1), ("WRITE", SLOT + LANDED)):
        with installed_unit() as (loader, paths, _unit):
            loader.on_reply = lambda kind, frame, count, at=at: b"" if (kind, count) == at else frame
            run = restore(loader, paths)
            assert run.returncode == 1 and run.stderr.count("\n") == 2, (run.returncode, run.stderr)
            assert run.stderr.endswith(" " + NOT_READ % paths["original"]), run.stderr


def silent_in_the_bootloader(back_after_s, tool):
    """What a restore tells whose loader answers nothing from a WRITE piece of the bootloader on, until `back_after_s` later (None: never
    again), and the sentence of a state that was not read."""
    with installed_unit(lambda unit: SilentLoader(unit, SLOT + APP + LANDED + 1, back_after_s)) as (loader, paths, _unit):
        run = restore(loader, paths, tool)
        assert loader.since and run.returncode == 1 and "The link to the loader was lost while writing the bootloader" in run.stderr, run.stderr
        return run.stderr, NOT_READ % paths["original"]


def test_a_loader_silent_in_the_bootloader_gets_its_longest_piece_then_the_last_way():
    # With these shorter deadlines the piece and the reconnect end 9.6 s after the first lost
    # request, the reading of the state 20.6 s after it. The runs only wait: they go side by side.
    long = "BASE_S: 3.0, SCAN_BYTES_PER_S: 100000, UNIT_TRY_S: 2.0, UNIT_TRY_S_PER_64K: 8.0, UNIT_TRIES: 5,"
    short = "BASE_S: 2.0, SCAN_BYTES_PER_S: 200000, UNIT_TRY_S: 1.0, UNIT_TRY_S_PER_64K: 4.0, UNIT_TRIES: 1,"
    with changed_tool("rl_wire.js", long, short, running_image()) as tool, concurrent.futures.ThreadPoolExecutor() as pool:
        never, later = [pool.submit(silent_in_the_bootloader, back_after_s, tool) for back_after_s in (None, 13.0)]
        told, not_read = never.result()
        assert told.endswith(" " + not_read) and told.count(LAST_WAY) == 1, told
        told, _ = later.result()
        assert BOOT_OPEN in told and LAST_WAY not in told, told


def test_no_write_request_can_leave_while_the_state_is_read():
    reading = "const hello = session.hello, appBase ="
    for kind in ("WRITE", "BOOT", "COMMIT"):                             # rl_wire.js WRITE_KINDS
        change = 'await session.ask("%s", new Uint8Array(%d)); %s' % (kind, HEAD.size, reading)
        with changed_tool("rl_restore.js", reading, change, running_image()) as tool, installed_unit() as (loader, paths, _unit):
            assert stopped_restore(loader, paths, ("CHECK", 3), tool=tool, lines=2) == "Stopped. " + NOT_READ % paths["original"]
            assert asked_after_the_stop(loader) == set() and kind not in loader.kinds, loader.kinds[-3:]


def flash_fault(frame):
    """The error reply in the place of `frame`, a reply to a WRITE: reason, kind of the request, detail (ramloader/README.md "Error reply")."""
    at, reason = len(wire().SYNC), next(code for code, name in wire().REASONS.items() if name == "FlashFault")
    return with_payload(frame[:at] + bytes([wire().ERROR_KIND]) + frame[at + 1:], struct.pack("<BBI", reason, wire().KINDS["WRITE"], 0x08001000))


def test_a_fault_of_the_flash_says_the_same_after_its_own_sentence():
    at = "WRITE", SLOT + APP + LANDED + 1
    with installed_unit() as (loader, paths, unit):
        loader.on_reply = lambda kind, frame, count: flash_fault(frame) if (kind, count) == at else frame
        run = restore(loader, paths)
        assert LAST_WAY not in run.stderr
        one_sentence(run, "The flash did not take the data at address 0x", BOOT_OPEN, "reowon.mjs restore %s --backup NEW_DIR" % paths["original"])
        assert run.stdout.count("Wrote ") == 2 and unit.unfinished == {"boot"}, (run.stdout, unit.unfinished)


MUTANTS = (
    ("flag bit 1 missing on WRITE", "rl_restore.js", 'return session.stream("WRITE", area, ORIGINAL_FLAG, start, data);',
     'return session.stream("WRITE", area, 0, start, data);', the_three_streams, "The loader has not checked this data yet"),
    ("flag bit 1 missing on CHECK", "rl_restore.js", 'await session.stream("CHECK", area, ORIGINAL_FLAG, start, data);',
     'await session.stream("CHECK", area, 0, start, data);', the_three_streams, "The loader is not ready for checking the data"),
    ("order changed", "rl_restore.js", 'const ORDER = ["fpga_a", "app", "boot"];', 'const ORDER = ["fpga_a", "boot", "app"];',
     the_three_streams, "The loader is not ready for .*With FPGA slot A of the original firmware in the flash:"),
    ("range one byte short", "rl_restore.js", "internal.subarray(0, ORIGINAL.appAt)}", "internal.subarray(0, ORIGINAL.appAt - 1)}",
     the_three_streams, "range lies outside the area .*With FPGA slot A and the app of the original firmware in the flash:"),
    ("app range one byte short", "rl_restore.js", "return internal.subarray(ORIGINAL.appAt, ORIGINAL.recordAt);",
     "return internal.subarray(ORIGINAL.appAt, ORIGINAL.recordAt - 1);",
     the_three_streams, r"^range of CHECK app"),
    ("other unit's backup accepted", "rl_session.js", "const sameChips = (a, b) =>", "const sameChips = (a, b) => true ||",
     both_backups_of_another_unit, r"^\(0, "),
)


def test_each_mutant_fails_its_own_case():
    for what, name, good, bad, case, want in MUTANTS:
        with changed_tool(name, good, bad, running_image()) as tool:
            try:
                case(tool)
            except AssertionError as err:
                assert re.search(want, str(err)), (what, err)
                continue
            raise AssertionError("not seen: " + what)


def outcome(name, fn):
    """Whether the case passed, and the text that tells it."""
    t0 = time.monotonic()
    try:
        fn()
    except Exception:  # noqa: BLE001     every case is run and told
        return False, "FAIL %s\n%s" % (name, traceback.format_exc())
    return True, "ok   %-85s %.2f s" % (name, time.monotonic() - t0)


def main():
    if len(sys.argv) > 1:
        print(__doc__, file=sys.stderr)
        return 2
    if NODE is None:
        print("FAIL: node is not installed; reowon_restore_test.py runs reowon.mjs and never skips")
        return 1
    tests = [(name, fn) for name, fn in globals().items() if name.startswith("test_")]
    after_an_install()               # made once, before the cases go side by side
    passed = 0
    with concurrent.futures.ThreadPoolExecutor(3) as pool:
        for good, told in pool.map(outcome, *zip(*tests)):
            passed += good
            print(told, flush=True)
    print("reowon_restore_test: %d of %d tests passed" % (passed, len(tests)))
    return 0 if passed == len(tests) else 1


if __name__ == "__main__":
    sys.exit(main())
