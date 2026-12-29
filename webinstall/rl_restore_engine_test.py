#!/usr/bin/env python3
"""The way back to the original firmware (rl_restore.js) against the engine of the loader: the cases of rl_restore_engine_test.mjs run on
the program ramloader-host (built here) through the rig of the page tests. Then two mutants of rl_restore.js (the order of the streams,
no original flag on WRITE) must each fail the first case on the engine. Without node the test FAILS (it never skips).
Reads: rl_restore.js, the page's core files, the modules of ramloader_page_test.py; with --real DIR the file internal.bin of that backup.
Writes: a temporary directory (oracle, page, chip files, the mutants) and the build of ramloader-host in ramloader/target. Opens no port.
Run: python3 -I installer/webinstall/rl_restore_engine_test.py [--real BACKUP_DIR]
(cwd hds307s/). --real runs one case, first install, restore and install again, on the internal flash of a real backup."""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "common"))
import ramloader_page_test as T  # noqa: E402

FIRST_CASE = ("restore: first install, restore, install again: the flash, the status page, the calibration and FPGA slot A "
              "equal the start")
# name, the text of rl_restore.js, what it becomes, the refusal of the loader that fails the case
MUTANTS = [
    ("the bootloader before the app", 'const ORDER = ["fpga_a", "app", "boot"];', 'const ORDER = ["fpga_a", "boot", "app"];',
     "AssertionError [ERR_ASSERTION]: The loader is not ready for writing"),
    ("no original flag on WRITE", 'session.stream("WRITE", area, ORIGINAL_FLAG, start, data)', 'session.stream("WRITE", area, 0, start, data)',
     "AssertionError [ERR_ASSERTION]: The loader has not checked this data yet"),
]


def run_cases(node, tmp, name, restore_js, real=None, only=None, wanted=None):
    """The return code of one node run of the cases on chip files of their own. `wanted`: the run is of a mutant and counts as failed (not 0)
    only when the case `only` failed with a line that holds this text."""
    quiet = wanted is not None
    command = [node, os.path.join(HERE, "rl_restore_engine_test.mjs"), tmp["page"], tmp["oracle"], tmp["program"],
               os.path.join(tmp["dir"], "chips_" + name), restore_js] + ([os.path.abspath(real)] if real else [])
    env = dict(os.environ, RL_PAGE_CASE=only or "")
    run = T.run_node(command, env=env, stdout=subprocess.PIPE if quiet else None, text=True)
    if quiet:           # a mutant: its case has run and failed with this refusal of the loader
        lines = run.stdout.splitlines()
        if "FAIL " + only not in run.stdout or not any(wanted in line for line in lines):
            print(run.stdout)
            return 0
    return run.returncode


def mutant_path(directory, index, old, new):
    """rl_restore.js with `old` replaced, loading its two modules from this directory."""
    with open(os.path.join(HERE, "..", "common", "rl_restore.js")) as f:
        text = f.read()
    assert text.count(old) == 1, old
    path = os.path.join(directory, f"rl_restore_mutant{index}.js")
    with open(path, "w") as f:
        f.write(text.replace(old, new).replace('require("./', 'require("' + os.path.join(HERE, "..", "common") + "/"))
    return path


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n")[0])
    parser.add_argument("--real", metavar="BACKUP_DIR", help="one run on the internal.bin of this backup instead of the cases")
    args = parser.parse_args()
    node = shutil.which("node")
    if node is None:
        print("FAIL: node is not installed; rl_restore_engine_test.py runs rl_restore.js under node and never skips")
        return 1
    program = T.build_program()
    pin = T.loader_pin(program)
    with tempfile.TemporaryDirectory() as directory:
        tmp = {"dir": directory, "program": program, "oracle": os.path.join(directory, "oracle.json"), "page": T.page_for_the_program(directory, pin)}
        with open(tmp["oracle"], "w") as f:
            json.dump(T.oracle(pin), f)
        code = run_cases(node, tmp, "cases", os.path.join(HERE, "..", "common", "rl_restore.js"), real=args.real)
        if code or args.real:
            return code
        for index, (name, old, new, wanted) in enumerate(MUTANTS):
            if run_cases(node, tmp, f"mutant{index}", mutant_path(directory, index, old, new), only=FIRST_CASE, wanted=wanted) == 0:
                print(f"FAIL: the mutant '{name}' does not fail the case '{FIRST_CASE}' with '{wanted}'")
                return 1
            print(f"mutant '{name}': fails the first case")
    return 0


if __name__ == "__main__":
    sys.exit(main())
