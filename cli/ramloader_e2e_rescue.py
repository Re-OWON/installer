#!/usr/bin/env python3
"""`reowon.mjs rescue` against the built RAM loader image, host only, on the machine of ramloader_e2e_tool.py: the loader stands where an update
file of ours puts it, in the place of the original app, and starts from there; the tool runs `status`, then `rescue` with OWON's update file. The
backup that `rescue` asks for is made by this script, so the tool does not read 10 MB through the emulated loader. No unit is opened.

Usage: ramloader_e2e_rescue.py ELF FLASH FILE OUT [--put-loader]
  ELF: cargo build --release --bin hds307s-ramloader in hds307s/ramloader
  FLASH: the 512 KB internal flash of a scope behind the update by Scope.upp; its app area must begin with the start code and the loader of ELF.
         Behind them it may hold anything: a rescue that a power cut ended leaves part of the original app there
  FILE: OWON's update file
  OUT: a new directory for the results:
       start.bin, end.bin  the internal flash at the start and at the end
       ops.json            every erase and program in its order, [kind, address, value]: apply_ops of boot_own_emu.py takes the list
       status.txt, rescue.txt  what the tool said
  --put-loader: FLASH is a dump from before the update; this script puts the app area there as the original bootloader leaves it
Judges: both commands end with 0; the app of FILE is in the flash; all else in it is as at the start; ops.json leads from start.bin to end.bin.
Then each judge of the flash gets one planted fault, and exactly that judge must fail: one that does not makes the run FAIL.
Reads the files named and the tool; writes OUT and a fresh temporary directory. Prints a line per step and a VERDICT line with the time.
Exit: 0 PASS, 1 FAIL (OUT has the files of a rescue that was refused too), 2 usage, 97 refused on a machine that is not the build host.
Needs unicorn, arm-none-eabi-objcopy, node and the serial package (`npm ci` in installer/cli/)."""
import argparse
import json
import os
import shutil
import sys
import tempfile
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # -I drops the script dir from sys.path
import ramloader_e2e_tool as T  # noqa: E402  it adds the directories of the imports below
import boot_own_emu as B  # noqa: E402
import loader_start  # noqa: E402
import upp  # noqa: E402
from flashmap import FLASH_BASE, ORIGINAL_APP_BASE  # noqa: E402
from heavy_guard import heavy_guard  # noqa: E402

APP_AT = ORIGINAL_APP_BASE - FLASH_BASE
APP_JUDGE, REST_JUDGE, OPS_JUDGE = "the app of OWON's file is in the flash", "all behind and below the app as at the start", "ops.json leads from start to end"


class RescueBench(T.ToolBench):
    """`status` is told, not judged: which areas the loader opens depends on whether it knows the bootloader."""
    VERDICT = "ramloader_e2e_rescue"

    def judge_said(self, command, said):
        pass


def app_of(path):
    """The app section of OWON's update file; a ValueError for a file without a whole one."""
    with open(path, "rb") as f:
        plain = upp.decode(f.read())
    found = [s for s in upp.parse(plain)["sections"] if s["slot"] == upp.NAMES.index("mcu_app.bin")]
    if len(found) != 1 or not found[0]["crc32_ok"]:
        raise ValueError("%s holds no app section with a right CRC-32" % path)
    return plain[found[0]["offset"]:found[0]["offset"] + found[0]["size"]]


def differs(got, want, base):
    """The problems of `got` against `want`, whose first byte has the address `base`."""
    wrong = [i for i, (a, b) in enumerate(zip(got, want, strict=True)) if a != b]
    return ["%d bytes differ, the first at %#010x" % (len(wrong), base + wrong[0])] if wrong else []


def judge_end(start, end, ops, app):
    """{judge: problems} of the end flash."""
    behind = APP_AT + len(app)
    return {
        APP_JUDGE: differs(end[APP_AT:behind], app, ORIGINAL_APP_BASE),
        REST_JUDGE: differs(end[:APP_AT], start[:APP_AT], FLASH_BASE) + differs(end[behind:], start[behind:], FLASH_BASE + behind),
        OPS_JUDGE: differs(bytes(B.apply_ops(start, ops, len(ops))), end, FLASH_BASE),
    }


def planted_faults(start, end, ops):
    """{judge: (end flash, ops) with the one fault that this judge alone must see}."""
    def with_wrong_word(at):
        more = [*ops, (ops[-1][0], FLASH_BASE + at, int.from_bytes(end[at:at + 4], "little") ^ 1)]
        return bytes(B.apply_ops(start, more, len(more))), more
    return {APP_JUDGE: with_wrong_word(APP_AT + 0x1000), REST_JUDGE: with_wrong_word(APP_AT - 4), OPS_JUDGE: (end, ops[:-1])}


def judge_all(log, start, end, ops, app):
    for judge, problems in judge_end(start, end, ops, app).items():
        log.tell(judge, problems, 0.0)
    if log.failed():
        return
    for judge, (bad_end, bad_ops) in planted_faults(start, end, ops).items():
        red = {name: problems for name, problems in judge_end(start, bad_end, bad_ops, app).items() if problems}
        log.tell("planted fault seen: " + judge, [] if list(red) == [judge] else ["the judges that failed: %s" % (", ".join(red) or "none")], 0.0,
                 note="; ".join(red.get(judge, [])))


def rescue_run(bed, start, file, out):
    """The two commands on the flash `start`; the files in `out`; the bench."""
    folder = bed.folder("before")
    bench = RescueBench(bed, start, [bed.status(), ("rescue", ["rescue", folder, "--owon-file", file], T.RUNS_ON)], start=T.M.Start.UPDATE_FILE)
    bed.made_backup("before", bench)
    try:
        bench.run()
    finally:
        for number, (name, _args, _end) in enumerate(bench.commands, 1):
            said = bed.folder("%d.out" % number)
            if os.path.exists(said):
                shutil.copy(said, os.path.join(out, name + ".txt"))
    for name, data in (("start.bin", start), ("end.bin", bytes(bench.r.flash)), ("ops.json", json.dumps(bench.r.ops).encode())):
        with open(os.path.join(out, name), "wb") as f:
            f.write(data)
    return bench


def main():
    p = argparse.ArgumentParser(description="reowon.mjs rescue against the RAM loader image on chip models (see the head of this file).", allow_abbrev=False)
    for name in ("elf", "flash", "file", "out"):
        p.add_argument(name)
    p.add_argument("--put-loader", action="store_true")
    a = p.parse_args()
    heavy_guard("ramloader_e2e_rescue.py", "wt -- python3 installer/cli/ramloader_e2e_rescue.py ELF FLASH FILE OUT")
    for path in (a.elf, a.flash, a.file):
        if not os.path.isfile(path):
            p.error("no such file: %s" % path)
    if T.NODE is None:
        p.error("node is not installed")
    with open(a.flash, "rb") as f:
        start = f.read()
    if len(start) != T.M.FLASH_SIZE:
        p.error("%s has %d bytes, not %d" % (a.flash, len(start), T.M.FLASH_SIZE))
    try:
        app = app_of(a.file)
    except ValueError as err:
        p.error(str(err))
    begin = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="ramloader_e2e_rescue.") as work:
        bed = T.Bed.of_elf(a.elf, None, None, work)
        loader_there = loader_start.app_section(bed.loader[0])[:loader_start.START_CODE_BYTES + len(bed.loader[0])]
        if a.put_loader:
            start = T.updated_flash(start, bed.loader[0])
        elif start[APP_AT:APP_AT + len(loader_there)] != loader_there:
            p.error("the app area of %s does not hold the start code and the loader of %s (a dump from before the update: --put-loader)" % (a.flash, a.elf))
        os.mkdir(a.out)
        bench = rescue_run(bed, start, os.path.abspath(a.file), a.out)
        if not bed.log.failed():
            judge_all(bed.log, start, bytes(bench.r.flash), bench.r.ops, app)
        good = bench.finished and not bed.log.failed()
    print("VERDICT ramloader_e2e_rescue %s (%.0f s)" % ("PASS" if good else "FAIL", time.monotonic() - begin))
    return 0 if good else 1


if __name__ == "__main__":
    sys.exit(main())
