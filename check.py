#!/usr/bin/env python3
"""Every check of this repository that needs no scope, the same on GitHub and on a PC.

    python3 -I check.py        takes no argument

The web page put together and judged (site/), the loader built for the chip, the Rust tests of ramloader/ and agreement/, every
*_test.py of flash/ and ramlaunch/. Needs firmware/, `npm ci` here and in ramlaunch/, rustup, node and the binutils of arm-none-eabi.
Writes the target/ directories of cargo and temporary directories. One line per check, the output of a failed one below its line.
The last line is VERDICT check PASS|FAIL. Exit 0 = PASS, 1 = FAIL, 2 = wrong usage.
"""
import concurrent.futures
import os
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
CARGO = os.path.expanduser("~/.cargo/bin/cargo")
PC = ("--target", "x86_64-unknown-linux-gnu")
# These import emulator modules that the firmware repository does not hold (.github/workflows/page.yml names them too).
NEED_EMULATOR = {"flash/ramloader_e2e_end_test.py", "flash/ramloader_e2e_stall_test.py", "flash/ramloader_emu_usb_test.py"}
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
        return passed("site_make", sys.executable, "site/site_make.py", out) and passed("site_check", sys.executable, "site/site_check.py", out)


def python_tests():
    tests = sorted("%s/%s" % (d, f) for d in ("flash", "ramlaunch") for f in os.listdir(os.path.join(HERE, d)) if f.endswith("_test.py"))
    for name in tests:
        if name in NEED_EMULATOR:
            print("NOT RUN %s: needs emulator modules that are not in firmware/" % name)
    with concurrent.futures.ThreadPoolExecutor(AT_ONCE) as pool:
        return list(pool.map(lambda name: passed(name, sys.executable, "-I", name), [name for name in tests if name not in NEED_EMULATOR]))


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
