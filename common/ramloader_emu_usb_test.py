#!/usr/bin/env python3
"""Test: the host tools and the ARM image of the RAM loader meet. Unicorn runs the real loader image (ramloader_emu.py: the USB core
model and a PC that enumerates the serial port), the PC sends HELLO and IMAGE, and what the image answers is judged by the code of the
tools (through node): Hello of rl_session.js reads the HELLO reply, and the IMAGE reply must equal the pin that ramloader_pin.py
computes from the same ELF + .bin (the rule of Link.requirePinnedImage of rl_wire.js, run on the replies of the image). The program
ramloader-host cannot stand in for the image here: it has no USB block, no registers and no ARM code. The planted run changes one byte
of the read-only part after the load: the same comparison must fail. RESET and OFF, each in its own run: the reply arrives, then the
image writes SYSRESETREQ to AIRCR / drives the power hold PA1 low, and nothing before that.
From the last packet of the reply taken by the PC to the action at least LINGER_MS pass on the loader's counter, and not much more: a
port that goes at once takes the answer with it before the page has read it (run.rs LINGER_CYCLES).
Each again with a PC that asks for the reply LATE_POLLS polls of the loader late (`LateHost`): the action still follows the reply. This
is the case that fails on an image that acts as soon as the reply is in the endpoint (run.rs without its wait for `sent`).

  ramloader_emu_usb_test.py [ELF]      ELF default: ramloader/target/thumbv7em-none-eabi/release/hds307s-ramloader, first brought
                                       up to date by `cargo build --release --bin hds307s-ramloader` in hds307s/ramloader.
Needs node, unicorn and arm-none-eabi-objcopy / -nm. No port is opened, no scope is touched. Prints `PASS|FAIL name`, then `VERDICT`."""
import os
import re
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)   # -I drops the script dir from sys.path
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "flash"))
import ramloader_emu as E  # noqa: E402
import ramloader_pin as P  # noqa: E402
from loader_on_pty import wire  # noqa: E402
from usb_host_emu import POWER_HOLD_LOW, RESET_REQUEST, FrameHost, area_problems, judged  # noqa: E402

LOADER = os.path.join(HERE, "..", "ramloader")
ELF = os.path.join(LOADER, "target", "thumbv7em-none-eabi", "release", "hds307s-ramloader")
VERSION_SRC = os.path.join(LOADER, "src", "image_header.rs")
CARGO = os.path.expanduser("~/.cargo/bin/cargo")
DRIVE_JEDEC = bytes([0xC8, 0x40, 0x17])        # the NOR of boot_own_app_emu.Nor that ramloader_emu.py gives the loader


LINGER_MS, LINGER_MORE_MS, CYCLES_PER_MS = 200, 20, 120_000
LATE_POLLS = 200                               # far below SEND_DEADLINE_CYCLES of run.rs (5 s), far above the one poll of `Host`


class LateHost(FrameHost):
    """A PC that leaves every reply in the endpoint for LATE_POLLS polls of the loader before it asks for it."""

    def exchange(self, kind_name, payload):
        usb, left = self.usb, [LATE_POLLS]
        take = usb.read_in

        def late(ep):
            left[0] -= ep == 2
            return take(ep) if left[0] < 0 else None

        usb.read_in = late
        yield from super().exchange(kind_name, payload)
        usb.read_in = take


def session(image, plant=None):
    """One run of the image with a PC that sends HELLO and IMAGE: the FrameHost after the run, the payload of each reply by request kind."""
    host = FrameHost([("HELLO", bytes([wire().PROTOCOL])), ("IMAGE", b"")])
    run = E.run_image(image, dict(E.CLEAN), host=host, plant=plant)
    payloads = {kind & ~wire().REPLY_FLAG: data for kind, _, data in host.replies}
    return run, host, payloads


def ending_problems(image, kind_name, action, host_type=FrameHost):
    """One run HELLO, STATUS, then `kind_name` (RESET or OFF): its reply arrives and `action` follows it, as the only one."""
    requests = [("HELLO", bytes([wire().PROTOCOL])), ("STATUS", b""), (kind_name, b"")]
    host = host_type(requests, await_action=True)
    run = E.run_image(image, dict(E.CLEAN), host=host)
    problems = ["host: " + host.error] if host.error else []
    answered = [(kind & ~wire().REPLY_FLAG, len(data)) for kind, _, data in host.replies[2:]]
    if answered != [(wire().KINDS[kind_name], 0)]:
        problems.append("no empty %s reply, but %s (the run ended: %s)" % (kind_name, answered, run.r.st["stop"]))
    if host.actions != [(action, len(requests))]:
        problems.append("expected after reply %d: %s; seen (action, replies before it): %s" % (len(requests), action, host.actions or "none"))
    lingered_ms = None if host.lingered is None else host.lingered / CYCLES_PER_MS
    if lingered_ms is None or not LINGER_MS <= lingered_ms <= LINGER_MS + LINGER_MORE_MS:
        problems.append("%s ms from the last packet taken to the action, expected %d to %d" % (
            None if lingered_ms is None else "%.1f" % lingered_ms, LINGER_MS, LINGER_MS + LINGER_MORE_MS))
    if run.r.reset != (kind_name == "RESET"):
        problems.append("the run ended by %s" % run.r.st["stop"])
    return problems


def loader_version():
    found = re.search(r"pub const LOADER_VERSION: u16 = (\d+);", open(VERSION_SRC).read())
    return int(found[1])


class Verdict:
    def __init__(self):
        self.failed = 0

    def check(self, name, problems):
        self.failed += bool(problems)
        print("%s %s" % ("FAIL" if problems else "PASS", name))
        for text in problems:
            print("    " + text)


def reached(run, host, payloads):
    problems = ["host: " + host.error] if host.error else []
    for kind in ("HELLO", "IMAGE"):
        if wire().KINDS[kind] not in payloads:
            problems.append("no %s reply (the run ended: %s)" % (kind, run.r.st["stop"]))
    return problems


def hello_problems(hello):
    problems = []
    if hello["version"] != loader_version():
        problems.append("loader version %d, the source says %d" % (hello["version"], loader_version()))
    if hello["unfinished"]:
        problems.append("unfinished areas %s on a loader that wrote nothing" % hello["unfinished"])
    if hello["jedec_drive"] != DRIVE_JEDEC.hex():
        problems.append("drive JEDEC id %s, the emulated NOR has %s" % (hello["jedec_drive"], DRIVE_JEDEC.hex()))
    return problems + area_problems(hello)


def run_test(elf):
    started, verdict = time.time(), Verdict()
    with tempfile.TemporaryDirectory(prefix="ramloader_emu_usb.") as work:
        image = E.build_image(elf, work)
        bin_path = os.path.join(work, "image.bin")
        with open(bin_path, "wb") as f:
            f.write(image)
        pin_line = P.pin_of_build(elf, bin_path)
    print("image %d B, pin: %s" % (len(image), pin_line.strip()))

    run, host, payloads = session(image)
    problems = reached(run, host, payloads)
    verdict.check("HELLO and IMAGE answered by the image", problems)
    if problems:
        return verdict, started
    tools = judged(payloads[wire().KINDS["HELLO"]], payloads[wire().KINDS["IMAGE"]], pin_line)
    pin, shown = tools["pin"], tools["image"]
    verdict.check("HELLO reply read by Hello of rl_session.js", hello_problems(tools["hello"]))
    verdict.check("IMAGE reply equals the pin of the same ELF + .bin",
                  [] if shown == pin else ["the image says %s; the pin says %s" % (shown, pin)])
    verdict.check("Link.requirePinnedImage takes the image", [tools["refusal"]] if tools["refusal"] else [])
    verdict.check("no flash write while the PC says HELLO and IMAGE", ["FMC writes %s" % run.mon.fmc_writes] if run.mon.fmc_writes else [])

    last = pin["read_only_length"] - 1
    plant = (last, image[last] ^ 0x01)
    run2, host2, payloads2 = session(image, plant)
    problems = reached(run2, host2, payloads2)
    verdict.check("planted run: the image still answers HELLO and IMAGE", problems)
    if not problems:
        tools2 = judged(payloads2[wire().KINDS["HELLO"]], payloads2[wire().KINDS["IMAGE"]], pin_line)
        shown2 = tools2["image"]
        same = dict(shown2, read_only_crc=pin["read_only_crc"]) == pin
        verdict.check("planted byte at +%d: only the read-only CRC differs from the pin" % plant[0],
                      [] if same and shown2 != pin else ["the image says %s; the pin says %s" % (shown2, pin)])
        verdict.check("planted byte: Link.requirePinnedImage refuses the image", [] if tools2["refusal"] else ["the tools took the changed image"])

    verdict.check("RESET: the reply arrives, then SYSRESETREQ is written to AIRCR", ending_problems(image, "RESET", RESET_REQUEST))
    verdict.check("OFF: the reply arrives, then PA1 (power hold) goes low", ending_problems(image, "OFF", POWER_HOLD_LOW))
    verdict.check("RESET, reply asked for %d polls late: SYSRESETREQ still follows it" % LATE_POLLS,
                  ending_problems(image, "RESET", RESET_REQUEST, LateHost))
    verdict.check("OFF, reply asked for %d polls late: PA1 still goes low after it" % LATE_POLLS,
                  ending_problems(image, "OFF", POWER_HOLD_LOW, LateHost))
    return verdict, started


def main(argv):
    elf = argv[0] if argv else os.environ.get("RAMLOADER_ELF", ELF)
    if elf == ELF:   # always: an ELF left by an older commit was tested once in place of this source
        subprocess.run([CARGO, "build", "--release", "--bin", "hds307s-ramloader"], cwd=LOADER, check=True)
    verdict, started = run_test(elf)
    print("VERDICT ramloader_emu_usb_test %s (%.1f s)" % ("FAIL" if verdict.failed else "PASS", time.time() - started))
    return 1 if verdict.failed else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
