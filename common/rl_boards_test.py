#!/usr/bin/env python3
"""The table of rl_boards.js is that of the firmware tools (firmware/toolchain/flash/boards.json), rows in the same order. The fault: the
installer knows other boards than the tools that made the release files, so an owner is told that the file is for a board this installer does
not know, or the page offers no file for the scope. Node is needed: without it the test FAILS, it never skips. Writes nothing.
Run: python3 -I common/rl_boards_test.py. Exit code: 0 the same table, 1 another one or no node, 2 an argument."""
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
OURS, THEIRS = os.path.join(HERE, "rl_boards.js"), os.path.join(HERE, "..", "firmware", "toolchain", "flash", "boards.json")


def main():
    if len(sys.argv) > 1:
        print(__doc__, file=sys.stderr)
        return 2
    run = subprocess.run(["node", "-p", "JSON.stringify(require(process.argv[1]), null, 1)", OURS], stdout=subprocess.PIPE, text=True, check=True)
    with open(THEIRS, encoding="utf-8") as f:
        ours, theirs = run.stdout.splitlines(), json.dumps(json.load(f), indent=1, ensure_ascii=False).splitlines()
    if ours != theirs:
        first = next((pair for pair in zip(ours, theirs) if pair[0] != pair[1]), (f"{len(ours)} lines", f"{len(theirs)} lines"))
        print(f"RL_BOARDS_TEST FAIL: rl_boards.js has {first[0].strip()!r} where boards.json of the firmware has {first[1].strip()!r}")
        return 1
    print("RL_BOARDS_TEST PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
