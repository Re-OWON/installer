#!/usr/bin/env python3
"""The Web Serial page of the RAM loader (install.html) under node: its core (the files that its script tags name) runs against the
engine of the loader (the program ramloader-host, built here) through a fake navigator.serial, a virtual clock and a fake backup folder
(ramloader_page_test.mjs, ramloader_page_harness.mjs and the ramloader_page_*_cases.mjs).
This wrapper holds what only Python can say (the oracle, a temporary file for the node run): the format of REOWON.UPP, files of it built by
update_file.py, and the pin of the program. Without node the test FAILS (it never skips).
Reads: install.html and its core files, the modules named. Writes: a temporary directory (oracle, page, chip files) and the build of
ramloader-host in ramloader/target. Opens no port. Exit: 0 PASS, 1 FAIL, 97 refused on a machine that is not the build host (heavy_guard.py).
Run: python3 -I installer/webinstall/ramloader_page_test.py (cwd hds307s/)."""
import json
import os
import random
import shutil
import struct
import subprocess
import sys
import tempfile
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "common"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "package"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "bitstream"))
import flashmap  # noqa: E402
from heavy_guard import heavy_guard  # noqa: E402
import update_file as packer  # noqa: E402
import ramloader_pin as P  # noqa: E402
from loader_on_pty import build_program, loader_pin, made_up_app, made_up_fpga  # noqa: E402
from update_file_test import PARTS, without_part  # noqa: E402
from ramloader_pin_test import DAMAGED  # noqa: E402     both parsers refuse the same lines

COMMIT = "0123456789abcdef0123456789abcdef01234567"
NODE_SECONDS = 240           # about 4 times the run of all cases on a PC with other work (50 to 80 s), so only a run that hangs reaches it
STOP_SECONDS = 10            # for a run told to stop: it names its open cases at once
BOOT_WRITE_S = 4.0           # the write of the bootloader after COMMIT on the clock of the rig (a stand-in: not measured)


def upp_case(name, data):
    """A file and what `packer.parse` says of it: the fields, or the text of its refusal."""
    try:
        package = packer.parse(data)
    except ValueError as err:
        return {"name": name, "hex": data.hex(), "error": str(err)}
    return {"name": name, "hex": data.hex(), "commit": package.commit, "load_address": package.load_address,
            "parts": [{"length": len(part), "crc": zlib.crc32(part)} for part in (package.loader, package.bootloader, package.app, package.fpga.image, package.restore)],
            "image_id": package.fpga.image_id, "map_rev": package.fpga.map_rev}


def upp_cases():
    app, image = made_up_app(3000, 21), made_up_fpga(70000, 22)
    loader, bootloader = random.Random(23).randbytes(900), random.Random(24).randbytes(1100)
    good = packer.build(packer.Package(COMMIT, flashmap.APP_BASE, loader, bootloader, app, packer.Fpga(image, 0x1234, 3), made_up_fpga(15000, 24), "parallel"))
    bad_image = bytearray(good)
    bad_image[-1] ^= 1
    bad_header = bytearray(good)
    bad_header[40] ^= 1
    return [upp_case("app and fpga", good), upp_case("last byte changed", bytes(bad_image)),
            upp_case("header changed", bytes(bad_header)), upp_case("cut short", good[:50]), upp_case("longer", good + b"\0"),
            upp_case("other version", good[:8] + struct.pack("<I", 1) + good[12:]),
            *(upp_case("empty " + name, without_part(good, i)) for i, name in enumerate(PARTS))]


def oracle(pin):
    """What the cases cannot know from the page: the update file as update_file.py has it, the pin of the program and damaged pins."""
    return {
        "upp": {"magic": packer.MAGIC.decode(), "fields": packer.FIELDS.size, "header": packer.HEADER, "version": packer.VERSION},
        "upp_cases": upp_cases(),
        "image": {"numbers": P.parse(json.dumps(pin))._asdict(), "pin": json.dumps(pin), "damaged": DAMAGED,
                  "changed_crc": "%08x" % (int(pin["read_only_crc"], 16) ^ 0xFFFFFFFF)},
        "boot_write_s": BOOT_WRITE_S, "original_app_at": flashmap.ORIGINAL_APP_BASE - flashmap.FLASH_BASE,
    }


def page_for_the_program(directory, pin):
    """The page with the pin of the program's image, as ramloader_pin.py would write it: the cases run the page as it is after a pin."""
    with open(os.path.join(HERE, "install.html")) as f:
        page = P.page_with_pin(f.read(), json.dumps(pin))
    path = os.path.join(directory, "install.html")
    with open(path, "w") as f:
        f.write(page)
    return path


def run_node(command, **options):
    """subprocess.run of a run of the cases. After NODE_SECONDS it is told to stop: it names the cases that had not ended, and its return code is 1."""
    with subprocess.Popen(command, **options) as run:
        try:
            out, _ = run.communicate(timeout=NODE_SECONDS)
        except subprocess.TimeoutExpired:
            print(f"\nFAIL: stopped after {NODE_SECONDS} s", flush=True)
            run.terminate()
            try:
                out, _ = run.communicate(timeout=STOP_SECONDS)
            except subprocess.TimeoutExpired:
                run.kill()
                out, _ = run.communicate()
        return subprocess.CompletedProcess(command, run.returncode, out)


def main():
    heavy_guard("ramloader_page_test.py", "wt -- python3 -I installer/webinstall/ramloader_page_test.py")
    node = shutil.which("node")
    if node is None:
        print("FAIL: node is not installed; ramloader_page_test.py runs the page's core under node and never skips")
        return 1
    program = build_program()
    pin = loader_pin(program)
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "oracle.json")
        with open(path, "w") as f:
            json.dump(oracle(pin), f)
        run = run_node([node, os.path.join(HERE, "ramloader_page_test.mjs"), page_for_the_program(tmp, pin), path, program, os.path.join(tmp, "chips")])
    return run.returncode


if __name__ == "__main__":
    sys.exit(main())
