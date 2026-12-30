#!/usr/bin/env python3
"""Screenshots of the drawing of install.html: the states of the page that BUILDERS of ramloader_page_shots.mjs names
(the start of the loader, backup, install, first install, the way back and the original app over the loader, their ends and failures), each at 1400 and
400 px, light and dark (headless Chrome from file://; a console error or a page wider than its window fails the run).
STATE...: only these states, a few per run, because node
is stopped after NODE_SECONDS; none = every state. Reads: install.html, the oracle of ramloader_page_test.py. Writes the PNG files into
the directory given, HTML copies and chip files into a temporary directory and the build of ramloader-host in ramloader/target. Opens no serial port.
Exit code 0 = every picture is written, 1 = anything else.
Run: python3 -I installer/webinstall/ramloader_page_shots.py OUTDIR [STATE...]"""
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

NODE_SECONDS = 170


def main():
    node, chrome = shutil.which("node"), shutil.which("google-chrome") or shutil.which("chromium")
    if node is None or chrome is None or len(sys.argv) < 2 or sys.argv[1].startswith("-"):
        print("usage: ramloader_page_shots.py OUTDIR [STATE...] (needs node and google-chrome)")
        return 1
    program = T.build_program()
    pin = T.loader_pin(program)
    with tempfile.TemporaryDirectory() as tmp:
        oracle = os.path.join(tmp, "oracle.json")
        with open(oracle, "w") as f:
            json.dump(T.oracle(pin), f)
        run = subprocess.run([node, os.path.join(HERE, "ramloader_page_shots.mjs"), T.page_for_the_program(tmp, pin), oracle,
                              program, os.path.join(tmp, "chips"), os.path.abspath(sys.argv[1]), os.path.join(tmp, "html"), chrome,
                              *sys.argv[2:]], timeout=NODE_SECONDS, check=False)
    return run.returncode


if __name__ == "__main__":
    sys.exit(main())
