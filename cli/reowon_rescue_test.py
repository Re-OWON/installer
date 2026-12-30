#!/usr/bin/env python3
"""`reowon.mjs rescue` (rl_rescue.js) as a user runs it, on a scope whose bootloader nobody knows and whose program is the loader itself. The unit is
the one of loader_on_pty.py: the protocol and the write engine of the loader image over chip files.
Reads: a copy of the tool (reowon_rig.py) and its serial package. Writes: temporary directories and the build of ramloader-host in
ramloader/target. Opens no port of a scope. Exit 0 all passed, 1 not, 2 on an argument.
Run: python3 -I installer/cli/reowon_rescue_test.py"""
import contextlib
import functools
import json
import os
import random
import signal
import struct
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "common"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "package"))
import upp  # noqa: E402
from loader_start import START_CODE_BYTES  # noqa: E402
from loader_on_pty import (  # noqa: E402
    NODE, ORIGINAL_APP_AT, RECORD_AT, EngineUnit, build_program, flashmap, forged_crc_tail, kind_code, payload_of, running_image, wire)
from reowon_restore_test import HEAD, RecordingLoader  # noqa: E402
from reowon_rig import LOADER, pin_of, pinned_tool, tool_copy  # noqa: E402

APP_BYTES, APP_CRC = 458684, 0x42DB5015            # rl_rescue.js ORIGINAL_APP; the bytes here are made up
APP_START = 0x6800
BOOTLOADER_BYTES = ORIGINAL_APP_AT                 # bootloader.bin of rl_report.js
LAST_STEP_PAGE = flashmap.ORIGINAL_APP_BASE + 2 * flashmap.PAGE_BYTES           # ramloader/README.md: the last step writes the first 12 pages of the app
STAYS_ON = "The original app is only partly written, and the scope would not start again: do not switch it off and do not unplug it. "
LOADER_WHOLE = "The original app is not back yet. The loader is still whole in the flash: the scope may be switched off, and it then starts the loader again. "
NOT_TAKEN = f"The flash did not take the data at address 0x{LAST_STEP_PAGE:08x}: the area stays unfinished, write it again. "
ON_USB = "Leave it on USB power and run the same command again."
RESCUED = "The original app is back in the scope, and its CRC-32 is right. The loader is no longer in the flash. Switch the scope off and on: it starts the original firmware.\n"


@functools.cache
def original_app():
    data = struct.pack("<II", 0x20008000, 0x0800C901) + random.Random(5).randbytes(APP_BYTES - 12)
    return data + forged_crc_tail(data, APP_CRC)


@contextlib.contextmanager
def scope_with_the_loader_for_an_app():
    """What the updater of OWON leaves of our Scope.upp behind a bootloader that is not in the list: (loader, unit, directory)."""
    unit = EngineUnit("original")
    unit.put("internal", 0x200, bytes([unit.bytes_of("internal", 0x200, 1)[0] ^ 1]))
    image = bytes.fromhex(json.loads(subprocess.run([build_program(), "--info"], stdout=subprocess.PIPE, check=True).stdout)["image"])
    package = struct.pack("<II", 0x20002000, 0x0800C809).ljust(START_CODE_BYTES, b"\xFF") + image
    unit.put("internal", ORIGINAL_APP_AT, package.ljust(RECORD_AT - ORIGINAL_APP_AT, b"\xFF"))
    with tempfile.TemporaryDirectory() as tmp, RecordingLoader(unit) as loader:
        yield loader, unit, tmp


def owon_file(tmp, name="Scope.upp", app=None):
    path = os.path.join(tmp, name)
    with open(path, "wb") as f:
        f.write(upp.encode(bytes(upp.stock_package(app or original_app()))))
    return path


def command(loader, tmp, *options, tool=None, folder="backup"):
    return [NODE, tool or pinned_tool(loader.image), "--port", loader.path, "rescue", os.path.join(tmp, folder), *options]


def rescue(loader, tmp, typed, *options, **how):
    """`typed`: the lines of the owner."""
    return subprocess.run(command(loader, tmp, *options, **how), input="".join(line + "\n" for line in typed), capture_output=True, text=True,
                          timeout=120, check=False)


def the_good_way(tool=None):
    with scope_with_the_loader_for_an_app() as (loader, unit, tmp):
        before = unit.bytes_of("internal", 0, BOOTLOADER_BYTES)
        run = rescue(loader, tmp, [owon_file(tmp)], tool=tool)
        assert run.returncode == 0 and run.stderr == "" and run.stdout.endswith(RESCUED), (run.stdout, run.stderr)
        with open(os.path.join(tmp, "backup", "bootloader.bin"), "rb") as f:
            assert f.read() == before
        assert os.path.exists(os.path.join(tmp, "backup", "report.txt"))
        assert [(command, area, start) for command, area, start, _ in loader.streams] == [(command, "app", APP_START) for command in ("CHECK", "WRITE")]
        assert run.stdout.index("Type the path") < run.stdout.index("do not switch the scope off and do not unplug it") < run.stdout.index("write app: 100%"), run.stdout
        assert unit.bytes_of("internal", ORIGINAL_APP_AT, APP_BYTES) == original_app()
        assert unit.bytes_of("internal", 0, BOOTLOADER_BYTES) == before


def test_the_original_app_takes_the_place_of_the_loader():
    the_good_way()


def test_a_loader_that_is_not_the_pinned_one_is_used():
    """The fault: the scope got a Scope.upp of another release, and the tool of today writes nothing through its loader, the only program left."""
    with tempfile.TemporaryDirectory() as tmp:
        the_good_way(tool_copy(tmp, pin_of(LOADER, running_image()._replace(header_crc=1))))


def test_a_wrong_file_sends_nothing():
    app = original_app()
    for name, wrong in ("short.upp", app[:-4]), ("changed.upp", app[:-1] + bytes([app[-1] ^ 1])):
        with scope_with_the_loader_for_an_app() as (loader, _unit, tmp):
            run = rescue(loader, tmp, [owon_file(tmp, name, wrong)])
            assert run.returncode == 1 and f"{name} is not OWON's update file" in run.stderr, run.stderr
            assert not {"PROOF", "CHECK", "WRITE"} & set(loader.kinds), loader.kinds


def app_in(unit):
    return unit.bytes_of("internal", ORIGINAL_APP_AT, APP_BYTES)


def rescued(run, unit):
    assert (run.returncode, run.stderr) == (0, "") and run.stdout.endswith(RESCUED), (run.stdout, run.stderr)
    assert app_in(unit) == original_app()


def refuse(loader, times=None):
    """The page LAST_STEP_PAGE takes nothing; it is good again behind so many refusals of the loader (None: never)."""
    loader.unit.set(page_fault=LAST_STEP_PAGE)
    refusals = []

    def on_reply(_name, frame, _count):
        if kind_code(frame) == wire().ERROR_KIND:
            refusals.append(frame)
            if len(refusals) == times:
                loader.unit.set(page_fault="none")
        return frame
    loader.on_reply = on_reply


def test_a_fault_of_the_last_step_is_written_again():
    """The fault: one bad erase ends the program, and the owner, whose scope would not start any more, switches it off."""
    with scope_with_the_loader_for_an_app() as (loader, unit, tmp):
        refuse(loader, 1)
        rescued(rescue(loader, tmp, [owon_file(tmp)]), unit)
        assert loader.executed["PROOF"] == 1, loader.executed


def test_three_faults_are_told_and_the_scope_stays_on():
    """The fault: the owner reads that the scope may be switched off, and it never starts again."""
    with scope_with_the_loader_for_an_app() as (loader, unit, tmp):
        refuse(loader)
        run = rescue(loader, tmp, [owon_file(tmp)])
        assert (run.returncode, run.stderr) == (1, NOT_TAKEN + STAYS_ON + ON_USB + "\n"), (run.stdout, run.stderr)
        assert run.stdout.endswith(NOT_TAKEN + STAYS_ON + ON_USB + "\nOr press Enter now: this program then writes it again.\n"), run.stdout
        assert len(loader.streams) == 6 and app_in(unit) != original_app(), len(loader.streams)
    with scope_with_the_loader_for_an_app() as (loader, unit, tmp):
        refuse(loader, 3)
        rescued(rescue(loader, tmp, [owon_file(tmp), ""]), unit)


def test_the_repeat_of_the_last_step_asks_for_no_battery_and_no_backup():
    """The fault: the scope that must not lose its power is refused for its low battery, or for a backup that its flash cannot give any more."""
    with scope_with_the_loader_for_an_app() as (loader, unit, tmp):
        file = owon_file(tmp)
        refuse(loader)
        rescue(loader, tmp, [file])
        unit.set(page_fault="none", battery_mv=3000)
        # without a file the program ends, and its last words must still keep the scope on power
        run = rescue(loader, tmp, [], folder="second")
        assert run.returncode == 1 and run.stdout.startswith(STAYS_ON.rstrip() + "\n") and run.stderr.endswith(STAYS_ON + ON_USB + "\n"), (run.stdout, run.stderr)
        # a restart would end the loader, the only program that is left
        run = subprocess.run([NODE, pinned_tool(loader.image), "--port", loader.path, "restart"], capture_output=True, text=True, timeout=120, check=False)
        assert run.returncode == 1 and STAYS_ON in run.stderr and "may be switched off" not in run.stderr and unit.end is None, run.stderr
        loader.kinds.clear()
        rescued(rescue(loader, tmp, [], "--owon-file", file, folder="second"), unit)
        assert not {"PROOF", "READ", "STATUS"} & set(loader.kinds), set(loader.kinds)
        assert not os.path.exists(os.path.join(tmp, "second"))


def test_a_stop_after_a_fault_keeps_the_scope_on():
    """The fault: Ctrl-C at the question behind three faults ends with words that do not say that nothing starts."""
    with scope_with_the_loader_for_an_app() as (loader, _unit, tmp):
        refuse(loader)
        with subprocess.Popen(command(loader, tmp, "--owon-file", owon_file(tmp)), stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              text=True) as run:
            watchdog = threading.Timer(120, run.kill)
            watchdog.start()
            asked = any(line.startswith("Or press Enter now") for line in run.stdout)
            run.send_signal(signal.SIGINT)
            told = run.stderr.read()
            watchdog.cancel()
        assert asked and (run.returncode, told) == (1, "Stopped. " + STAYS_ON + ON_USB + "\n"), told


@contextlib.contextmanager
def impatient_tool(image, *changes):
    """The tool with 4 s instead of 3 minutes for the last step: here the loader is done at once, and a lost reply never comes. `changes`:
    (text that stands in rl_rescue.js once, text instead of it)."""
    with tempfile.TemporaryDirectory() as tmp:
        tool = tool_copy(tmp, pin_of(LOADER, image), ("rl_rescue.js", "LAST_STEP_S = 180.0", "LAST_STEP_S = 4.0"))
        path = os.path.join(os.path.dirname(tool), "..", "common", "rl_rescue.js")
        for good, bad in changes:
            with open(path, encoding="utf-8") as f:
                source = f.read()
            assert source.count(good) == 1, good
            with open(path, "w", encoding="utf-8") as f:
                f.write(source.replace(good, bad))
        yield tool


def lose_replies(loader, is_lost, at_hello=lambda: None):
    """The reply to each WRITE for which `is_lost(end, total, count)` holds does not arrive, until the tool says HELLO again."""
    lost = []

    def on_reply(name, frame, count):
        if name == "HELLO" and lost:
            loader.on_reply = lambda _name, frame, _count: frame
            at_hello()
        if name == "WRITE":
            request = payload_of(loader.previous)
            _area, _flags, _start, offset, total, _crc = HEAD.unpack_from(request)
            if is_lost(offset + len(request) - HEAD.size, total, count):
                lost.append(name)
                return None
        return frame
    loader.on_reply = on_reply


def lost_last_reply(fault, *changes):
    with scope_with_the_loader_for_an_app() as (loader, unit, tmp), impatient_tool(loader.image, *changes) as tool:
        unit.set(page_fault=LAST_STEP_PAGE if fault else "none")
        lose_replies(loader, lambda end, total, _count: end == total, lambda: unit.set(page_fault="none"))
        rescued(rescue(loader, tmp, [owon_file(tmp)], tool=tool), unit)
        assert len(loader.streams) == (4 if fault else 2), len(loader.streams)


def test_after_a_lost_last_reply_a_whole_app_is_a_success():
    """The fault: a cable that is loose at the end makes a success look like a failure."""
    lost_last_reply(fault=False)


def test_after_a_lost_last_reply_an_app_that_is_not_whole_is_written_again():
    """The fault: the owner reads of a success and switches off a scope that does not start again. A tool that does not ask the flash must fail."""
    lost_last_reply(fault=True)
    try:
        lost_last_reply(True, ("if (await holdsOriginalApp(session)) return true;", "return true;"))
    except AssertionError:
        return
    raise RuntimeError("the planted fault was not seen")


def test_a_link_lost_before_the_last_step_leaves_the_loader():
    """The fault: the owner is not told that the loader is whole, or is sent on with a backup that the scope does not take any more."""
    with scope_with_the_loader_for_an_app() as (loader, unit, tmp):
        file = owon_file(tmp)
        lose_replies(loader, lambda _end, _total, count: count > 100)
        run = rescue(loader, tmp, [file])
        assert run.returncode == 1 and run.stderr.endswith(LOADER_WHOLE + "Run the same command again with a new folder.\n"), run.stderr
        unit.restart()                                 # switched off and on
        rescued(rescue(loader, tmp, [file], folder="second"), unit)


def test_a_scope_that_is_rescued_already_is_told_so():
    """The fault: the owner runs the command again, reads that it failed, and does not trust a scope that is good."""
    with scope_with_the_loader_for_an_app() as (loader, _unit, tmp):
        rescue(loader, tmp, [owon_file(tmp)])
        loader.kinds.clear()
        run = rescue(loader, tmp, [], folder="second")
        assert (run.returncode, run.stdout, run.stderr) == (0, RESCUED, ""), (run.stdout, run.stderr)
        assert not {"PROOF", "CHECK", "WRITE"} & set(loader.kinds), loader.kinds


def test_the_last_step_may_take_100_seconds():
    """The fault: a slow flash is taken for a lost link while the loader still writes. rl_rescue_engine_test.mjs, on a clock that is not real."""
    with scope_with_the_loader_for_an_app() as (loader, unit, tmp):
        app = os.path.join(tmp, "app.bin")
        with open(app, "wb") as f:
            f.write(original_app())
        common = os.path.join(os.path.dirname(pinned_tool(loader.image)), "..", "common")
        run = subprocess.run([NODE, os.path.join(HERE, "rl_rescue_engine_test.mjs"), build_program(), os.path.join(tmp, "chips"), common,
                              unit.path("internal.bin"), app], capture_output=True, text=True, timeout=120, check=False)
        assert run.returncode == 0 and run.stdout.count("ok ") == 2, run.stdout + run.stderr


def main():
    if len(sys.argv) > 1:
        print(__doc__)
        return 2
    failed = 0
    for name, case in list(globals().items()):
        if name.startswith("test_"):
            try:
                case()
                print("ok  ", name)
            except Exception as err:  # noqa: BLE001 - every case is told
                failed += 1
                print("FAIL", name, repr(err)[:1500])
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
