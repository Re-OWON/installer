#!/usr/bin/env python3
"""The pin of the RAM loader: ramloader_pin.py (pin line, pin file, the page's line, the write command on a small ELF made here) and the
rule of the JavaScript core (Link.ask of rl_wire.js, which the page and reowon.mjs share) that WRITE, BOOT and COMMIT leave the host only
toward the pinned loader image. The loader is the program ramloader-host behind a Session (rl_session_rig.py). The pin file beside the
tool: reowon_test.py. Reads: ramloader.pin, install.html, the core, ramloader/. Writes: temporary directories and the build of
ramloader-host in ramloader/target. Opens no port of a scope. Needs node and arm-none-eabi-as, -ld, -objcopy, -nm; without them it FAILS.
Run: python3 -I installer/common/ramloader_pin_test.py (cwd hds307s/). Exit code: 0 all passed, 1 a case failed, 2 an argument."""
import contextlib
import hashlib
import io
import json
import os
import struct
import subprocess
import sys
import tempfile
import time
import traceback
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import ramloader_header as H  # noqa: E402
import ramloader_pin as P  # noqa: E402
from loader_on_pty import made_up_bootloader, payload_of, running_image, wire, with_payload  # noqa: E402
from rl_session_rig import (  # noqa: E402
    INSTALLER, NODE, Core, CoreError, copy_core, raises, refusal, refused, save)

IMAGE = P.LoaderImage(22504, 0x5A17C3E8, 22400, 0x90D2461B)            # made up
PIN = P.pin_text("5e" * 32, IMAGE)
GOOD = json.loads(PIN)


def changed(**fields):
    return json.dumps({**GOOD, **fields})


DAMAGED = {
    "empty": "", "cut": PIN[:-9], "not JSON": "sha256", "a list": "[]", "null": "null",
    "a field missing": json.dumps({k: v for k, v in GOOD.items() if k != "header_crc"}),
    "a field more": changed(note=1), "short sha256": changed(sha256="5e" * 31), "sha256 a number": changed(sha256=5), "CRC a number": changed(header_crc=5),
    "CRC with a sign": changed(read_only_crc="+1234567"), "CRC null": changed(read_only_crc=None), "length text": changed(image_length="22504"),
    "length true": changed(read_only_length=True), "length above the limit": changed(image_length=H.MAX_LEN + 4),
    "read-only part longer than the image": changed(read_only_length=GOOD["image_length"] + 4), "read-only part without a header": changed(read_only_length=0),
}


# ---- the pin line and the page ----
def test_pin_line_round_trip_and_damage():
    assert P.parse(PIN) == IMAGE and P.parse(PIN + "\n") == IMAGE
    for name, text in DAMAGED.items():
        assert "damaged" in str(raises(P.NotPinned, lambda text=text: P.parse(text), "nothing is written")), name
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "ramloader.pin")
        raises(P.NotPinned, lambda: P.read(path), "No loader image is pinned")
        open(path, "wb").write(b"\xff\x00")
        raises(P.NotPinned, lambda: P.read(path), "damaged")
        raises(P.NotPinned, lambda: P.read(tmp), "cannot be read")


def test_page_line():
    page = "a\nconst LOADER_PIN = null;\nb\n"
    pinned = P.page_with_pin(page, PIN)
    assert P.page_pin(page) is None and P.page_pin(pinned) == PIN and P.page_with_pin(pinned, None) == page
    raises(P.Failure, lambda: P.page_pin("nothing here"), "0 lines")
    raises(P.Failure, lambda: P.page_with_pin(page + page, PIN), "2 lines")


def test_the_page_and_the_file_in_the_tree_hold_the_same_pin():
    with open(P.PAGE_FILE) as f:
        in_page = P.page_pin(f.read())
    in_file = open(P.PIN_FILE).read().rstrip("\n") if os.path.exists(P.PIN_FILE) else None
    assert in_page == in_file, "ramloader.pin and LOADER_PIN of install.html differ: write both with ramloader_pin.py"
    if in_file is not None:
        P.parse(in_file)


# ---- the command on a small build ----
SOURCE = """
.section .head,"a"
.word 0x%08x
.hword %d, %d
.word 0x%08x, 41, _image_end - 0x%08x, 0, 0, 0
.word 0x12345678, 0xCAFED00D
.section .data,"aw"
.word %d
"""
SCRIPT = "SECTIONS { . = 0x%08x; .head : { *(.head) } .data : { %s *(.data) } _image_end = .; }"


def build(directory, name, value=7, end="_sdata = .;"):
    """A small ELF with a loader header and its finished .bin; returns both paths and the image."""
    path = os.path.join(directory, name)
    with open(path + ".s", "w") as f:
        f.write(SOURCE % (H.MAGIC, H.FORMAT, H.LEN, H.LINK_ADDR, H.LINK_ADDR, value))
    with open(path + ".x", "w") as f:
        f.write(SCRIPT % (H.LINK_ADDR, end))
    for tool in (["as", "-o", path + ".o", path + ".s"], ["ld", "-T", path + ".x", "-o", path + ".elf", path + ".o"],
                 ["objcopy", "-O", "binary", path + ".elf", path + ".raw"]):
        subprocess.run(["arm-none-eabi-" + tool[0], *tool[1:]], check=True, capture_output=True)
    image = H.fill(open(path + ".raw", "rb").read())
    open(path + ".bin", "wb").write(image)
    return path + ".elf", path + ".bin", image


def flip_bit(image, at):
    return image[:at] + bytes([image[at] ^ 1]) + image[at + 1:]


def test_write_command_pins_a_build_and_refuses_a_foreign_bin():
    with tempfile.TemporaryDirectory() as tmp:
        elf, binary, image = build(tmp, "one")
        pin, page = os.path.join(tmp, "ramloader.pin"), os.path.join(tmp, "page.html")
        blank = "<script>\nconst LOADER_PIN = null;\n</script>\n"
        open(page, "w").write(blank)
        other_elf, other_bin, _ = build(tmp, "two", value=8)
        unfinished = os.path.join(tmp, "one.raw")
        no_symbol = build(tmp, "three", end="")
        flipped, bad_crc = os.path.join(tmp, "flipped.bin"), os.path.join(tmp, "bad_crc.bin")
        open(flipped, "wb").write(H.fill(flip_bit(image, 36)))
        open(bad_crc, "wb").write(flip_bit(image, 36))
        for files, word in (((elf, other_bin), "is not the image of"), ((other_elf, binary), "is not the image of"), ((elf, flipped), "is not the image of"),
                            ((elf, bad_crc), "CRC is"), ((elf, unfinished), "CRC is"), ((binary, binary), "cannot be read as an ELF"),
                            ((elf, os.path.join(tmp, "none")), "cannot be used"), (no_symbol[:2], "no symbol _sdata")):
            raises(P.Failure, lambda files=files: P.write(*files, pin, page), word, "nothing was written")
            assert not os.path.exists(pin) and open(page).read() == blank, files
        text = P.write(elf, binary, pin, page)
        assert json.loads(text)["sha256"] == hashlib.sha256(image).hexdigest()
        want = P.LoaderImage(len(image), struct.unpack_from("<I", image, 28)[0], 40, zlib.crc32(image[:40]))
        assert len(image) == 44 and P.read(pin) == want and P.page_pin(open(page).read()) == text
        # a new pin replaces the old one in both places
        P.write(other_elf, other_bin, pin, page)
        assert P.read(pin) != want and P.parse(P.page_pin(open(page).read())) == P.read(pin)


def test_write_command_line_refuses_what_it_does_not_know():
    for argv in ([], ["write"], ["write", "a"], ["check", "a", "b"], ["write", "a", "b", "--force"]):
        with contextlib.redirect_stderr(io.StringIO()) as err:
            assert P.main(argv) == 2 and "ramloader_pin.py write" in err.getvalue(), argv


# ---- the rule of the core ----
BOOT_DATA = made_up_bootloader(512, 81)
ONE_PIECE = ("WRITE", "BOOT", "COMMIT")


def one_piece(kind):
    """The payload of one request of `kind` that carries or closes BOOT_DATA."""
    size, crc = len(BOOT_DATA), zlib.crc32(BOOT_DATA)
    if kind == "COMMIT":
        return struct.pack("<II", size, crc)
    return struct.pack("<BBIIII", wire().AREAS["drive" if kind == "WRITE" else "boot"], 0, 0, 0, size, crc) + BOOT_DATA


def core_with(pin, directory=INSTALLER):
    """A Session that goes by the pin line `pin` (None: no pin)."""
    core = Core(core=directory)
    core.pin = pin
    return core


def refused_pins():
    """What the pin is, a word of the refusal, and whether the loader is asked for its image before it."""
    def running(**fields):
        return P.pin_text(GOOD["sha256"], P.LoaderImage(*running_image())._replace(**fields))
    image = running_image()
    return {
        "no pin": (None, "No loader image is pinned", False), "damaged pin": (DAMAGED["cut"], "damaged", False),
        "wrong header CRC": (running(header_crc=image.header_crc ^ 1), "not the pinned one", True),
        "wrong read-only CRC": (running(read_only_crc=image.read_only_crc ^ 1), "not the pinned one", True),
        "wrong size": (running(image_length=image.image_length + 4), "not the pinned one", True),
        "wrong read-only size": (running(read_only_length=image.read_only_length - 4), "not the pinned one", True),
    }


def nothing_leaves(core, word, kinds=ONE_PIECE):
    """Asks each of `kinds`: every one must be NotPinned, and none of them reaches the loader."""
    for kind in kinds:
        refused(lambda kind=kind: core.ask(kind, one_piece(kind).hex()), word, "nothing is written", kind="NotPinned")
        assert not set(core.port.kinds) & set(ONE_PIECE), (kind, core.port.kinds)


def answered(core, kind):
    """Asks `kind`, which may be refused by the loader alone: no CHECK and no proof went before it."""
    try:
        core.ask(kind, one_piece(kind).hex())
    except CoreError as err:
        assert "Refused" in err.kinds, (err.kinds, str(err))


def test_no_write_boot_or_commit_leaves_without_the_right_pin():
    assert set(ONE_PIECE) == set(wire().WRITE_KINDS), wire().WRITE_KINDS
    for name, (pin, word, asked) in refused_pins().items():
        with core_with(pin) as core:
            nothing_leaves(core, word)
            assert ("IMAGE" in core.port.kinds) == asked, (name, core.port.kinds)


def test_a_loader_that_does_not_name_its_image_gets_no_write():
    with Core() as core:
        core.port.on_reply = lambda name, frame, _count: refusal(frame, "UnknownKind") if name == "IMAGE" else frame
        assert core.image() is None
        nothing_leaves(core, "does not name its image")
        assert core.look("app", 0, 16)["phase"] == 0


def test_the_right_pin_lets_each_kind_through():
    for kind in ONE_PIECE:
        with Core() as core:
            answered(core, kind)
            assert core.port.kinds == ["HELLO", "IMAGE", kind], core.port.kinds


def test_the_matrix_sees_a_removed_check():
    """Without the check in the link the same requests reach the loader: the refusals above come from the check alone."""
    check = "else if (WRITE_KINDS.includes(kindName)) await this.requirePinnedImage();"
    with tempfile.TemporaryDirectory() as directory:
        copy_core(directory)
        path = os.path.join(directory, "common", "rl_wire.js")
        with open(path, encoding="utf-8") as f:
            source = f.read()
        assert source.count(check) == 1
        with open(path, "w", encoding="utf-8") as f:
            f.write(source.replace(check, ""))
        for kind in ONE_PIECE:
            with core_with(None, directory) as core:
                answered(core, kind)
                assert core.port.kinds == ["HELLO", kind], core.port.kinds


def test_what_only_reads_needs_no_pin():
    with tempfile.TemporaryDirectory() as tmp, core_with(None) as core:
        data = core.unit.bytes_of("app", 0, 16)
        assert core.look("app", 0, 16) == {"data": data.hex(), "crc": zlib.crc32(data), "phase": 0}
        core.backup(os.path.join(tmp, "b"))
        assert core.image() == running_image()._asdict()


def test_every_session_asks_again():
    """A HELLO can be answered by another loader, so what the last session said of the image is forgotten; one session asks once."""
    def another_loader(name, frame, _count):
        if name != "IMAGE":
            return frame
        payload = payload_of(frame)
        return with_payload(frame, payload[:-1] + bytes([payload[-1] ^ 1]))
    with Core() as core:
        for kind in ONE_PIECE:
            answered(core, kind)
        assert core.port.kinds == ["HELLO", "IMAGE", *ONE_PIECE], core.port.kinds
        core.port.on_reply = another_loader
        core.connect()
        core.port.kinds.clear()
        nothing_leaves(core, "not the pinned one")


def test_a_loader_whose_code_changed_refuses_the_commit():
    with tempfile.TemporaryDirectory() as tmp, Core() as core:
        def before_the_commit(name, frame):
            if name == "COMMIT":
                core.unit.set(image="changed")
            return frame
        core.proven()
        core.port.on_request, before = before_the_commit, core.unit.bytes_of("boot", 0, 0x6000)
        refused(lambda: core.boot(save(tmp, boot=made_up_bootloader(5000, 82))["boot"]), "has changed since its start", kind="Refused")
        assert core.port.kinds.count("COMMIT") == 1 and core.unit.bytes_of("boot", 0, 0x6000) == before


def test_the_command_line_takes_no_option_about_the_pin():
    for option in ("--pin", "--no-pin", "--force"):
        run = subprocess.run([NODE, os.path.join(INSTALLER, "cli", "reowon.mjs"), option, "status"], capture_output=True, text=True, timeout=60, check=False)
        assert run.returncode == 2 and run.stderr.startswith("usage: reowon.mjs"), (option, run.returncode, run.stderr)


def main():
    if len(sys.argv) > 1:
        print(__doc__, file=sys.stderr)
        return 2
    if NODE is None:
        print("FAIL: node is not installed; ramloader_pin_test.py runs rl_wire.js and never skips")
        return 1
    tests = [(name, fn) for name, fn in globals().items() if name.startswith("test_")]
    failed, started = 0, time.monotonic()
    for name, fn in tests:
        t0 = time.monotonic()
        try:
            fn()
            print("ok   %-75s %.2f s" % (name, time.monotonic() - t0))
        except Exception:  # noqa: BLE001     every case is run and told
            failed += 1
            print("FAIL %s\n%s" % (name, traceback.format_exc()))
    print("ramloader_pin_test: %d of %d tests passed in %.1f s" % (len(tests) - failed, len(tests), time.monotonic() - started))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
