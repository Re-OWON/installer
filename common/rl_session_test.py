#!/usr/bin/env python3
"""The first install and the update of the JavaScript core (rl_session.js), which the loader page and reowon.mjs share: the order of the
writes, the proof, the source files, lost links and refusals, on Session.planUpdate and Session.update. The loader is the program
ramloader-host: the protocol and the write engine of the loader image over chip files (rl_session_rig.py). Node is needed: without it the
test FAILS, it never skips. Writes: temporary directories. Opens no port of a scope. Run: python3 -I common/rl_session_test.py.
Exit code: 0 all passed, 1 a case failed or node is missing, 2 an argument, 97 refused on a machine that is not
the build host (heavy_guard.py)."""
import contextlib
import os
import shutil
import sys
import tempfile
import time
import traceback
import zlib
from collections import Counter

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "bitstream"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "package"))
import flashmap  # noqa: E402
from heavy_guard import heavy_guard  # noqa: E402
import loader_on_pty as L  # noqa: E402
import rl_session_rig as rig  # noqa: E402
import update_file  # noqa: E402
from loader_on_pty import made_up_app, made_up_bootloader, made_up_fpga  # noqa: E402
from rl_session_rig import (  # noqa: E402
    HALF, INSTALLER, Core, CoreError, backup_of, battery_after_commit, changed_unit, content, copy_core, cut_in_write, erased, flip_bit, made_up, make_upp,
    refused, save, small_install, wrong_byte)

INSTALL_LOG = [("BOOT", "boot"), ("WRITE", "app"), ("WRITE", "fpga_a"), ("WRITE", "drive"), ("OFF", "")]
UPDATE_LOG = INSTALL_LOG[:-1] + [("RESET", "")]
FPGA_BLOCK = 0x10000                    # the erase unit of the FPGA flash
RAM_START = 0x20000000                  # ramloader/src/layout.rs
# an erase or program inside a COMMIT: the flash holds neither the old bootloader nor the new one
COMMIT_HALF = 1000


# ---- the constants of the core and their owners
def test_constants_equal_their_owners():
    with Core() as core:
        got = core.constants()
        assert got["bootloaderMax"] == flashmap.BOOTLOADER_MAX and got["ram"] == {"start": RAM_START, "end": L.RAM_END}, got
        assert (got["record"]["MAGIC"].encode(), got["record"]["BYTES"]) == (L.RECORD_MAGIC, flashmap.RECORD_BYTES), got
        assert sorted(got["names"]) == sorted(os.listdir(os.path.join(backup_of("ours").name, "b"))), got


def test_the_access_behind_an_install_is_what_the_loader_says_after_it():
    """The core does not ask for the table again after the bootloader is written (HELLO would forget the proof): it knows the new one."""
    with tempfile.TemporaryDirectory() as tmp, Core("original") as core:
        core.proven()
        core.update(small_install(tmp, 75), False)
        core.unit.restart()
        with Core(core.unit, keep_unit=True) as after:
            state, want = after.state(), after.constants()["access"]
            assert set(want) == {"boot", "app", "fpga_a", "fpga_b", "drive"} and want == {area: state["access"][area] for area in want}, state


def test_an_own_fpga_image_is_the_one_the_loader_takes():
    """The shortest image, and the same with each bit of its header changed: only the bits of the three groups count."""
    with Core() as core:
        whole = made_up_fpga(core.constants()["fpgaHeld"]["END"], 7)
        heads = [whole] + [bytes(byte ^ (1 << bit if i == at else 0) for i, byte in enumerate(whole)) for at in range(0x40) for bit in range(8)]
        assert core.checked([whole.hex(), whole[:-1].hex()]) == [True, False]                # END of the core is the least the loader takes
        taken = core.checked([head.hex() for head in heads])
        assert taken[0] and taken.count(False) == 32 + 32 + 1, taken.count(False)
        assert core.ownFpgaImages([head.hex() for head in heads]) == taken


# ---- the first install
def test_three_states_in_hello():
    for layout in ("ours", "original", "unknown"):
        with Core(layout) as core:
            state = core.state()
            assert state["layout"] == state["helloLayout"] == core.unit.layout() == layout, state
            assert state["access"] == {area: row[0] for area, row in core.port.areas.items()}, layout


def first_install(core_dir=INSTALLER):
    """Files in the wrong order: written bootloader first, one HELLO, one PROOF, one COMMIT, OFF last; the flash is ours after it."""
    with tempfile.TemporaryDirectory() as tmp, Core("original", core=core_dir) as core:
        core.proven()
        files = save(tmp, drive=made_up(5000, 34), fpga_a=made_up_fpga(70000, 33), app=made_up_app(3000, 32), boot=made_up_bootloader(5000, 31))
        log = core.port.order
        done = core.update(files, False)
        assert log == INSTALL_LOG, log
        assert core.ran("HELLO", "PROOF", "COMMIT", "OFF", "RESET") == [1, 1, 1, 1, 0] and core.unit.end == "off", core.port.executed
        for area, path in files.items():
            assert core.unit.bytes_of(area, 0, os.path.getsize(path)) == content(path), area
        state = core.state()
        assert core.unit.layout() == state["layout"] == "ours" and state["helloLayout"] == "original"      # the table was never asked again
        assert [(d["area"], d["length"], d["crc32"]) for d in done["written"]] == [
            (area, os.path.getsize(files[area]), zlib.crc32(content(files[area]))) for area in ("boot", "app", "fpga_a", "drive")], done
        assert (done["end"], done["missing"]) == ("switched off", None), done


def test_first_install_on_the_original_firmware():
    first_install()


def test_the_table_of_hello_alone_would_refuse_the_app_after_the_bootloader():
    with tempfile.TemporaryDirectory() as tmp, Core("original") as core:
        core.proven()
        files = save(tmp, boot=made_up_bootloader(5000, 35), app=made_up_app(3000, 36), drive=made_up(3000, 37))
        core.boot(files["boot"])
        state = core.state()
        assert state["access"]["app"] == core.constants()["readOnly"] and state["installed"], state
        core.write("app", files["app"])
        assert core.ran("HELLO") == [1] and core.unit.bytes_of("app", 0, 3000) == content(files["app"])
        core.setInstalled(False)
        for area in ("app", "drive"):
            refused(lambda area=area: core.write(area, files[area]), "original firmware", "in one step")


def test_original_unit_refuses_everything_but_the_first_install():
    with tempfile.TemporaryDirectory() as tmp, Core("original") as core:
        core.proven()
        files = save(tmp, boot=made_up_bootloader(5000, 41), app=made_up_app(3000, 42), drive=made_up(5000, 43))
        for areas, missing in ((("boot",), "missing now: the app)"), (("app", "drive"), "missing now: the bootloader)"),
                               (("drive",), "missing now: the bootloader, the app)")):
            some = {area: files[area] for area in areas}
            for op in (core.plan, core.updateUnplanned):
                refused(lambda op=op, some=some: op(some), "original firmware", missing)
        for area in ("app", "drive"):
            refused(lambda area=area: core.write(area, files[area]), "original firmware")
        assert core.ran("BOOT", "WRITE", "CHECK", "COMMIT", "RESET", "PROOF") == [0, 0, 0, 0, 0, 1]
        assert core.unit.changes == []


def test_unknown_flash_is_read_only_and_says_so():
    with tempfile.TemporaryDirectory() as tmp, Core("unknown") as core:
        core.backup(os.path.join(tmp, "b"))                                # the backup works on any flash
        files = small_install(tmp, 44)
        for fn in (lambda: core.plan(files), lambda: core.updateUnplanned(files), lambda: core.boot(files["boot"]),
                   lambda: core.write("app", files["app"])):
            refused(fn, "neither the Re:OWON bootloader nor the original", "backup", "ask for help")
        assert core.ran("BOOT", "COMMIT", "PROOF", "CHECK") == [0] * 4
        refused(lambda: core.stream("BOOT", "boot", files["boot"]), "read only", kind="Refused")      # the loader's own rule


def test_second_boot_after_a_commit_fault_keeps_the_layout_of_the_start():
    with tempfile.TemporaryDirectory() as tmp, Core("original") as core:
        core.proven()
        files = small_install(tmp, 61)
        core.unit.set(commit_fault=COMMIT_HALF)
        refused(lambda: core.update(files, False), "unfinished", "do not restart the scope or switch it off")
        # a first install puts its sign into the flash before anything else
        assert core.unit.layout() == "ours" and core.unit.unfinished == {"boot"}, (core.unit.layout(), core.unit.unfinished)
        assert core.ran("WRITE", "RESET", "OFF") == [0, 0, 0], core.port.executed
        core.unit.set(commit_fault="none")
        core.update(files, False)
        assert not core.unit.unfinished and core.unit.layout() == "ours" and core.ran("RESET") == [1]


def test_an_equal_but_unfinished_bootloader_is_written_again():
    """The flash holds the image of the file and fails at the first operation of its COMMIT: equal bytes, but the write is not finished."""
    with tempfile.TemporaryDirectory() as tmp, Core() as core:
        files, backup = small_install(tmp, 62), os.path.join(tmp, "b")
        core.unit.put("boot", 0, content(files["boot"]))
        core.connect()
        core.backup(backup)
        core.prove(backup)
        core.unit.set(commit_fault=0)
        refused(lambda: core.boot(files["boot"]), "unfinished")
        assert core.unit.bytes_of("boot", 0, 5000) == content(files["boot"]) and core.unit.unfinished == {"boot"}, core.unit.changes
        core.unit.set(commit_fault="none")
        core.update(files, False)
        assert core.ran("COMMIT", "RESET") == [2, 1] and not core.unit.unfinished


def test_failure_after_the_bootloader_says_what_is_left():
    after_boot = ("The bootloader is written and confirmed", "the scope may be switched off", "new backup")
    with tempfile.TemporaryDirectory() as tmp:
        files = small_install(tmp, 51)
        with Core("original") as core:
            core.proven()
            battery_after_commit(core, 3000)
            refused(lambda: core.update(files, False), *after_boot, "battery")
            assert core.ran("RESET", "OFF") == [0, 0] and core.unit.bytes_of("boot", 0, 5000) == content(files["boot"])
        with Core("original") as core:                                     # the reply of COMMIT is lost: HELLO without proof, no app
            core.proven()
            core.port.on_reply = lambda name, frame, _count: None if name == "COMMIT" else frame
            refused(lambda: core.update(files, False), *after_boot, "forgot the backup proof")
            assert core.ran("COMMIT", "WRITE", "RESET", "OFF", "PROOF", "HELLO") == [1, 0, 0, 0, 1, 2]
            assert core.unit.layout() == core.state()["helloLayout"] == "ours"


# ---- update and source files
def test_update_order_on_a_unit_of_ours():
    with tempfile.TemporaryDirectory() as tmp:
        files = save(tmp, fpga_b=made_up_fpga(20000, 1), fpga_a=made_up_fpga(70000, 2), drive=made_up(5000, 3),
                     app=made_up_app(3000, 4), boot=made_up_bootloader(4000, 5))
        with Core() as core:
            core.proven()
            log = core.port.order
            refused(lambda: core.update(files, False), "FPGA slot B is the frozen fallback", "switch")
            assert core.unit.changes == log == [], log               # nothing written, the bootloader included
            core.update(files, True)
            assert log == UPDATE_LOG[:2] + [("WRITE", "fpga_b")] + UPDATE_LOG[2:], log
            assert core.ran("PROOF", "HELLO", "COMMIT", "OFF", "RESET") == [1, 1, 1, 0, 1]
            for area, path in files.items():
                assert core.unit.bytes_of(area, 0, os.path.getsize(path)) == content(path), area
        upp, app, fpga = make_upp(tmp)
        with Core() as core:                                               # no bootloader: a restart all the same
            core.proven()
            log = core.port.order
            assert core.uppAreas(upp) == ["app", "fpga_b", "fpga_a"]
            assert len(core.update({"fpga_a": upp, "app": upp, "fpga_b": upp}, False)["written"]) == 3      # slot B without its switch
            assert log == [UPDATE_LOG[1], ("WRITE", "fpga_b"), UPDATE_LOG[2], UPDATE_LOG[-1]] and core.unit.end == "reset", log
            assert core.unit.bytes_of("app", 0, len(app)) == app and core.unit.bytes_of("fpga_a", 0, len(fpga)) == fpga
            assert core.unit.bytes_of("fpga_b", 0, 30000) == made_up_fpga(30000, 24)


def test_every_file_is_judged_before_the_first_write():
    """The bad file is the last one in the order of the writes, or behind a good bootloader: nothing is asked of the loader."""
    with tempfile.TemporaryDirectory() as tmp, Core("original") as core:
        upp, _, _ = make_upp(tmp)
        wrong, _, _ = make_upp(tmp, "wrong.upp", load_address=flashmap.ORIGINAL_APP_BASE)
        broken = os.path.join(tmp, "broken.upp")
        with open(broken, "wb") as f:
            f.write(content(upp)[:-1] + bytes([content(upp)[-1] ^ 1]))
        good = small_install(tmp, 71)
        bad = save(tmp, empty=b"", large=made_up(0x20000), cal=made_up(100))
        before = Counter(core.port.executed)
        for change, words in (({"boot": upp}, "nothing for the bootloader"), ({"drive": upp}, "nothing for the drive"),
                              ({"app": wrong}, "is linked for the address"), ({"app": broken}, "no good release file"), ({"drive": bad["empty"]}, "is empty"),
                              ({"drive": bad["large"]}, "do not fit"), ({"boot": bad["empty"]}, "does not fit"), ({"boot": bad["large"]}, "does not fit"),
                              ({"cal": bad["cal"]}, "read only")):
            refused(lambda change=change: core.plan(good | change, False), words)
        refused(lambda: core.uppAreas(broken), "no good release file")
        assert core.port.executed == before, core.port.executed


def test_a_file_without_the_header_of_an_update_file_is_refused():
    """An old REOWON.UPP begins with other bytes; its own sentence names the cause, before anything is sent."""
    with tempfile.TemporaryDirectory() as tmp, Core() as core:
        old = os.path.join(tmp, "REOWON.UPP")
        with open(old, "wb") as f:
            f.write(b"OLDFORM1" + made_up_app(3000, 72))
        files = {"boot": save(tmp, boot=made_up_bootloader(5000, 73))["boot"], "app": old}
        before = Counter(core.port.executed)
        refused(lambda: core.uppAreas(old), "REOWON.UPP is no release file", "does not begin with " + update_file.MAGIC.decode(), "old version")
        refused(lambda: core.plan(files, False), "REOWON.UPP is no app for this scope", update_file.MAGIC.decode(), "old version")
        assert core.port.executed == before, core.port.executed


# ---- backup and proof
def test_a_folder_with_an_earlier_backup_is_refused_and_kept():
    """An earlier backup of another flash state, of another unit, of this state, unreadable. The files that are there stay as they are."""
    other, changed = changed_unit(chip_id=0x11111111), changed_unit(internal=100)
    with tempfile.TemporaryDirectory() as tmp:
        folder = os.path.join(tmp, "b")
        with Core() as core:
            core.backup(folder)
            kept = {name: content(os.path.join(folder, name)) for name in os.listdir(folder)}
            refused(lambda: core.backup(folder), "a backup of this scope as it is now", "choose another folder")
        for unit, words in ((changed, "another state of this scope's flash, which may be the only good one"), (other, "a backup of another scope")):
            with Core(unit) as core:
                refused(lambda core=core: core.backup(folder), words, "nothing was written into it", "choose another folder")
                assert core.ran("READ") == [0]
        assert kept == {name: content(os.path.join(folder, name)) for name in os.listdir(folder)}
        with Core() as core:
            save(tmp, x=b"")
            os.rename(os.path.join(tmp, "x.bin"), os.path.join(tmp, "manifest.json"))
            refused(lambda: core.backup(tmp), "manifest.json is not readable")


def test_a_backup_that_is_no_proof_of_this_unit():
    other, changed = changed_unit(chip_id=0x11111111), changed_unit(internal=100)
    with tempfile.TemporaryDirectory() as tmp:
        folder, files = os.path.join(tmp, "b"), small_install(tmp, 74)
        with Core() as core:
            refused(lambda: core.prove(folder), "No finished backup")
            core.backup(folder)
            for name in ("internal.bin", "drive.bin", "fpga.bin", "option.bin"):
                damaged = shutil.copytree(folder, os.path.join(tmp, "d_" + name))
                data = bytearray(content(os.path.join(damaged, name)))
                data[7] ^= 1
                with open(os.path.join(damaged, name), "wb") as f:
                    f.write(data)
                refused(lambda damaged=damaged: core.prove(damaged), "damaged", name)
            assert core.ran("PROOF") == [0]
            refused(lambda: core.update(files, False), "not ready", kind="Refused")        # no proof: the loader refuses the COMMIT itself
            assert core.unit.changes == [] and core.ran("RESET", "OFF") == [0, 0]
        with Core(other) as core:
            refused(lambda: core.prove(folder), "of another scope")
            assert core.ran("PROOF") == [0]
        with Core(changed) as core:
            refused(lambda: core.prove(folder), "another state", kind="Refused")


# ---- faults of the link and of the loader inside an update
def test_damaged_pieces_and_low_battery():
    with tempfile.TemporaryDirectory() as tmp, Core() as core:
        core.proven()
        files = save(tmp, fpga_a=made_up_fpga(150000, 9))
        wrong_byte(core.port, "CHECK", 0)
        refused(lambda: core.update(files, False), "CRC-32", kind="Refused")
        core.unit.set(battery_mv=3000)
        refused(lambda: core.update(files, False), "battery", kind="Refused")
        assert core.ran("WRITE") == [0] and core.unit.changes == []
        core.unit.set(battery_mv=4000)
        wrong_byte(core.port, "WRITE", HALF)
        refused(lambda: core.update(files, False), "CRC-32", kind="Refused")
        assert core.unit.unfinished == {"fpga_a"}
        core.update(files, False)
        assert not core.unit.unfinished and core.unit.bytes_of("fpga_a", 0, 150000) == content(files["fpga_a"])


def test_a_lost_reply_of_the_commit_does_not_run_it_twice():
    """The fault: the bootloader is written, and the tool says that this is not known or writes it again."""
    with tempfile.TemporaryDirectory() as tmp, Core("original") as core:
        lost = []

        def lose_first(name, frame, *_count):
            if name != "COMMIT" or lost:
                return frame
            lost.append(name)
            return None
        core.proven()
        core.port.on_reply = lose_first
        core.update(small_install(tmp, 82), False)
        assert lost and core.ran("COMMIT") == [1] and core.unit.layout() == "ours", core.port.executed


def test_lost_and_damaged_frames_run_each_command_once():
    runs = []
    with tempfile.TemporaryDirectory() as tmp:
        files = small_install(tmp, 81)
        for side in (None, "on_reply", "on_request"):
            with Core("original") as core:
                core.proven()
                frames, hits = [], []

                def fault(name, frame, *_count, frames=frames, hits=hits):
                    frames.append(name)
                    if name not in ("BOOT", "CHECK", "WRITE") or frames.count(name) != 2:                  # one is lost, two are damaged
                        return frame
                    hits.append(name)
                    return None if len(hits) == 1 else flip_bit(frame)
                if side:
                    setattr(core.port, side, fault)
                core.port.seconds = lambda name, _changes: 0.9 if name == "CHECK" else 0.0             # longer than the first resend
                core.update(files, False)
                assert hits == (["BOOT", "CHECK", "WRITE"] if side else []) and core.unit.layout() == "ours" and core.port.reopened == 0, hits
                runs.append((core.port.executed, core.unit.changes))
    assert runs[0] == runs[1] == runs[2], [executed for executed, _ in runs]


def test_link_cut_in_an_update_is_picked_up_or_told():
    with tempfile.TemporaryDirectory() as tmp:
        files = save(tmp, fpga_a=made_up_fpga(150000, 11), drive=made_up(5000, 12))
        for comes_back in (True, False):
            with contextlib.closing(L.EngineUnit()) as unit:
                with Core(unit, keep_unit=True) as core:
                    core.proven()
                    cut_in_write(core.port)
                    core.port.reopen_fails = not comes_back
                    if comes_back:
                        core.update(files, False)
                        assert core.port.reopened == 1 and core.ran("HELLO", "PROOF", "RESET") == [2, 2, 1]
                    else:
                        refused(lambda core=core: core.update(files, False), "link to the loader was lost while writing FPGA slot A",
                                "of 150000 bytes", "start the same step again", kind="Interrupted")
                        # the scope cannot load what is there: the held bytes come last
                        assert core.port.reopened == 0 and unit.unfinished == {"fpga_a"} and unit.bytes_of("fpga_a", 0x180, 0x80) == b"\xFF" * 0x80
                if not comes_back:                                         # the same command again: a new port on the loader that still runs
                    with Core(unit, keep_unit=True) as core:
                        assert core.state()["unfinished"] == ["fpga_a"]
                        core.proven()
                        core.update(files, False)
                assert erased(unit, "fpga") == [at * FPGA_BLOCK for at in (0, 1, 0, 1, 2)] and not unit.unfinished, erased(unit, "fpga")
                assert all(unit.bytes_of(area, 0, os.path.getsize(path)) == content(path) for area, path in files.items())


def test_a_cable_lost_for_good_in_an_update_of_our_scope_names_the_backup_that_the_next_run_takes():
    """In the app and in the FPGA image behind it the internal flash is another one: the same step with the old backup is refused, with a new one it runs."""
    with tempfile.TemporaryDirectory() as tmp:
        files = save(tmp, boot=made_up_bootloader(5000, 60), app=made_up_app(9000, 61), fpga_a=made_up_fpga(150000, 62))
        for given, at in (("boot", "app"), 3000), (("boot", "app", "fpga_a"), HALF):
            some, old, new = {area: files[area] for area in given}, os.path.join(tmp, "old-" + given[-1]), os.path.join(tmp, "new-" + given[-1])
            with contextlib.closing(L.EngineUnit()) as unit:
                unit.put("boot", 0, content(files["boot"]))                # the scope has the bootloader of the file already
                with Core(unit, keep_unit=True) as core:
                    core.backup(old)
                    core.prove(old)
                    cut_in_write(core.port, at)
                    core.port.reopen_fails = True
                    told = str(refused(lambda core=core, some=some: core.update(some, False), "link to the loader was lost", kind="Interrupted"))
                    assert "new backup" in told and "same step" not in told and "written and confirmed" not in told, told
                with Core(unit, keep_unit=True) as core:
                    refused(lambda core=core, old=old: core.prove(old), "take a new one", kind="Refused")
                    core.backup(new)
                    core.prove(new)
                    core.update(some, False)
                assert all(unit.bytes_of(area, 0, os.path.getsize(path)) == content(path) for area, path in some.items())


def test_link_cut_after_the_internal_flash_changed_asks_for_a_new_backup():
    """In the app of an update with no bootloader, and in the FPGA image behind a written bootloader: the old backup is no proof any more."""
    with tempfile.TemporaryDirectory() as tmp:
        files = save(tmp, boot=made_up_bootloader(5000, 40), app=made_up_app(9000, 41), fpga_a=made_up_fpga(150000, 42))
        for given, at in ((("app",), 3000), (("boot", "app", "fpga_a"), HALF)):
            with Core() as core:
                core.proven()
                cut_in_write(core.port, at)
                some = {area: files[area] for area in given}
                err = refused(lambda core=core, some=some: core.update(some, False), "internal flash has changed", "new backup")
                assert ("bootloader is written and confirmed" in str(err)) == ("boot" in given) and core.ran("RESET", "OFF") == [0, 0]


def test_a_low_battery_behind_a_written_bootloader_reads_as_one_sequence():
    """Charge the scope, then the new backup; a refusal before anything is written keeps the sentence of the loader's reason."""
    with tempfile.TemporaryDirectory() as tmp:
        files = small_install(tmp, 53)
        with Core("original") as core:
            core.proven()
            battery_after_commit(core, 3000)
            told = str(refused(lambda: core.update(files, False), "the next step failed: the battery is too low to write flash. Not every file"))
            assert told.endswith("Charge the scope, then take a new backup into another folder and write the files that are left."), told
            assert "again" not in told and told.lower().count("charge") == 1, told
        with Core() as core:
            core.proven()
            core.unit.set(battery_mv=3000)
            told = str(refused(lambda: core.update(files, False), kind="Refused"))
            assert told == "The battery is too low to write flash: leave the scope on the charger, then start the step again.", told


def test_no_battery_reading_behind_a_written_bootloader_asks_for_the_new_backup_alone():
    """The loader takes the old backup no more, so "try again" is not the way on; the text is the one the page shows (install cases)."""
    with tempfile.TemporaryDirectory() as tmp:
        files = small_install(tmp, 55)
        with Core("original") as core:
            core.proven()
            battery_after_commit(core, "none")
            told = str(refused(lambda: core.update(files, False), "the next step failed: the loader got no usable reading of the battery. Not every"))
            assert told.endswith("Take a new backup into another folder and write the files that are left."), told
            assert not any(word in told for word in ("again", "Charge", "start the loader")), told


def test_no_answer_before_the_restart_says_switch_off_and_on():
    """Every file is written, then the link goes before the check of the app and does not come back: the old backup is no proof any more, so
    the same step cannot be the way on."""
    with tempfile.TemporaryDirectory() as tmp, Core() as core:
        files = small_install(tmp, 54)
        core.proven()

        def no_answer(name, frame):
            if name != "STATUS" or core.unit.bytes_of("app", 0, os.path.getsize(files["app"])) != content(files["app"]):
                return frame
            core.port.down = core.port.reopen_fails = True
            return None
        core.port.on_request = no_answer
        told = str(refused(lambda: core.update(files, False), kind="NotRestarted"))
        assert told == ("Every file is written, but the scope did not restart: the link to the loader was lost. "
                        "Switch the scope off and on again."), told
        assert core.ran("RESET", "OFF") == [0, 0]


def test_a_lost_link_behind_a_written_bootloader_gives_one_instruction():
    """The loader takes the old backup no more, so a new one is the instruction; whether the link comes back or not, no other one stands beside it."""
    with tempfile.TemporaryDirectory() as tmp:
        files = save(tmp, boot=made_up_bootloader(5000, 40), app=made_up_app(9000, 41), fpga_a=made_up_fpga(150000, 42))
        for comes_back in (True, False):
            with Core() as core:
                core.proven()
                cut_in_write(core.port)
                core.port.reopen_fails = not comes_back
                told = str(refused(lambda core=core: core.update(files, False), "The bootloader is written and confirmed", "FPGA slot A"))
                assert told.endswith("Take a new backup into another folder and write the files that are left."), told
                assert told.lower().count("new backup") == 1 and "again" not in told.lower(), told


def test_faults_at_the_confirmation_stop_the_update():
    """The link goes before the loader took COMMIT, the loader restarts in its write, it never answers again: COMMIT is sent once, no other
    file is written, no restart."""
    keep_on = "Do not restart the scope or switch it off"
    with tempfile.TemporaryDirectory() as tmp:
        files = small_install(tmp, 22)
        for name, words, commits in (("cut", (keep_on[8:], "CRC-32 of the bootloader"), 0), ("restart_in_commit", (keep_on[8:], "half written"), 1),
                                     ("hang_after_commit", (keep_on, "not known", "did not answer"), 1)):
            with Core() as core:
                core.proven()
                if name == "restart_in_commit":
                    core.unit.set(cut="%d half" % COMMIT_HALF)

                def link(kind, frame, core=core, name=name):
                    if name == "cut" and kind == "COMMIT":
                        core.port.down = True
                    silent = name == "hang_after_commit" and core.port.executed["COMMIT"]
                    return None if core.port.down or silent else frame
                core.port.on_request = link
                err = refused(lambda core=core: core.update(files, False), *words)
                assert core.ran("COMMIT", "WRITE", "RESET", "OFF", "PROOF") == [commits, 0, 0, 0, 1], (name, core.port.executed)
                assert "page" not in str(err) and "press" not in str(err).lower(), err
                if name == "hang_after_commit":
                    assert "start again" not in str(err) and "battery" not in str(err) and not str(err).endswith(".."), err
                    lost = core.lostLinks()
                    assert [message for message, _ in lost] == ["The serial port refused the data (gone): check the cable.",
                                                                "The serial port was closed by the scope (gone): check the cable.",
                                                                "The serial port is not open: check the cable."], lost
                    assert all("check the cable" not in told.split("Cause:")[1] for _, told in lost), lost
        with Core() as core:
            core.proven()

            def no_flash(name, frame):
                if name != "CRC" or not core.port.executed["COMMIT"]:
                    return frame
                core.port.refuse(frame, "FlashFault", flashmap.FLASH_BASE)
                return None
            core.port.on_request = no_flash
            told = str(refused(lambda: core.update(files, False), "Cause: The loader refused the request for checking a range (code 12)."))
            assert "write it again" not in told and "restart the loader" not in told, told


def ended(area, data, cut=False):
    """The end of an update of one area: what the core answers and how often OFF and RESET ran. `cut`: the link is lost once in the write."""
    with tempfile.TemporaryDirectory() as tmp, Core() as core:
        core.proven()
        if cut:
            cut_in_write(core.port)
        done = core.update(save(tmp, **{area: data}), False)
        assert core.port.reopened == int(cut), core.port.reopened
        return core.ran("OFF", "RESET"), done.get("end"), done["missing"]


def test_an_update_of_ours_that_wrote_slot_a_restarts_and_says_that_the_image_is_new():
    """The app loads slot A at its start, so the user needs no power key; a write that was cut and picked up again counts, too."""
    for cut in (False, True):
        got = ended("fpga_a", made_up_fpga(150000, 41), cut)
        assert got == ([0, 1], "restarted, new FPGA image", None), (cut, got)


def test_a_first_install_cut_behind_the_bootloader_ends_switched_off_in_the_second_run():
    """The fault: a restart, which leaves the FPGA image of the original firmware running and the owner with a dark or wrong screen."""
    with tempfile.TemporaryDirectory() as tmp:
        files, unit = small_install(tmp, 43) | save(tmp, fpga_a=made_up_fpga(70000, 44)), rig.unit_of("original")
        with Core(unit, keep_unit=True) as core:
            core.proven()

            def no_app(name, frame):
                if name != "WRITE":
                    return frame
                core.port.refuse(frame, "FlashFault", flashmap.APP_BASE)
                return None
            core.port.on_request = no_app
            refused(lambda: core.update(files, False), "The bootloader is written and confirmed")
        with Core(unit) as core:
            core.backup(os.path.join(tmp, "b"))
            core.prove(os.path.join(tmp, "b"))
            done = core.update(files, False)
            assert (done["end"], core.ran("OFF", "RESET")) == ("switched off", [1, 0]), done


def test_an_update_without_slot_a_ends_with_a_restart():
    got = ended("drive", made_up(5000, 42))
    assert got == ([0, 1], "restarted", None), got


def test_a_link_lost_before_the_last_request_is_not_told_as_a_restart_or_a_switch_off():
    """Every file is written, then the cable goes before RESET or OFF reaches the loader: the scope still runs the loader."""
    for layout, kind in (("ours", "RESET"), ("original", "OFF")):
        with tempfile.TemporaryDirectory() as tmp, Core(layout) as core:
            core.proven()

            def cut(name, frame, core=core, kind=kind):
                core.port.down = core.port.down or name == kind
                return None if core.port.down else frame
            core.port.on_request = cut
            done = core.update(small_install(tmp, 56) | save(tmp, fpga_a=made_up_fpga(70000, 58)), False)
            assert core.ran("RESET", "OFF") == [0, 0] and core.unit.end is None and not core.unit.unfinished, core.port.executed
            assert (done["end"], done["missing"]) == ("no answer", None), (kind, done)


def test_a_slow_proof_and_a_slow_erase_are_waited_for():
    with tempfile.TemporaryDirectory() as tmp, Core() as core:
        core.backup(os.path.join(tmp, "b"))
        t0 = core.port.clock

        def seconds(name, changes):
            """20 s for the first erase, which any WRITE piece may carry."""
            first = changes and len(erased(core.unit, "fpga")) == 1
            return 6.0 if name == "PROOF" else 20.0 if first and changes[0][0] == "erase" else 0.0
        core.port.seconds = seconds
        core.prove(os.path.join(tmp, "b"))
        files = save(tmp, fpga_a=made_up_fpga(70000, 24))
        core.update(files, False)
        assert core.port.clock - t0 >= 26.0 and core.port.reopened == 0 and core.ran("HELLO", "PROOF") == [1, 1]
        assert core.unit.bytes_of("fpga_a", 0, 70000) == content(files["fpga_a"])


# ---- the case of the first install sees a broken core
MUTANTS = (
    ("the app before the bootloader", 'INSTALL_ORDER = ["boot", "app",', 'INSTALL_ORDER = ["app", "boot",'),
    ("the drive before the FPGA image", '"fpga_a", "drive"];', '"drive", "fpga_a"];'),
    ("the restart behind slot A", "ENDS.RESTARTED_NEW_IMAGE : ENDS.SWITCHED_OFF;", "ENDS.RESTARTED_NEW_IMAGE : ENDS.RESTARTED_NEW_IMAGE;"),
    ("the restart before the app", "await this.bootImage(item.data);", 'await this.bootImage(item.data); await this.ask("RESET");'),
    ("the proof sent twice", "    let bootWritten = false;\n", "    let bootWritten = false;\n    await this.prove(this.proofCrc);\n"),
)


def test_the_first_install_sees_a_broken_core():
    for name, good, bad in MUTANTS:
        with tempfile.TemporaryDirectory() as core_dir:
            copy_core(core_dir)
            path = os.path.join(core_dir, "common", "rl_session.js")
            source = content(path).decode()
            assert source.count(good) == 1, name
            with open(path, "w", encoding="utf-8") as f:
                f.write(source.replace(good, bad))
            try:
                first_install(core_dir)
            except (AssertionError, CoreError):
                continue
            raise AssertionError("not seen: " + name)


def main():
    if len(sys.argv) > 1:
        print(__doc__, file=sys.stderr)
        return 2
    if rig.NODE is None:
        print("FAIL: node is not installed; rl_session_test.py runs rl_session.js and never skips")
        return 1
    tests = [(name, fn) for name, fn in globals().items() if name.startswith("test_")]
    failed, started = 0, time.monotonic()
    for name, fn in tests:
        t0 = time.monotonic()
        try:
            fn()
            print("ok   %-75s %.2f s" % (name, time.monotonic() - t0))
        except Exception:  # noqa: BLE001     every case is run and told
            failed += 1
            print("FAIL %s\n%s" % (name, traceback.format_exc()))
    print("rl_session_test: %d of %d tests passed in %.1f s" % (len(tests) - failed, len(tests), time.monotonic() - started))
    return 1 if failed else 0


if __name__ == "__main__":
    heavy_guard("rl_session_test.py", "wt -- python3 -I installer/common/rl_session_test.py")
    sys.exit(main())
