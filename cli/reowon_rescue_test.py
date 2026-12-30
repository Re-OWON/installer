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
import struct
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "common"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "package"))
import upp  # noqa: E402
from loader_start import START_CODE_BYTES  # noqa: E402
from loader_on_pty import NODE, ORIGINAL_APP_AT, RECORD_AT, EngineUnit, build_program, forged_crc_tail, running_image  # noqa: E402
from reowon_restore_test import RecordingLoader  # noqa: E402
from reowon_rig import LOADER, pin_of, pinned_tool, tool_copy  # noqa: E402

APP_BYTES, APP_CRC = 458684, 0x42DB5015            # rl_rescue.js ORIGINAL_APP; the bytes here are made up
APP_START = 0x6800
BOOTLOADER_BYTES = ORIGINAL_APP_AT                 # bootloader.bin of rl_report.js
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


def rescue(loader, tmp, typed, *options, tool=None):
    """`typed`: the lines of the owner."""
    command = [NODE, tool or pinned_tool(loader.image), "--port", loader.path, "rescue", os.path.join(tmp, "backup"), *options]
    return subprocess.run(command, input="".join(line + "\n" for line in typed), capture_output=True, text=True, timeout=120, check=False)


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
