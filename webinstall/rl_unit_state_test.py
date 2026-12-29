#!/usr/bin/env python3
"""The state of a unit read from its flash (rl_restore.js readUnitState) against the engine of the loader: runs the cases of
rl_unit_state_test.mjs on the program ramloader-host (built here) through the rig of the page tests. Without node the test FAILS (it
never skips).
Reads: rl_restore.js, the page's core files, the modules of ramloader_page_test.py.
Writes: a temporary directory (oracle, page, chip files) and the build of ramloader-host in ramloader/target. Opens no port.
Exit codes: 0 every case passed, 1 a case failed, node is missing or the run took too long, 2 an argument (it takes none).
Run: python3 -I installer/webinstall/rl_unit_state_test.py (cwd hds307s/). RL_PAGE_CASE = a part of a case name runs those cases alone."""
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


def main():
    argparse.ArgumentParser(description=__doc__.split("\n")[0]).parse_args()
    node = shutil.which("node")
    if node is None:
        print("FAIL: node is not installed; rl_unit_state_test.py runs rl_restore.js under node and never skips")
        return 1
    program = T.build_program()
    pin = T.loader_pin(program)
    with tempfile.TemporaryDirectory() as directory:
        oracle = os.path.join(directory, "oracle.json")
        with open(oracle, "w") as f:
            json.dump(T.oracle(pin), f)
        command = [node, os.path.join(HERE, "rl_unit_state_test.mjs"), T.page_for_the_program(directory, pin), oracle, program,
                   os.path.join(directory, "chips")]
        try:
            return subprocess.run(command, timeout=T.NODE_SECONDS, check=False).returncode
        except subprocess.TimeoutExpired:
            print(f"\nFAIL: stopped after {T.NODE_SECONDS} s in the case that the line above names", flush=True)
            return 1


if __name__ == "__main__":
    sys.exit(main())
