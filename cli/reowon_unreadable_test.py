#!/usr/bin/env python3
"""The backup of a scope with a flash chip that the loader does not read, with the command line tool (reowon.mjs) on a pseudo terminal. The
loader is ramloader_model.py, because the ID of each chip and the use of the FPGA's lines can be set there. A fault here leaves the owner
of an unknown scope without a backup, or lets a way back write a part that was never saved.
Reads: a copy of the tool (reowon_rig.py), its serial package (`npm ci` in installer/cli/; without it the test FAILS). Writes: temporary
directories. Opens no port of a scope. Exit 0 all passed, 1 not, 2 on an argument. Run: python3 -I installer/cli/reowon_unreadable_test.py"""
import json
import os
import subprocess
import sys
import tempfile
import time
import traceback

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "common"))
import ramloader_model as M  # noqa: E402
from loader_on_pty import NODE, FrameSplitter, PtyPort, kind_code, payload_of, wire, with_payload  # noqa: E402
from reowon_rig import changed_tool, pinned_tool  # noqa: E402

ALL_FILES = {"internal.bin", "option.bin", "drive.bin", "fpga.bin"}
FPGA_AREAS = ["fpga_a", "gap", "fpga_b"]
BUSY = "The FPGA flash was not read: the FPGA was using its lines."
NO_FPGA = "does not hold the FPGA flash, which could not be read when it was taken: nothing is written."


class ModelOnPty(PtyPort):
    """The model of a loader with the chips of `unit` behind a pseudo terminal."""

    def __init__(self, unit, on_reply=None):
        super().__init__(M.MODEL_IMAGE, FrameSplitter(), on_reply)
        self.model = M.LoaderModel(unit)

    def answer(self, data):
        for frame in self.requests.feed(data):
            self.kinds.append(wire().KIND_NAMES[kind_code(frame)])
            for reply, _seconds in self.model.feed(frame):
                if not self.reply(reply):
                    return


def scope(**chips):
    """A unit with the original firmware; `chips`: jedec_drive, jedec_fpga, spi1_quiet."""
    unit = M.Unit.small("original")
    for name, value in chips.items():
        setattr(unit, name, value)
    return unit


def tool(*args, script=None):
    return subprocess.run([NODE, script or pinned_tool(M.MODEL_IMAGE), *args], capture_output=True, text=True, timeout=60, check=False)


def backup(unit, folder, on_reply=None):
    """A backup that ends well: (manifest, the text of report.txt, what the tool said, the kinds of the requests)."""
    with ModelOnPty(unit, on_reply) as loader:
        run = tool("--port", loader.path, "backup", folder)
    assert run.returncode == 0, run.stderr
    with open(os.path.join(folder, "manifest.json"), encoding="utf-8") as f:
        manifest = json.load(f)
    with open(os.path.join(folder, "report.txt"), encoding="utf-8") as f:
        report = f.read()
    stored = set(os.listdir(folder)) - {"manifest.json", "report.txt", "bootloader.bin"}
    assert stored == set(manifest["files"]), (stored, set(manifest["files"]))
    return manifest, report, run.stdout, loader.kinds


def test_a_drive_that_the_loader_does_not_read_is_left_out():
    for jedec in "ffffff", "ef4016":
        with tempfile.TemporaryDirectory() as tmp:
            manifest, report, said, _ = backup(scope(jedec_drive=bytes.fromhex(jedec)), tmp)
            assert set(manifest["files"]) == ALL_FILES - {"drive.bin"} and manifest["unreadable"] == ["drive"], manifest
            sentence = "The drive was not saved: its flash chip (ID %s) is too small or does not answer." % jedec
            assert sentence in report.splitlines() and sentence in said, (report, said)
            assert "does not know the drive flash of this scope (ID %s)" % jedec in report, report


def test_a_drive_above_8_mb_is_saved_up_to_there():
    with tempfile.TemporaryDirectory() as tmp:
        manifest, report, _, _ = backup(scope(jedec_drive=bytes.fromhex("ef4018")), tmp)
        assert set(manifest["files"]) == ALL_FILES and "Only the first 8 MB of the drive were saved." in report.splitlines(), report


def test_larger_flash_chips_are_told_and_only_they():
    larger = scope()
    larger.set_flash_kb(1024)
    processor = "This processor has 1024 KB of flash; the part above 512 KB was not saved."
    fpga = "Only the first 2 MB of the FPGA flash were saved."
    for unit, told, untold in (larger, processor, fpga), (scope(jedec_fpga=bytes.fromhex("c84016")), fpga, processor):
        with tempfile.TemporaryDirectory() as tmp:
            _, report, said, _ = backup(unit, tmp)
            assert told in report.splitlines() and told in said and untold not in report + said, (report, said)


def test_a_silent_fpga_flash_is_left_out():
    with tempfile.TemporaryDirectory() as tmp:
        manifest, report, _, kinds = backup(scope(jedec_fpga=b"\xFF" * 3), tmp)
        assert manifest["unreadable"] == FPGA_AREAS and manifest["fpga_id_read"] is True and kinds.count("HELLO") == 1, manifest
        assert "The FPGA flash was not saved: its flash chip (ID ffffff) does not answer. So nothing was written." in report, report


def test_a_busy_bus_is_asked_twice_and_told():
    with tempfile.TemporaryDirectory() as tmp:
        manifest, report, said, kinds = backup(scope(spi1_quiet=False), tmp)
        assert kinds.count("HELLO") == 2 and manifest["fpga_id_read"] is False and manifest["unreadable"] == FPGA_AREAS, manifest
        assert BUSY in report and BUSY in said and "unknown size" not in report and "FPGA image: not saved" in report, report
    unit = scope(spi1_quiet=False)

    def quiet_after_the_first(kind, frame, _count):
        unit.spi1_quiet = unit.spi1_quiet or kind == "HELLO"
        return frame
    with tempfile.TemporaryDirectory() as tmp:
        manifest, _, _, kinds = backup(unit, tmp, quiet_after_the_first)
        assert set(manifest["files"]) == ALL_FILES and manifest["fpga_id_read"] is True and kinds.count("HELLO") == 2, manifest


def test_an_older_loader_without_the_end_of_hello_gives_the_whole_backup():
    def older(kind, frame, _count):
        return with_payload(frame, payload_of(frame)[:-3]) if kind == "HELLO" else frame
    with tempfile.TemporaryDirectory() as tmp:
        manifest, _, _, kinds = backup(scope(), tmp, older)
        assert set(manifest["files"]) == ALL_FILES and manifest["unreadable"] == [] and manifest["fpga_id_read"] is True, manifest
        assert kinds.count("HELLO") == 1, kinds


def test_a_way_back_needs_the_fpga_flash_in_the_original_backup():
    with tempfile.TemporaryDirectory() as tmp:
        busy, quiet = os.path.join(tmp, "busy"), os.path.join(tmp, "quiet")
        backup(scope(spi1_quiet=False), busy)
        backup(scope(), quiet)
        with ModelOnPty(scope()) as loader:
            held = tool("--port", loader.path, "backup", busy)
        assert held.returncode == 1 and "already holds a backup of this scope as it is now" in held.stderr, held.stderr
        # a file of a broken backup in the folder is not taken for the one that is missing
        for stray in False, True:
            if stray:
                with open(os.path.join(quiet, "fpga.bin"), "rb") as good, open(os.path.join(busy, "fpga.bin"), "wb") as f:
                    f.write(good.read())
            run = tool("--port", os.path.join(tmp, "none"), "restore", busy, "--backup", quiet)
            assert run.returncode == 1 and NO_FPGA in run.stderr and run.stderr.count("\n") == 1, run.stderr
        with changed_tool("rl_restore.js", 'if (!first.files["fpga.bin"]) throw', "if (false) throw", M.MODEL_IMAGE) as script:
            run = tool("--port", os.path.join(tmp, "none"), "restore", busy, "--backup", quiet, script=script)
            assert NO_FPGA not in run.stderr, "the planted fault is not seen"
        # the present backup may go without it: the run gets as far as the port
        run = tool("--port", os.path.join(tmp, "none"), "restore", quiet, "--backup", busy)
        assert run.returncode == 1 and "two different scopes" not in run.stderr and NO_FPGA not in run.stderr and "none" in run.stderr, run.stderr


def test_the_id_of_the_fpga_flash_tells_two_scopes_apart_only_when_it_was_read_both_times():
    """The fault: the owner's own scope is called another one after a backup on a busy bus, and its way back is closed; or, the other way
    round, the backup of another scope is taken for this one's."""
    other_id = bytes.fromhex("c84016")
    for first_read in True, False:
        for then_read in True, False:
            for changed in False, True:
                case = "read %s then %s, another ID %s" % (first_read, then_read, changed)
                another = changed and first_read and then_read
                then = scope(spi1_quiet=then_read, **({"jedec_fpga": other_id} if changed else {}))
                with tempfile.TemporaryDirectory() as tmp:
                    first, present = os.path.join(tmp, "first"), os.path.join(tmp, "present")
                    backup(scope(spi1_quiet=first_read), first)
                    with ModelOnPty(then) as loader:            # the first backup against the scope
                        held = tool("--port", loader.path, "backup", first)
                    assert held.returncode == 1 and ("a backup of another scope" in held.stderr) == another, (case, held.stderr)
                    assert ("a backup of this scope as it is now" in held.stderr) != another, (case, held.stderr)
                    backup(then, present)                       # both backups against each other
                    run = tool("--port", os.path.join(tmp, "none"), "restore", first, "--backup", present)
                    assert run.returncode == 1 and ("two different scopes" in run.stderr) == another, (case, run.stderr)
                    assert (NO_FPGA in run.stderr) == (not first_read), (case, run.stderr)


def main():
    if len(sys.argv) > 1:
        print(__doc__, file=sys.stderr)
        return 2
    tests, failed = [(name, fn) for name, fn in globals().items() if name.startswith("test_")], 0
    for name, fn in tests:
        t0 = time.monotonic()
        try:
            fn()
            print("ok   %-75s %.2f s" % (name, time.monotonic() - t0))
        except Exception:  # noqa: BLE001     every case is run and told
            failed += 1
            print("FAIL %s\n%s" % (name, traceback.format_exc()))
    print("reowon_unreadable_test: %d of %d tests passed" % (len(tests) - failed, len(tests)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
