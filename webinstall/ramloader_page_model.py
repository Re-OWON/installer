#!/usr/bin/env python3
"""The loader of common/ramloader_model.py on its virtual clock, for the cases of the page on a scope with a flash chip that the loader does not read
(ramloader_page_unread_cases.mjs): the program ramloader-host has no chip IDs. Reads one JSON object: jedec_drive, jedec_fpga (hex), spi1_quiet,
names ([offset, text] in the internal flash) and, where they are not the default, flash_kb (of the processor), layout (of ramloader_model.Unit),
original_app (a way back that was cut behind the app);
then requests, one JSON object per line: {op: send, data} | {op: advance, s} | {op: reopen}. Writes one JSON line for each: {t, data} (bytes as hex),
the first one with the pin of the model. Opens no port and no file. Exit 0 at the end of the input, 2 on an argument."""
import json
import os
import struct
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "common"))
import ramloader_model as M  # noqa: E402


def main():
    if len(sys.argv) > 1:
        print(__doc__, file=sys.stderr)
        return 2
    chips = json.loads(sys.stdin.readline())
    unit = M.Unit.small(chips.get("layout", "original"))
    unit.jedec_drive, unit.jedec_fpga, unit.spi1_quiet = bytes.fromhex(chips["jedec_drive"]), bytes.fromhex(chips["jedec_fpga"]), chips["spi1_quiet"]
    for at, text in chips["names"]:
        unit.memory["internal"][at:at + 20] = text.encode().ljust(20, b"\0")
    if chips.get("original_app"):                       # the bootloader is ours still, the record of our app is gone
        unit.memory["internal"][M.RECORD_AT:M.RECORD_AT + len(M.RECORD_MAGIC)] = bytes(len(M.RECORD_MAGIC))
        struct.pack_into("<II", unit.memory["internal"], M.ORIGINAL_APP_AT, M.RAM_END, M.flashmap.ORIGINAL_APP_BASE + 0x101)
    if "flash_kb" in chips:
        unit.set_flash_kb(chips["flash_kb"])
    port = M.EmuPort(unit)
    print(json.dumps({"pin": port.pin_text}), flush=True)
    for line in sys.stdin:
        request, data = json.loads(line), b""
        if request["op"] == "send":
            port.send(bytes.fromhex(request["data"]))
        elif request["op"] == "advance":
            data = port.receive(request["s"])
        else:
            port.reopen()
        print(json.dumps({"t": port.now(), "data": data.hex()}), flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
