#!/usr/bin/env python3
"""The pin of the RAM loader: the one loader image through which reowon.mjs and install.html write a unit.
  ramloader_pin.py write IMAGE.elf IMAGE.bin
Pin the loader image IMAGE.bin (header filled, ramloader_header.py) that passed the unit check; IMAGE.elf is the ELF it was made from.
Reads: the two files (arm-none-eabi-objcopy, arm-none-eabi-nm). A .bin that is not the image of the ELF is refused and nothing is written.
Writes: ramloader.pin beside this script (one JSON line: sha256, image_length, header_crc, read_only_length, read_only_crc) and the same
line into the LOADER_PIN of install.html. The loader's IMAGE reply gives every number but the sha256, which names the file.
The tools use `read` and `parse`. Exit: 0 written, 1 refused with one sentence on stderr, 2 usage."""
import hashlib
import json
import os
import re
import struct
import subprocess
import sys
import tempfile
import zlib
from typing import NamedTuple

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import ramloader_header as H  # noqa: E402


class Failure(Exception):
    """A stop with one plain sentence for the user."""


class NotPinned(Failure):
    """The loader that runs is not the pinned image, or no usable pin is at hand: nothing is written through it."""


class LoaderImage(NamedTuple):
    """The reply of IMAGE (README "IMAGE"): which loader image runs. The pin holds the same four numbers of its image."""
    image_length: int
    header_crc: int
    read_only_length: int
    read_only_crc: int

    LAYOUT = struct.Struct("<IIII")

    @classmethod
    def unpack(cls, payload):
        if len(payload) != cls.LAYOUT.size:
            raise Failure("The loader's IMAGE reply is not readable: the tool and the loader differ in version.")
        return cls(*cls.LAYOUT.unpack(payload))

    def __str__(self):
        return "%d bytes, header CRC-32 %08x, read-only part %d bytes with CRC-32 %08x" % self


PIN_FILE = os.path.join(HERE, "ramloader.pin")
PAGE_FILE = os.path.join(HERE, "..", "webinstall", "install.html")
PAGE_LINE = re.compile(r"^const LOADER_PIN = (?:null|'([^'\n]*)');$", re.M)
FIELDS = {"sha256", *LoaderImage._fields}
READ_ONLY_END = "_sdata"         # ramloader/link.x: `.data` follows the read-only sections


def pin_text(sha256, image):
    """The pin line of a LoaderImage."""
    return json.dumps({"sha256": sha256, "image_length": image.image_length, "header_crc": "%08x" % image.header_crc,
                       "read_only_length": image.read_only_length, "read_only_crc": "%08x" % image.read_only_crc})


def parse(text):
    """The LoaderImage a pin line names; NotPinned for None (no pin) and for a line that is not a whole pin."""
    if text is None:
        raise NotPinned("No loader image is pinned (installer/common/ramloader.pin is missing): nothing is written; status and backup work.")
    try:
        pin = json.loads(text)
        if not isinstance(pin, dict) or set(pin) != FIELDS or not re.fullmatch("[0-9a-f]{64}", pin["sha256"]):
            raise ValueError
        crcs = [int(re.fullmatch("[0-9a-f]{8}", pin[name])[0], 16) for name in ("header_crc", "read_only_crc")]
        length, read_only = pin["image_length"], pin["read_only_length"]
        if type(length) is not int or type(read_only) is not int or not H.LEN <= read_only <= length <= H.MAX_LEN:
            raise ValueError
    except (ValueError, TypeError):
        raise NotPinned("The pin of the loader image (installer/common/ramloader.pin) is damaged: nothing is written.") from None
    return LoaderImage(length, crcs[0], read_only, crcs[1])


def read(path):
    """The pinned LoaderImage of the pin file `path`; NotPinned when it is missing, unreadable or damaged."""
    try:
        with open(path, "rb") as f:
            text = f.read().decode("ascii", "replace")
    except FileNotFoundError:
        text = None
    except OSError as err:
        raise NotPinned("The pin of the loader image %s cannot be read (%s): nothing is written." % (path, err.strerror)) from None
    return parse(text)


def page_pin(html):
    """The pin line in the text of the page, None for null; a Failure when the page has not exactly one."""
    found = list(PAGE_LINE.finditer(html))
    if len(found) != 1:
        raise Failure("The page has %d lines 'const LOADER_PIN = ...;' where it needs one: nothing was written." % len(found))
    return found[0][1]


def page_with_pin(html, text):
    """The text of the page with its LOADER_PIN set to the line `text` (None: null)."""
    page_pin(html)
    line = "const LOADER_PIN = %s;" % ("null" if text is None else "'%s'" % text)
    return PAGE_LINE.sub(lambda _: line, html)


def pin_of_build(elf_path, bin_path):
    """The pin line of the finished image `bin_path` built from `elf_path`; a Failure when the two do not belong together."""
    try:
        with open(bin_path, "rb") as f:
            image = f.read()
        H.check_loadable(image)
        with tempfile.TemporaryDirectory() as tmp:
            raw_path = os.path.join(tmp, "raw.bin")
            subprocess.run(["arm-none-eabi-objcopy", "-O", "binary", elf_path, raw_path], check=True, capture_output=True, text=True)
            with open(raw_path, "rb") as f:
                raw = f.read()
        symbols = subprocess.run(["arm-none-eabi-nm", elf_path], check=True, capture_output=True, text=True).stdout
        if H.fill(raw) != image:
            raise Failure("%s is not the image of %s: nothing was written." % (bin_path, elf_path))
    except OSError as err:
        raise Failure("The file or tool %s cannot be used (%s): nothing was written." % (err.filename, err.strerror)) from None
    except subprocess.CalledProcessError as err:
        raise Failure("%s cannot be read as an ELF (%s): nothing was written." % (elf_path, " ".join(err.stderr.split()))) from None
    except H.HeaderError as err:
        raise Failure("%s and %s give no finished loader image (%s): nothing was written." % (bin_path, elf_path, err)) from None
    found = re.search(r"^([0-9a-f]+) \w %s$" % READ_ONLY_END, symbols, re.M)
    if found is None:
        raise Failure("%s has no symbol %s, so the end of its read-only part is not known: nothing was written." % (elf_path, READ_ONLY_END))
    read_only = int(found[1], 16) - H.LINK_ADDR
    if not H.LEN <= read_only <= len(image):
        raise Failure("%s of %s lies outside the image: nothing was written." % (READ_ONLY_END, elf_path))
    header_crc = int.from_bytes(image[H.CRC_AT:H.CRC_AT + 4], "little")
    return pin_text(hashlib.sha256(image).hexdigest(), LoaderImage(len(image), header_crc, read_only, zlib.crc32(image[:read_only])))


def write(elf_path, bin_path, pin_path, page_path):
    """Write the pin of a build into the pin file and the page; returns the line."""
    text = pin_of_build(elf_path, bin_path)
    with open(page_path) as f:
        page = page_with_pin(f.read(), text)
    for path, content in ((page_path, page), (pin_path, text + "\n")):
        with open(path + ".tmp", "w") as f:
            f.write(content)
        os.replace(path + ".tmp", path)
    return text


def main(argv):
    if len(argv) != 3 or argv[0] != "write":
        sys.stderr.write(__doc__ + "\n")
        return 2
    try:
        print("Pinned: %s" % write(argv[1], argv[2], PIN_FILE, PAGE_FILE))
    except Failure as err:
        print(str(err), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
