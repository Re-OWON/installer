#!/usr/bin/env python3
"""Every check of this repository that needs no scope, the same on GitHub and on a PC.

    python3 -I check.py        takes no argument

The web page put together and judged, the loader built for the chip, the Rust tests of ramloader/ and agreement/, every
*_test.py of webinstall/, common/ and cli/. Needs firmware/, `npm ci` in cli/, rustup, node and the binutils of arm-none-eabi.
Writes the target/ directories of cargo and temporary directories. One line per check, the output of a failed one below its line.
The last line is VERDICT check PASS|FAIL. Exit 0 = PASS, 1 = FAIL, 2 = wrong usage.
"""
import concurrent.futures
import glob
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CARGO = os.path.expanduser("~/.cargo/bin/cargo")
PC = ("--target", "x86_64-unknown-linux-gnu")
# Not run here, with the reason (.github/workflows/page.yml names them too).
EMULATOR = "needs emulator modules that are not in firmware/"
NOT_RUN = {"cli/ramloader_e2e_end_test.py": EMULATOR, "cli/ramloader_e2e_stall_test.py": EMULATOR, "common/ramloader_emu_usb_test.py": EMULATOR,
           "webinstall/web_install_test.py": "needs a release and Chrome, by hand"}
AT_ONCE = min(4, os.cpu_count() or 1)       # the Python tests mostly wait for a pseudo terminal


def passed(name, *command, cwd="."):
    """Runs one check and prints its line; True = it ended with 0."""
    started = time.monotonic()
    run = subprocess.run(command, cwd=os.path.join(HERE, cwd), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         text=True, errors="replace")
    line = "%s %s (%.0f s)" % ("FAIL" if run.returncode else "PASS", name, time.monotonic() - started)
    print(line + ("\n" + run.stdout if run.returncode else ""), flush=True)
    return run.returncode == 0


def site():
    with tempfile.TemporaryDirectory() as tmp:
        out = os.path.join(tmp, "site")
        return passed("site_make", sys.executable, "webinstall/site_make.py", out) and passed("site_check", sys.executable, "webinstall/site_check.py", out)


def python_tests():
    tests = sorted(f for d in ("webinstall", "common", "cli") for f in glob.glob(d + "/*_test.py", root_dir=HERE))
    for name in tests:
        if name in NOT_RUN:
            print("NOT RUN %s: %s" % (name, NOT_RUN[name]))
    with concurrent.futures.ThreadPoolExecutor(AT_ONCE) as pool:
        return list(pool.map(lambda name: passed(name, sys.executable, "-I", name), [name for name in tests if name not in NOT_RUN]))


def main(args):
    if args:
        print(__doc__.strip(), file=sys.stderr)
        return 2
    results = [
        site(),
        passed("ramloader build", CARGO, "build", "--release", cwd="ramloader"),
        passed("ramloader tests", CARGO, "test", *PC, cwd="ramloader"),
        passed("ramloader-host tests", CARGO, "test", "--release", "-p", "ramloader-host", *PC, cwd="ramloader"),
        passed("agreement tests", CARGO, "test", cwd="agreement"),
        *python_tests(),
    ]
    print("VERDICT check %s" % ("PASS" if all(results) else "FAIL"))
    return 0 if all(results) else 1


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
