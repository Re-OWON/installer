#!/usr/bin/env python3
"""The command line tool of the RAM loader (reowon.mjs, rl_node.mjs) as a user runs it: a Node process on a pseudo terminal, behind which
the protocol and the write engine of the loader image answer (loader_on_pty.py builds and runs them), over chip files.
Reads: a copy of the tool (reowon_rig.py), its serial package (`npm ci` in cli/; without it or without node the test FAILS, it never
skips). Writes: temporary directories and the build of ramloader-host in ramloader/target. Opens no port of a scope. Exit 0 all passed, 1 not, 2 on an argument.
Run: python3 -I cli/reowon_test.py"""
import hashlib
import json
import os
import random
import re
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import traceback
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "common"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "package"))
import flashmap  # noqa: E402
from loader_start import START_CODE_BYTES  # noqa: E402
from loader_on_pty import (  # noqa: E402
    AREA_AT, CHIP_BYTES, DISPLAY_TYPE_AT, NODE, TAG_AT, TAG_BYTES, SHORT_AREAS, START_CODE_AT, TYPE_2, VERSION_AT, EngineUnit, LoaderOnPty, fpga_flash, made_up_fpga, payload_of, running_image, wire, with_payload)
from reowon_rig import (  # noqa: E402
    LOADER, changed_tool, loader_image, pin_of, pinned_tool, release, tool_copy)

NODE_SECONDS = 60
READ_ONLY_KINDS = {"HELLO", "STATUS", "IMAGE", "READ", "CRC"}


def node(*args):
    return subprocess.run([NODE, *args], capture_output=True, text=True, timeout=NODE_SECONDS, check=False)


def reowon(loader, *args, tool=None):
    return node(tool or pinned_tool(loader.image), "--port", loader.path, *args)


def stopped(loader, at, signal_number, *args, tool=None, lines=1):
    """What a run tells, on `lines` lines, that gets a signal in its request `at` (kind name, how
    many of this kind): the loader has the request and keeps the reply back. The run ends with exit
    1 and leaves no part of a request in the loader, which answers nothing after this."""
    def on_reply(kind, frame, count):
        if (kind, count) != at:
            return frame
        run.send_signal(signal_number)
        return None
    loader.on_reply = on_reply
    command = [NODE, tool or pinned_tool(loader.image), "--port", loader.path, *args]
    with subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as run:
        try:
            _, told = run.communicate(timeout=NODE_SECONDS)
        finally:
            run.kill()
    assert run.returncode == 1 and told.count("\n") == lines, (run.returncode, told)
    while select.select([loader.master], [], [], 0)[0]:
        time.sleep(0.01)
    loader.stop.set()
    loader.thread.join(5)
    assert loader.kinds.count(at[0]) == at[1] and not loader.requests.buf, (loader.kinds[-3:], len(loader.requests.buf))
    return told


def one_sentence(run, *words):
    """A failure is exit 1 and one sentence, with no stack."""
    assert run.returncode == 1 and run.stderr.count("\n") == 1 and run.stderr.endswith(".\n"), (run.returncode, run.stderr)
    for word in words:
        assert word in run.stderr, run.stderr


# Runs in Node, through the port of the tool: a HELLO, then a READ of the end of the area `drive`
# as HELLO names it.
READ_THE_END_JS = """
const [dir, path] = process.argv.slice(1);
const {NodeSerialPort, serialBinding} = await import(dir + "/rl_node.mjs");
const {default: S} = await import(dir + "/../common/rl_session.js");
const port = new NodeSerialPort(await serialBinding(), path);
await port.reopen();
const session = new S.Session(port, port);
await session.connect();
const {code, length} = session.hello.row("drive"), payload = new DataView(new ArrayBuffer(9));
payload.setUint8(0, code); payload.setUint32(1, length - 16, true); payload.setUint32(5, 16, true);
console.log(JSON.stringify([length, Array.from(await session.ask("READ", new Uint8Array(payload.buffer)))]));
await port.close();
"""


def test_the_loader_on_the_terminal_is_the_engine_over_the_chip_files():
    for layout in "ours", "original":
        unit = EngineUnit(layout)
        with LoaderOnPty(unit, lambda kind, frame, count: None if (kind, count) == ("HELLO", 1) else frame) as loader:
            run = node("--input-type=module", "-e", READ_THE_END_JS, HERE, loader.path)
            assert run.returncode == 0, run.stderr
            length, data = json.loads(run.stdout)
            assert length == SHORT_AREAS["drive"] and bytes(data) == unit.bytes_of("drive", length - 16, 16), (length, data)
            # the second HELLO is a repeat: the loader answers it from its copy
            assert loader.kinds == ["HELLO", "HELLO", "READ"] and loader.executed == {"HELLO": 1, "READ": 1}, (loader.kinds, loader.executed)
            for name, (_, start, _, _) in loader.areas.items():
                chip, base = AREA_AT[name]
                assert chip == "option.bin" or start == base + (flashmap.FLASH_BASE if chip == "internal.bin" else 0), (name, start)
            assert unit.layout() == layout and unit.changes == [] and unit.unfinished == set(), (unit.layout(), unit.changes, unit.unfinished)


def test_a_program_that_fails_is_told_and_not_waited_for():
    unit = EngineUnit()
    with open(unit.path("option.bin"), "ab") as f:
        f.write(b"x")
    t0 = time.monotonic()
    try:
        unit.start()
    except AssertionError as err:
        assert "option.bin: 49 bytes, not 48" in str(err) and time.monotonic() - t0 < 5, err
    else:
        raise AssertionError("a chip file of a wrong size is not seen")
    finally:
        unit.close()


def test_status_tells_what_the_loader_says():
    unit = EngineUnit()
    with LoaderOnPty(unit) as loader:
        run = reowon(loader, "status")
        assert run.returncode == 0, run.stderr
        assert "battery %d mV, chip id %08x" % (unit.battery_mv, unit.chip_id) in run.stdout, run.stdout
        assert "%d bytes, header CRC-32 %08x" % running_image()[:2] in run.stdout, run.stdout
        rows = {m[1]: (int(m[2], 16), int(m[3]), int(m[4])) for m in re.finditer(r"^  (\w+) +start 0x(\w+) length +(\d+) unit +(\d+) access \d$",
                                                                                run.stdout, re.M)}
        assert rows == {name: area[1:] for name, area in loader.areas.items()} and set(rows) == set(wire().AREAS), rows
        assert set(loader.kinds) == {"HELLO", "STATUS", "IMAGE", "CRC", "READ"}, loader.kinds
        assert "whole Re:OWON firmware, and the scope may be switched off. 'reowon.mjs restart' starts it" in run.stdout.splitlines()[-1], run.stdout


def test_the_backup_holds_the_chips_and_its_manifest_describes_them():
    unit = EngineUnit()
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        ours = os.path.join(tmp, "new", "ours")
        run = reowon(loader, "backup", ours)
        assert run.returncode == 0, run.stderr
        with open(os.path.join(ours, "manifest.json"), encoding="utf-8") as f:
            record = json.load(f)
        assert re.fullmatch(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\+00:00", record["date"]), record["date"]
        head = [loader.hello[name] for name in ("chip_id", "jedec_drive", "jedec_fpga", "loader_version", "protocol")]
        assert head[0] == "%08x" % unit.chip_id and list(record.items())[:6] == list(zip(
            ("chip_id", "jedec_drive", "jedec_fpga", "fpga_id_read", "loader_version", "protocol"), [*head[:3], True, *head[3:]])), record
        assert list(record)[6:] == ["date", "files", "areas", "unreadable"] and record["unreadable"] == [], list(record)
        assert record["areas"] == {name: dict(zip(("access", "start", "length", "unit_bytes"), area)) for name, area in loader.areas.items()}
        assert sorted(os.listdir(ours)) == sorted(["manifest.json", *record["files"]]) == sorted(["manifest.json", *CHIP_BYTES])
        for name, areas in {"internal.bin": ["internal"], "option.bin": ["opt"], "drive.bin": ["drive"], "fpga.bin": ["fpga_a", "gap", "fpga_b"]}.items():
            parts, want = [], b""
            for area in areas:
                data = unit.bytes_of(area, 0, loader.areas[area][2])
                parts.append({"area": area, "offset": len(want), "length": len(data), "crc32": "%08x" % zlib.crc32(data)})
                want += data
            with open(os.path.join(ours, name), "rb") as f:
                assert f.read() == want, name
            assert record["files"][name] == {"length": len(want), "crc32": "%08x" % zlib.crc32(want), "sha256": hashlib.sha256(want).hexdigest(),
                                             "parts": parts}, (name, record["files"][name])
        assert set(loader.kinds) <= READ_ONLY_KINDS and unit.changes == [], (set(loader.kinds), unit.changes)
        one_sentence(reowon(loader, "backup", ours), "already holds a backup")


def test_a_lost_reply_is_asked_for_again():
    with LoaderOnPty(EngineUnit(), lambda _kind, frame, count: None if count == 1 else frame) as loader:
        run = reowon(loader, "status")
        assert run.returncode == 0, run.stderr
        assert loader.kinds[:6] == ["HELLO", "HELLO", "STATUS", "STATUS", "IMAGE", "IMAGE"], loader.kinds


def test_a_wrong_byte_leaves_no_manifest():
    def damage(kind, frame, count):
        if kind != "READ" or count != 5:
            return frame
        payload = payload_of(frame)
        return with_payload(frame, bytes([payload[0] ^ 1]) + payload[1:])
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit(), damage) as loader:
        one_sentence(reowon(loader, "backup", tmp), "internal.bin is not trusted")
        assert not os.path.exists(os.path.join(tmp, "manifest.json"))


def test_the_port_of_an_unplugged_loader_is_not_the_next_one():
    gone = LoaderOnPty(EngineUnit())
    gone.unplug()
    with LoaderOnPty(EngineUnit()) as other:
        assert os.path.exists(other.path) and not os.path.exists(gone.path)


def test_a_unit_that_leaves_the_bus_ends_the_command():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit(), lambda kind, frame, count: b"" if (kind, count) == ("READ", 700)
                                                         else frame) as loader:
        t0 = time.monotonic()
        one_sentence(reowon(loader, "backup", tmp), "serial port")
        assert time.monotonic() - t0 < 10
        assert "manifest.json" not in os.listdir(tmp)
    # Before the confirmation of the bootloader the message stands alone, behind it the last resort
    # follows. Without the time per unit of flash and the one of the reply the tool waits 3 s for
    # the write.
    last = "If 'status' gets no answer twice, with the USB cable plugged in again: INSTALL.md, \"When something is cut\".\n"
    with changed_tool("rl_wire.js", "UNIT_TRIES: 5, COMMIT_REPLY_S: 10.2", "UNIT_TRIES: 0, COMMIT_REPLY_S: 0.0", running_image()) as tool:
        for kind, sentence, told_last in (("BOOT", "serial port", ""), ("COMMIT", "did not answer after the confirmation", last)):
            with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
                (upp, _), backup = release(tmp), new_backup(loader, tmp)
                loader.on_reply = lambda name, frame, count, kind=kind: b"" if name == kind else frame
                run = reowon(loader, "install", upp, "--backup", backup, tool=tool)
                first, rest = run.stderr.split("\n", 1)
                assert (run.returncode, rest) == (1, told_last) and sentence in first, (kind, run.returncode, run.stderr)


# Runs in Node with the port path: every writing request through the tool's own port, then the
# answers of loaderPath.
NO_WRITE_JS = """
const [dir, path] = process.argv.slice(1);
const {NodeSerialPort, serialBinding, loaderPath} = await import(dir + "/rl_node.mjs");
const {default: RL} = await import(dir + "/../common/rl_wire.js"), {default: S} = await import(dir + "/../common/rl_session.js");
const port = new NodeSerialPort(await serialBinding(), path), out = {};
await port.reopen();
const session = new S.Session(port, port);
await session.connect();
for (const kind of RL.WRITE_KINDS) {
  try { await session.ask(kind, new Uint8Array(30)); out[kind] = "sent"; } catch (err) { out[kind] = err.constructor.name; }
}
await port.close();
const row = (path, vendorId, productId) => ({path, vendorId, productId});
const pick = (...rows) => { try { return loaderPath(rows); } catch (err) { return err.message; } };
const other = [row("/dev/a"), row("/dev/b", "5345", "1237")];
console.log(JSON.stringify({kinds: out, one: pick(...other, row("/dev/c", "5345", "1236")), none: pick(...other),
  two: pick(row("/dev/c", "5345", "1236"), row("/dev/d", "5345", "1236"))}));
"""


def test_no_writing_request_leaves_the_tool_and_the_loader_is_found_by_its_id():
    with LoaderOnPty(EngineUnit()) as loader:
        run = node("--input-type=module", "-e", NO_WRITE_JS, HERE, loader.path)
        assert run.returncode == 0, run.stderr
        got = json.loads(run.stdout)
        assert got["kinds"] == {kind: "NotPinned" for kind in wire().WRITE_KINDS}, got
        assert loader.kinds == ["HELLO"], loader.kinds
        assert got["one"] == "/dev/c" and got["none"].startswith("No serial port") and got["two"].startswith("More than one"), got


def test_restart_starts_a_whole_app_and_no_other():
    """A restart without a whole app leaves the user with a dark scope and no loader."""
    with LoaderOnPty(EngineUnit()) as loader:
        run = reowon(loader, "restart")
        assert run.returncode == 0 and "The scope was restarted." in run.stdout, (run.returncode, run.stderr)
        assert loader.kinds[-1] == "RESET" and not set(loader.kinds) & set(wire().WRITE_KINDS), loader.kinds
    with LoaderOnPty(EngineUnit()) as loader:
        loader.on_reply = lambda kind, frame, _count: b"" if kind == "RESET" else frame
        run = reowon(loader, "restart")
        assert (run.returncode, run.stdout.endswith(NO_ANSWER.removeprefix("Everything is written and checked. "))) == (0, True), (run.stdout, run.stderr)
    unit = EngineUnit()
    unit.put("app", 0, b"\xFF" * 4096)
    with LoaderOnPty(unit) as loader:
        one_sentence(reowon(loader, "restart"), "The scope was not restarted, because the app in it is missing or not whole")
        assert "RESET" not in loader.kinds, loader.kinds


def test_the_record_holds_the_steps_and_the_end_and_is_not_written_over():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        where = os.path.join(tmp, "new", "record")
        run = reowon(loader, "--record", where, "backup", os.path.join(tmp, "ours"))
        assert run.returncode == 0, run.stderr
        with open(os.path.join(where, "steps.json"), encoding="utf-8") as f:
            record = json.load(f)
        assert record["exit"] == 0 and record["told"] in run.stdout and "backup" in record["command"], record
        assert set(record["hello"]["areas"]) == set(loader.areas) and record["steps"], record
        asked = len(loader.kinds)
        one_sentence(reowon(loader, "--record", where, "status"), "is there already")
        assert len(loader.kinds) == asked, loader.kinds[asked:]


def test_a_wrong_command_line_opens_nothing():
    install = ["install", "f", "--backup", "b"]
    for args in ([], ["write"], ["status", "x"], ["backup"], ["backup", "a", "b"], ["--port", "", "status"], ["toString"], ["install"],
                 ["install", "a", "b", "--backup", "c"], [*install, "--drive", ""], ["backup", "a", "--unfreeze"],
                 ["restore", "a", "--backup", "b", "--drive", "c"], ["restore", "a", "--backup", "b", "--pin", "p"],
                 ["update"], ["update", "f", "--backup", "b"], *([*install, "--" + gone, "x"] for gone in ("pin", "upp", "boot", "app", "fpga-a")),
                 ["start"], ["start", "a", "b"], ["start", "a", "--pin", "p"], ["status", "--dry"]):
        run = node(pinned_tool(running_image()), *args)
        assert run.returncode == 2 and run.stderr.startswith("usage: reowon.mjs"), (args, run.returncode, run.stderr)
    one_sentence(node(pinned_tool(running_image()), "--port", "/nonexistent/port", "status"), "cannot be opened")
    one_sentence(node(pinned_tool(running_image()), "start", "/nonexistent/REOWON.UPP"), "cannot be read")


def test_help_prints_the_usage_and_ends_well():
    for args in (["--help"], ["install", "--help"]):
        run = node(pinned_tool(running_image()), *args)
        assert (run.returncode, run.stderr) == (0, "") and run.stdout.startswith("usage: reowon.mjs"), (args, run.returncode, run.stderr)
        for command in ("start FILE [--backup DIR] [--console PATH] [--dry]", "status ", "backup DIR",
                        "install FILE --backup DIR [--drive FILE] [--fpga-b FILE --unfreeze]", "restore ORIGINAL_DIR --backup DIR"):
            assert "\n  " + command in run.stdout, (command, run.stdout)


def extra_files(tmp):
    """option -> path of a good file of its own for the area."""
    paths = {}
    for name, content in (("fpga-b", made_up_fpga(3000, 34)), ("drive", random.Random(35).randbytes(5000))):
        paths[name] = os.path.join(tmp, name + ".bin")
        with open(paths[name], "wb") as f:
            f.write(content)
    return paths


def new_backup(loader, tmp, tool=None):
    directory = tempfile.mkdtemp(prefix="backup.", dir=tmp)
    run = reowon(loader, "backup", directory, tool=tool)
    assert run.returncode == 0, run.stderr
    return directory


def holds(unit, parts):
    for area, data in parts.items():
        assert unit.bytes_of(area, 0, len(data)) == data, area


REST = [("WRITE", "app"), ("WRITE", "fpga_b"), ("WRITE", "fpga_a")]
SWITCHED_OFF = ("Everything is written and checked. The scope has switched itself off. Press the power key: the new FPGA image is loaded "
                "only at power-on.\nIf the screen still shows RESTORE MODE, switch the scope off and on.\n")
NEW_IMAGE = ("Everything is written and checked. The scope restarts and loads the new FPGA image itself. If the screen stays dark or still shows "
             "RESTORE MODE, switch the scope off and on.\n")
NO_ANSWER = ("Everything is written and checked. The link to the scope ended before its last answer. If the scope does not show its normal picture, "
             "switch it off and on.\n")
ALREADY_THERE = "The bootloader of this file is already in the scope (CRC-32 %08x): it is not written again.\n"


def test_install_on_the_original_firmware_writes_bootloader_app_and_both_slots_out_of_one_file():
    unit = EngineUnit("original")
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        (upp, parts), backup = release(tmp), new_backup(loader, tmp)
        run = reowon(loader, "install", upp, "--backup", backup)
        assert run.returncode == 0 and run.stderr == "", run.stderr
        assert loader.order == [("BOOT", "boot"), *REST, ("OFF", "")], loader.order
        assert [loader.executed[kind] for kind in ("PROOF", "COMMIT", "OFF", "RESET")] == [1, 1, 1, 0] and unit.layout() == "ours"
        holds(unit, parts)
        assert run.stdout.count("Wrote ") == 4 and run.stdout.endswith(SWITCHED_OFF) and "undefined" not in run.stdout, run.stdout
        assert "do not switch the scope off" in run.stdout, run.stdout


def install_on_a_display_of_type_2(tool=None):
    """The fault: an install on a scope whose display was never tried, which may leave it with a dark or wrong screen and nobody asked."""
    unit, kind = EngineUnit("original"), "Display kind of this scope: type 2.\n"
    unit.put("cal", DISPLAY_TYPE_AT, TYPE_2)
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        (upp, parts), backup = release(tmp), new_backup(loader, tmp)
        asked = len(loader.kinds)
        for dry in [], ["--dry"]:
            run = reowon(loader, "install", upp, "--backup", backup, *dry, tool=tool)
            one_sentence(run, "This display kind has not been tested on a real scope yet: nothing was written.", "--untested-display")
            assert run.stdout == kind and len(loader.kinds) == asked, (run.stdout, loader.kinds[asked:])
        go_on = ["install", upp, "--backup", backup, "--untested-display"]
        run = reowon(loader, *go_on, "--dry", tool=tool)
        assert (run.returncode, run.stderr) == (0, "") and run.stdout.startswith(kind) and len(loader.kinds) == asked, (run.stdout, run.stderr)
        run = reowon(loader, *go_on, tool=tool)
        assert (run.returncode, run.stderr) == (0, "") and run.stdout.startswith(kind) and run.stdout.endswith(SWITCHED_OFF), (run.stdout, run.stderr)
        holds(unit, parts)


def test_install_stops_on_a_display_that_is_not_tested_until_it_is_told_to_go_on():
    install_on_a_display_of_type_2()


def test_install_stops_on_another_model_that_holds_only_the_loader():
    """The fault: behind the update by our Scope.upp no firmware tells the model any more, and the install goes onto another scope."""
    unit = EngineUnit("original")
    unit.put("internal", START_CODE_AT + flashmap.PAGE_BYTES + START_CODE_BYTES, b"RLD\xD2")        # ramloader/src/image_header.rs MAGIC
    unit.put("cal", TAG_AT, b"HDS999S_LS".ljust(TAG_BYTES, b"\0"))
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        (upp, _), backup = release(tmp), new_backup(loader, tmp)
        asked = len(loader.kinds)
        for dry in [], ["--dry"]:
            run = reowon(loader, "install", upp, "--backup", backup, *dry)
            one_sentence(run, OTHER_BOARD % "HDS999S_LS" + " The scope holds only the loader now.")
            assert run.stdout == "" and len(loader.kinds) == asked, (run.stdout, loader.kinds[asked:])


NO_TAG = "This scope does not name its model tag, so its board is not known: nothing was written."
OTHER_BOARD = "There is no Re:OWON image for the board of the %s: nothing was written. You can send us report.txt: see INSTALL.md."


def flash_of(unit):
    """Every chip file of the unit."""
    return {name: open(unit.path(name), "rb").read() for name in CHIP_BYTES}


def install_on_another_board(tool=None):
    """The fault: our FPGA image on a scope with another board, which drives pins of that board from the next power-on. The scope
    of the made-up tag HDS999_LS or HDS999S_LS has such a board; a scope without a tag cannot be told. The release file holds the product
    image and the restore image; --fpga-b gives a restore image of the user's own."""
    for tag, sentence in (b"HDS999_LS", OTHER_BOARD % "HDS999_LS"), (b"HDS999S_LS", OTHER_BOARD % "HDS999S_LS"), (b"", NO_TAG):
        unit = EngineUnit()
        unit.put("cal", TAG_AT, tag.ljust(TAG_BYTES, b"\0"))
        with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
            (upp, _), backup = release(tmp), new_backup(loader, tmp)
            own = os.path.join(tmp, "restore.bin")
            with open(own, "wb") as f:
                f.write(made_up_fpga(20000, 31))
            asked, before = len(loader.kinds), flash_of(unit)
            for more in [], ["--dry"], ["--fpga-b", own, "--unfreeze"]:
                run = reowon(loader, "install", upp, "--backup", backup, *more, tool=tool)
                assert (run.returncode, run.stderr, run.stdout) == (1, sentence + "\n", ""), (run.returncode, run.stderr, run.stdout)
                assert len(loader.kinds) == asked and flash_of(unit) == before, loader.kinds[asked:]


def test_install_writes_nothing_to_a_scope_with_the_tag_of_another_board_or_with_none():
    install_on_another_board()


def test_the_board_case_sees_an_install_that_does_not_stop():
    with changed_tool("reowon.mjs", "if (stop) throw new RLWire.Failure(stop);", "", running_image()) as tool:
        try:
            install_on_another_board(tool)
        except AssertionError as err:
            assert str(err).startswith("(0, "), err
            return
    raise AssertionError("not seen: an install on a scope of another board that does not stop")


def install_on_an_unknown_image(tool=None):
    """The fault: our FPGA image on a scope with another original image than the one it was checked against, which may have another board."""
    for display, flags in (b"", ["--unknown-original-image"]), (TYPE_2, ["--untested-display", "--unknown-original-image"]):
        unit = EngineUnit("original")
        unit.put("fpga_a", 5000, bytes([unit.bytes_of("fpga_a", 5000, 1)[0] ^ 1]))
        unit.put("cal", DISPLAY_TYPE_AT, display)
        with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
            (upp, parts), backup = release(tmp), new_backup(loader, tmp)
            crc = "%08X" % zlib.crc32(unit.bytes_of("fpga_a", 0, 742437))                                  # rl_report.js FPGA_IMAGE_BYTES
            image = "This installer does not know the original FPGA image of this scope (CRC-32 %s), so the scope may have another board" % crc
            with open(os.path.join(backup, "report.txt"), encoding="utf-8") as f:
                assert "An install stops once and asks first: " + image in f.read()
            asked, before = len(loader.kinds), flash_of(unit)
            run = reowon(loader, "install", upp, "--backup", backup, tool=tool)
            one_sentence(run, image, ": nothing was written.", "again with %s." % " ".join(flags), *["This display kind has not been tested"] * (len(flags) - 1))
            assert len(loader.kinds) == asked and flash_of(unit) == before, loader.kinds[asked:]
            run = reowon(loader, "install", upp, "--backup", backup, *flags, tool=tool)
            assert (run.returncode, run.stderr) == (0, ""), run.stderr
            holds(unit, parts)


def test_install_stops_on_an_unknown_original_image_until_it_is_told_to_go_on():
    install_on_an_unknown_image()


# board -> its release file in a sentence for the user
RELEASE_OF = {"hds307s": "the release file for the HDS307S, HDS272S, HDS272, HDS242S or HDS242 (reowon-hds307s-update-….upp)",
              "hds2102_ls": "the release file for the HDS2102S, HDS2102 or HDS310S (reowon-hds2102_ls-update-….upp)",
              "hds2202_ls": "the release file for the HDS2202S, HDS2202 or HDS3202S (reowon-hds2202_ls-update-….upp)"}
BOARD_CASES = [   # the tag and the version of the scope, the board of the release file, whether --fpga-b gives an image, the answer (None: it goes on)
    (b"HDS2102S_LS", b"V4.7.1", "hds2102_ls", False, None),
    (b"HDS2102S_LS", b"V3.0.1", "hds2102_ls", False,
     "This scope came with the original firmware V3.0.1, and Re:OWON is made only for the board with V4: nothing was written."),
    (b"HDS2102S_LS", b"V4.7.1", "hds307s", False,
     "This scope has the model tag HDS2102S_LS, and the release file is for another board: nothing was written. Use %s." % RELEASE_OF["hds2102_ls"]),
    (b"HDS2102S_LS", b"V4.7.1", "hds2102_ls", True, "A file of your own does not say which board it is for: nothing was written. "
     "Use only the release file on a scope with the model tag HDS2102S_LS."),
    (b"HDS272SE_1", b"V8.8.2", "hds2102_ls", False,
     "This scope has the model tag HDS272SE_1, and the release file is for another board: nothing was written. Use %s." % RELEASE_OF["hds307s"]),
    (b"HDS272SE_1", b"V8.8.2", "hds307s", True, None),
    (b"HDS272SE_1", b"V8.8.2", "parallel", True, None),       # a release file of 0.1.2
    (b"HDS272SE_1", b"", "hds307s", False,
     "This scope does not name the version of its original firmware, so its board is not known: nothing was written."),
]


def test_an_image_goes_only_to_the_board_it_is_for():
    """The fault: the release file of one board or a restore image of the user's own goes onto a scope with another one, also onto one that has
    the same tag and another first number of the version."""
    for tag, version, board, own_image, sentence in BOARD_CASES:
        unit = EngineUnit()
        for at, text in (TAG_AT, tag), (VERSION_AT, version):
            unit.put("cal", at, text.ljust(TAG_BYTES, b"\0"))
        with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
            (upp, _), backup, own = release(tmp, board=board), new_backup(loader, tmp), os.path.join(tmp, "restore.bin")
            with open(own, "wb") as f:
                f.write(made_up_fpga(20000, 31))
            more, asked = ["--fpga-b", own, "--unfreeze"] if own_image else [], len(loader.kinds)
            if sentence is None:
                run = reowon(loader, "install", upp, "--backup", backup, *more, "--dry")
                assert run.returncode == 0, (tag, version, board, run.stderr)
                continue
            run = reowon(loader, "install", upp, "--backup", backup, *more)
            assert (run.returncode, run.stderr, len(loader.kinds)) == (1, sentence + "\n", asked), (tag, version, board, run.stderr)


# the file for the HDS307S and the one for the HDS2102S as a release calls them, the word for the board of the first, and what of the second name the user is told
RELEASES = [("REOWON-HDS307S-HDS272-HDS242.UPP", "REOWON-HDS2102-HDS310S.UPP", "parallel", ("HDS2102", "HDS310S")),                    # 0.1.2
            ("reowon-hds307s-update-0.1.3-6f3a1b2c4.upp", "reowon-hds2102_ls-update-0.1.3-6f3a1b2c4.upp", "hds307s", ("reowon-hds2102_ls-update-",))]


def test_a_release_with_the_old_names_and_one_with_the_new_install_and_a_wrong_file_is_told_by_the_name_of_its_release():
    """The fault: the owner of an HDS2102S who took the wrong file reads a name that his release does not have."""
    for first, second, word, told in RELEASES:
        for tag, version, own in ((b"HDS272SE_1", b"V8.8.2", True), (b"HDS2102S_LS", b"V4.7.1", False)):
            unit = EngineUnit()
            for at, text in (TAG_AT, tag), (VERSION_AT, version):
                unit.put("cal", at, text.ljust(TAG_BYTES, b"\0"))
            with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
                backup = new_backup(loader, tmp)
                run = reowon(loader, "install", release(tmp, first, board=word)[0], "--backup", backup, "--dry")
                assert run.returncode == (0 if own else 1), (first, tag, run.stderr)
                if not own:
                    one_sentence(run, "the release file is for another board", *told)
                    run = reowon(loader, "install", release(tmp, second, board="hds2102_ls")[0], "--backup", backup, "--dry")
                    assert run.returncode == 0, (second, run.stderr)


def original_scope(tag, version, crc):
    """A scope with its original firmware: the model tag, the version of the firmware, the CRC-32 of its original FPGA image."""
    unit = EngineUnit("original")
    unit.put("fpga_a", 0, fpga_flash("original", crc))
    for at, text in (TAG_AT, tag), (VERSION_AT, version):
        unit.put("cal", at, text.ljust(TAG_BYTES, b"\0"))
    return unit


# board -> the tags of its scopes (of `hds307s` the one of the HDS307S), the version and the CRC-32 of the FPGA image of its original firmware
ORIGINAL_SCOPES = {"hds307s": ((b"HDS272SE_1",), b"V8.8.2", 0x62732C27),
                   "hds2102_ls": ((b"HDS2102S_LS", b"HDS2102_LS", b"HDS2102SE_LS"), b"V4.7.1", 0x6B9C037A),
                   "hds2202_ls": ((b"HDS2202S_LS", b"HDS2202_LS", b"HDS2202SE_LS"), b"V2.5.1", 0x1A8279E0)}


def test_each_board_knows_its_own_original_image_only():
    """The fault: the original image of another board passes, or that of the own board is asked about."""
    for board, (tags, version, _) in ORIGINAL_SCOPES.items():
        for of_board, (_, _, crc) in ORIGINAL_SCOPES.items():
            with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(original_scope(tags[0], version, crc)) as loader:
                (upp, _), backup = release(tmp, board=board), new_backup(loader, tmp)
                run = reowon(loader, "install", upp, "--backup", backup, "--dry")
                assert (run.returncode, f"(CRC-32 {crc:08X})" in run.stderr) == ((0, False) if of_board == board else (1, True)), (board, of_board, run.stderr)


def test_each_release_file_installs_on_every_model_of_its_board_and_on_no_other():
    """The fault: a scope gets the image of another board, or the owner of a model is turned away from the file of its own or asked something more."""
    for own, (tags, version, crc) in ORIGINAL_SCOPES.items():
        for tag in tags:
            unit = original_scope(tag, version, crc)
            with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
                backup, before = new_backup(loader, tmp), flash_of(unit)
                for board in ORIGINAL_SCOPES:
                    if board != own:
                        upp, _ = release(tmp, board=board)
                        run = reowon(loader, "install", upp, "--backup", backup)
                        one_sentence(run, "This scope has the model tag %s, and the release file is for another board: nothing was written. Use %s."
                                     % (tag.decode(), RELEASE_OF[own]))
                        assert flash_of(unit) == before, (tag, board)
                upp, parts = release(tmp, board=own)
                run = reowon(loader, "install", upp, "--backup", backup)
                assert (run.returncode, run.stderr) == (0, "") and run.stdout.endswith(SWITCHED_OFF), (tag, run.stdout, run.stderr)
                holds(unit, parts)


def test_the_display_case_sees_an_install_that_does_not_stop():
    with changed_tool("reowon.mjs", "if (open.length)", "if (false)", running_image()) as tool:
        try:
            install_on_a_display_of_type_2(tool)
        except AssertionError as err:
            assert str(err).startswith("(0, "), err
            return
    raise AssertionError("not seen: an install on an untested display that does not stop")


def installed_again(loader, tmp, tool=None, first=False):
    """The install of the release file with a new backup on a unit with our layout, which must end well; gives what it told and what the
    loader wrote. `first`: it finishes a first install, so the scope is switched off."""
    (upp, parts), backup = release(tmp), new_backup(loader, tmp, tool)
    run = reowon(loader, "install", upp, "--backup", backup, tool=tool)
    assert (run.returncode, run.stderr) == (0, ""), (run.returncode, run.stderr)
    assert run.stdout.endswith(SWITCHED_OFF if first else NEW_IMAGE) and "undefined" not in run.stdout, run.stdout
    holds(loader.unit, parts)
    assert (loader.kinds.count("OFF"), loader.kinds.count("RESET")) == ((1, 0) if first else (0, 1)) and not loader.unit.unfinished, loader.kinds
    return run.stdout, loader.order


def not_written_again(told, log, parts):
    assert log[:-1] == REST and log[-1][0] in ("OFF", "RESET"), log                 # installed_again judges which of the two
    assert told.count(ALREADY_THERE % zlib.crc32(parts["boot"])) == 1 and "to the bootloader" not in told, told


def test_install_with_the_bootloader_of_the_scope_writes_only_the_app_and_both_slots():
    unit = EngineUnit()
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        _, parts = release(tmp)
        unit.put("boot", 0, parts["boot"])
        not_written_again(*installed_again(loader, tmp), parts)
        assert not {"BOOT", "COMMIT"} & set(loader.kinds), set(loader.kinds)


# Runs in Node: an update of the files `area=path` through the tool's own port, with the backup
# in `folder` as proof. The tool itself always has the bootloader in its plan.
UPDATE_JS = """
const [dir, path, folder, ...files] = process.argv.slice(1);
const {NodeSerialPort, DiskFolder, fileBytes, readPin, serialBinding} = await import(dir + "/rl_node.mjs");
const {default: S} = await import(dir + "/../common/rl_session.js");
const port = new NodeSerialPort(await serialBinding(), path, await readPin()), session = new S.Session(port, port);
await port.reopen();
await session.connect();
await session.prove(await S.verifyBackup(await new DiskFolder(folder).readAll(), session.hello, folder));
const named = await Promise.all(files.map(async (file) => { const [area, name] = file.split("="); return {area, name, blob: await fileBytes(name)}; }));
const {written, end, missing} = await session.update(session.planUpdate(named));
console.log(JSON.stringify([written.map((item) => item.area), end, missing]));
await port.close();
"""


def updated(unit, *areas):
    """What Session.update answers for the files of these areas, and what the loader wrote."""
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        (_, parts), paths, backup = release(tmp), extra_files(tmp), new_backup(loader, tmp)
        for area in areas:
            if area in parts:
                paths[area] = os.path.join(tmp, area + ".bin")
                with open(paths[area], "wb") as f:
                    f.write(parts[area])
        run = node("--input-type=module", "-e", UPDATE_JS, os.path.dirname(pinned_tool(loader.image)), loader.path, backup,
                   *(area + "=" + paths[area] for area in areas))
        assert run.returncode == 0, run.stderr
        return json.loads(run.stdout), loader.order


def test_an_update_restarts_the_scope_and_tells_a_new_fpga_image():
    assert updated(EngineUnit(), "app", "fpga_a") == ([["app", "fpga_a"], "restarted, new FPGA image", None],
                                                      [("WRITE", "app"), ("WRITE", "fpga_a"), ("RESET", "")])
    assert updated(EngineUnit(), "app") == ([["app"], "restarted", None], [("WRITE", "app"), ("RESET", "")])


def test_an_update_with_the_bootloader_ends_once():
    assert updated(EngineUnit(), "boot", "app", "fpga_a") == ([["boot", "app", "fpga_a"], "restarted, new FPGA image", None],
                                                              [("BOOT", "boot"), ("WRITE", "app"), ("WRITE", "fpga_a"), ("RESET", "")])


def test_app_missing_no_restart():
    unit = EngineUnit()
    unit.put("app", 0, b"\xFF" * 4096)
    assert updated(unit, "drive") == ([["drive"], None, "app"], [("WRITE", "drive")])

    # the tool: the app it wrote reads back without its record
    def no_record(kind, frame, _count):
        if kind != "READ":
            return frame
        return with_payload(frame, bytes(len(payload_of(frame))))
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        (upp, _), backup = release(tmp), new_backup(loader, tmp)
        loader.on_reply = no_record
        run = reowon(loader, "install", upp, "--backup", backup)
        one_sentence(run, "All files are written, but the scope was not restarted, because the app in it is missing or not whole: "
                     "the scope may be switched off (it then starts the Re:OWON bootloader, which finds no app and waits in rescue mode). "
                     "Take a new backup into another folder and run the same command again with it.")
        assert run.stdout.count("Wrote ") == 4 and "RESET" not in loader.kinds, (run.stdout, loader.kinds[-5:])


def test_an_install_without_an_answer_to_the_restart_does_not_say_that_the_scope_restarted():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        (upp, _), backup = release(tmp), new_backup(loader, tmp)
        loader.on_reply = lambda kind, frame, _count: b"" if kind == "RESET" else frame
        run = reowon(loader, "install", upp, "--backup", backup)
        assert (run.returncode, run.stderr) == (0, "") and run.stdout.endswith(NO_ANSWER), (run.returncode, run.stdout, run.stderr)


def install_over_one_other_byte(tool=None):
    unit = EngineUnit()
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        _, parts = release(tmp)
        unit.put("boot", 0, parts["boot"][:-1] + bytes([parts["boot"][-1] ^ 1]))
        told, log = installed_again(loader, tmp, tool)
        assert log == [("BOOT", "boot"), *REST, ("RESET", "")], log
        assert "to the bootloader" in told and "already" not in told and loader.kinds.count("COMMIT") == 1, told
        assert told.count("The loader writes the bootloader (at most 171 s): do not switch the scope off.\n") == 1, told


def test_a_bootloader_that_differs_in_one_byte_is_written():
    install_over_one_other_byte()


def test_install_with_a_drive_image_and_the_switch_of_slot_b():
    unit = EngineUnit()
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        (upp, parts), extra, backup = release(tmp), extra_files(tmp), new_backup(loader, tmp)
        args = ["install", upp, "--backup", backup, "--drive", extra["drive"], "--fpga-b", extra["fpga-b"]]
        one_sentence(reowon(loader, *args), "frozen fallback", "switch")
        assert not set(loader.kinds) & set(wire().WRITE_KINDS) and loader.unit.changes == [], (set(loader.kinds), loader.unit.changes)
        run = reowon(loader, *args, "--unfreeze")
        assert run.returncode == 0 and run.stdout.count("Wrote ") == 5, (run.stdout, run.stderr)
        for name, path in extra.items():
            with open(path, "rb") as f:
                parts[name.replace("-", "_")] = f.read()
        holds(unit, parts)
        # the install changed the internal flash: the backup is not a fresh one any more, and the
        # loader takes it for no proof
        unit.restart()
        changes = len(unit.changes)
        one_sentence(reowon(loader, "install", upp, "--backup", backup), "backup", "another state")
        assert len(unit.changes) == changes, unit.changes[changes:]


def nothing_asked(loader, tool, *command_lines, words=()):
    """Each command line is refused with one sentence before the port is opened."""
    asked = len(loader.kinds)
    for args in command_lines:
        run = reowon(loader, *args, tool=tool)
        one_sentence(run, *words)
        # the sentence without the test's own directory: TMPDIR may hold any word
        own = re.sub(re.escape(tempfile.gettempdir()) + r"/\w+", "DIR", run.stderr)
        assert "page" not in own and "press" not in own.lower() and run.stdout == "", run.stderr
    assert len(loader.kinds) == asked, loader.kinds[asked:]


def test_a_file_that_is_no_whole_release_file_sends_nothing():
    for layout in "original", "ours":
        with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit(layout)) as loader:
            (upp, parts), backup = release(tmp), new_backup(loader, tmp)
            with open(upp, "rb") as f:
                good = f.read()
            for content, words in ((good[:8] + (1).to_bytes(4, "little") + good[12:], ("is no", "release file")),
                                   (good[:-1] + bytes([good[-1] ^ 1]), ("is no good release file", "checksum of an image")),
                                   (good[:40] + bytes([good[40] ^ 1]) + good[41:], ("is no good release file", "checksum of its header")),
                                   (good[:-1], ("is no good release file",)), (parts["app"], ("is no release file",)), (b"", ("is no release file",))):
                path = os.path.join(tmp, "file")
                with open(path, "wb") as f:
                    f.write(content)
                nothing_asked(loader, None, ["install", path, "--backup", backup], ["start", path], words=words)


def test_a_release_file_whose_loader_is_not_the_pinned_one_sends_nothing():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        (other, _), backup = release(tmp, "other.upp", loader_image(996)), new_backup(loader, tmp)
        commands = ["install", other, "--backup", backup], ["start", other]
        nothing_asked(loader, None, *commands, words=("is not the pinned one",))
        # the same file with the pin of its release
        run = reowon(loader, "install", other, "--backup", backup, tool=tool_copy(tmp, pin_of(loader_image(996), loader.image)))
        assert (run.returncode, run.stderr) == (0, ""), run.stderr


def test_without_a_good_pin_beside_the_tool_nothing_is_sent():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        (upp, _), backup = release(tmp), new_backup(loader, tmp)
        commands = ["install", upp, "--backup", backup], ["start", upp], ["restore", backup, "--backup", backup]
        nothing_asked(loader, tool_copy(tmp, None), *commands, words=("No loader image is pinned",))
        nothing_asked(loader, tool_copy(tmp, "{}"), *commands, words=("pin", "damaged"))
        # what only reads needs no pin
        run = reowon(loader, "status", tool=tool_copy(tmp, None))
        assert (run.returncode, run.stderr) == (0, "") and "Loader image: %d bytes" % loader.image.image_length in run.stdout, (run.stdout, run.stderr)
        new_backup(loader, tmp, tool_copy(tmp, None))


def test_an_install_through_another_loader_than_the_pinned_one_ends_before_the_proof():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        (upp, _), backup = release(tmp), new_backup(loader, tmp)
        other = loader.image._replace(read_only_crc=loader.image.read_only_crc ^ 1)
        before = loader.executed.copy()
        one_sentence(reowon(loader, "install", upp, "--backup", backup, tool=tool_copy(tmp, pin_of(LOADER, other))), "is not the pinned one")
        assert set(loader.executed - before) == {"HELLO", "IMAGE"}, loader.executed - before


def test_what_is_missing_is_told_before_the_port_is_opened():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit("original")) as loader:
        (upp, _), backup = release(tmp), new_backup(loader, tmp)
        empty, gone = os.path.join(tmp, "empty"), os.path.join(tmp, "gone")
        os.makedirs(empty)
        damaged = shutil.copytree(backup, os.path.join(tmp, "damaged"))
        with open(os.path.join(damaged, "drive.bin"), "ab") as f:
            f.write(b"x")
        for args, *words in (([upp], "No backup given", "--backup DIR"), ([upp, "--backup", empty], "No finished backup"),
                             ([upp, "--backup", damaged], "damaged: drive.bin"), ([gone, "--backup", backup], "cannot be read"),
                             ([upp, "--backup", backup, "--drive", gone], "cannot be read")):
            nothing_asked(loader, None, ["install", *args], words=words)
        # what only the scope can tell: another loader runs
        other = tool_copy(tmp, pin_of(LOADER, running_image()._replace(header_crc=1)))
        one_sentence(reowon(loader, "install", upp, "--backup", backup, tool=other), "not the pinned one")
        assert not set(loader.kinds) & set(wire().WRITE_KINDS) and loader.unit.changes == [], (set(loader.kinds), loader.unit.changes)


def pieces_before_slot_a():
    """How many pieces the app and the restore image of the release file (reowon_rig.release) take."""
    return sum(-(-size // wire().PIECE_BYTES) for size in (9000, 30000))


def stopped_in():
    """layout; the request the signal comes in, the signal; areas unfinished then; the sentence"""
    return (
        ("original", ("BOOT", 1), signal.SIGINT, set(),
         "Stopped before the first write: nothing was written; leave the scope switched on and run the same command again.\n"),
        ("original", ("COMMIT", 1), signal.SIGINT, set(),
         "Stopped while the loader writes the bootloader, which may be unfinished: do not switch the scope off, wait a little, take a new backup into "
         "another folder and run the same command again with it.\n"),
        ("original", ("WRITE", 5), signal.SIGINT, {"app"},
         "Stopped while writing the app, which is unfinished now: leave the scope switched on, take a new backup into another folder and run the "
         "same command again with it.\n"),
        ("ours", ("WRITE", 5), signal.SIGINT, {"app"},
         "Stopped while writing the app, which is unfinished now: leave the scope switched on, take a new backup into another folder and run the "
         "same command again with it.\n"),
        ("ours", ("WRITE", pieces_before_slot_a() + 30), signal.SIGTERM, {"fpga_a"},
         "Stopped while writing FPGA slot A, which is unfinished now: leave the scope switched on, take a new backup into another folder and run the "
         "same command again with it.\n"),
    )


def test_a_stop_of_an_install_says_what_is_unfinished_and_what_to_do():
    for layout, at, signal_number, unfinished, sentence in stopped_in():
        unit = EngineUnit(layout)
        with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
            (upp, parts), backup = release(tmp), new_backup(loader, tmp)
            if layout == "ours":
                unit.put("boot", 0, parts["boot"])
                backup = new_backup(loader, tmp)
            told = stopped(loader, at, signal_number, "install", upp, "--backup", backup)
            assert told == sentence, (at, told)
            assert unit.unfinished == unfinished, (at, unit.unfinished)
            assert at[0] != "BOOT" or unit.changes == [] and unit.layout() == layout, unit.changes


def test_status_after_a_cut_update_says_that_the_install_goes_on():
    """An owner who takes the cut scope for finished or for broken leaves it without an app."""
    unit = EngineUnit()
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as first, LoaderOnPty(unit) as loader:
        upp, parts = release(tmp)
        unit.put("boot", 0, parts["boot"])
        stopped(first, ("WRITE", 5), signal.SIGINT, "install", upp, "--backup", new_backup(first, tmp))
        assert unit.unfinished == {"app"}, unit.unfinished
        run = reowon(loader, "status")
        assert run.returncode == 0, run.stderr
        told = run.stdout.splitlines()[-1]
        for words in ("the app unfinished: the scope may be switched off", "take a new backup into another folder, then run 'reowon.mjs install FILE --backup NEW_DIR'"):
            assert words in told, told


def install_after_a_stop(at, tool=None):
    """A first install stopped in the request `at`, at or behind the finished bootloader; then the same command, with a new backup, to the
    loader that still runs."""
    unit = EngineUnit("original")
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as first, LoaderOnPty(unit) as loader:
        upp, parts = release(tmp)
        stopped(first, at, signal.SIGINT, "install", upp, "--backup", new_backup(first, tmp, tool), tool=tool)
        assert unit.layout() == "ours", unit.layout()
        not_written_again(*installed_again(loader, tmp, tool, first=True), parts)


def test_the_same_install_after_a_stop_behind_the_bootloader_writes_the_rest():
    for at in ("COMMIT", 1), ("WRITE", 5), ("WRITE", pieces_before_slot_a() + 30):
        install_after_a_stop(at)


def test_the_cases_see_a_fault_of_the_session():
    """(the right code, a wrong one, the case that fails with it, what the case says)"""
    same = 'await this.crc("boot", 0, image.length) === crc;'
    for bad, case, want in (("false;", lambda tool: install_after_a_stop(("COMMIT", 1), tool), "The loader is not ready for confirming"),
                            ("true;", install_over_one_other_byte, r"^boot$")):
        with changed_tool("rl_session.js", same, bad, running_image()) as tool:
            try:
                case(tool)
            except AssertionError as err:
                assert re.search(want, str(err)), err
                continue
            raise AssertionError("not seen: %s instead of %s" % (bad, same))


def test_a_stop_of_status_or_backup_says_that_nothing_was_written():
    with tempfile.TemporaryDirectory() as tmp:
        for at, *args in (("STATUS", 1), "status"), (("READ", 5), "backup", tmp):
            with LoaderOnPty(EngineUnit()) as loader:
                assert stopped(loader, at, signal.SIGINT, *args) == "Stopped: nothing was written to the scope.\n", at
        assert "manifest.json" not in os.listdir(tmp), os.listdir(tmp)


# Runs in Node: a port that takes the bytes of a request only when a line comes on stdin. Each step
# is one line on stdout.
BUSY_PORT_JS = """
const {NodeSerialPort, stopSignal} = await import(process.argv[1] + "/rl_node.mjs");
const taken = new Promise((resolve) => process.stdin.once("data", resolve));
const busy = {
  async write() { console.log("write begins"); await taken; console.log("write ended"); },
  read: () => new Promise(() => {}),
  async close() { console.log("closed"); },
};
const signal = stopSignal(), port = new NodeSerialPort({open: async () => busy}, "busy", null, signal);
await port.reopen();
try { await port.send(new Uint8Array(30)); await port.receive(1000); } catch (err) {
  console.log(err === signal.reason ? "stopped" : err.stack);
} finally { await port.close(); }
process.stdin.destroy();
"""


def test_a_stop_closes_the_port_behind_the_request_it_is_taking_and_a_second_one_ends_the_tool():
    for second in (None, signal.SIGINT, signal.SIGTERM):
        with subprocess.Popen([NODE, "--input-type=module", "-e", BUSY_PORT_JS, HERE], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, text=True) as run:
            try:
                assert run.stdout.readline() == "write begins\n"
                run.send_signal(signal.SIGINT)
                assert run.stdout.readline() == "stopped\n"
                assert not select.select([run.stdout], [], [], 0.3)[0], run.stdout.readline()
                t0 = time.monotonic()
                if second is not None:
                    run.send_signal(second)
                    run.wait(NODE_SECONDS)               # the write is pending until the end
                rest, told = run.communicate("taken\n" if second is None else None, timeout=NODE_SECONDS)
            finally:
                run.kill()
        want = (0, "write ended\nclosed\n") if second is None else (1, "")
        assert (run.returncode, rest) == want and told == "" and time.monotonic() - t0 < 2, (second, run.returncode, rest, told)


def test_install_tells_a_first_install_that_the_start_code_page_holds_other_data():
    vectors = flashmap.ORIGINAL_APP_BASE - flashmap.FLASH_BASE
    for at, data, sentence in (
            (START_CODE_AT, b"\x5A" * 16, "The page of the flash at 0x0800c000 holds data the installer does not know, and the first install needs that "
                                          "page: nothing was written, the scope keeps its original firmware.\n"),
            (vectors, b"\xFF" * 8, "The loader is not ready for confirming the bootloader: no backup is accepted as proof yet, an area is unfinished, "
                                   "or the app is not valid.\n")):
        unit = EngineUnit("original")
        unit.put("internal", at, data)
        with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
            (upp, _), backup = release(tmp), new_backup(loader, tmp)
            run = reowon(loader, "install", upp, "--backup", backup)
            assert (run.returncode, run.stderr) == (1, sentence), (run.returncode, run.stderr)
            assert loader.kinds.count("COMMIT") == 1 and loader.executed["COMMIT"] == 0 and "WRITE" not in loader.kinds, loader.kinds[-5:]
            assert unit.changes == [] and unit.layout() == "original", unit.changes


def main():
    if len(sys.argv) > 1:
        print(__doc__, file=sys.stderr)
        return 2
    if NODE is None:
        print("FAIL: node is not installed; reowon_test.py runs reowon.mjs and never skips")
        return 1
    tests = [(name, fn) for name, fn in globals().items() if name.startswith("test_")]
    failed = 0
    for name, fn in tests:
        t0 = time.monotonic()
        try:
            fn()
            print("ok   %-75s %.2f s" % (name, time.monotonic() - t0))
        except Exception:  # noqa: BLE001     every case is run and told
            failed += 1
            print("FAIL %s\n%s" % (name, traceback.format_exc()))
    print("reowon_test: %d of %d tests passed" % (len(tests) - failed, len(tests)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
