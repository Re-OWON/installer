#!/usr/bin/env python3
"""Fill and check the 32-byte header of a RAM loader image (layout and CRC rule: ramloader/src/image_header.rs, the owner).

Usage:
  ramloader_header.py fill  IN.bin OUT.bin   # write the CRC-32 into IN, save as OUT
  ramloader_header.py check IMAGE.bin        # verify a finished image (fields and CRC)
Exit 0 on success; 2 on a malformed image or a CRC mismatch."""

import sys
import zlib

# Offsets and constants from ramloader/src/image_header.rs (the one owner).
LEN = 32
CRC_AT = 28
MAGIC = int.from_bytes(b"RLDR", "little") | 0x8000_0000  # 0xD2444C52
FORMAT = 1
LINK_ADDR = 0x2000_2000  # image_header.rs LINK_ADDR: the one address an image may be linked for
MAX_LEN = 24 * 1024  # image_header.rs MAX_LEN

_AT_MAGIC = 0
_AT_FORMAT = 4
_AT_HEADER_LEN = 6
_AT_LINK_ADDR = 8
_AT_ENTRY_OFFSET = 12
_AT_IMAGE_LENGTH = 16


class HeaderError(Exception):
    """A header field is malformed, out of range, or the CRC does not match."""


def _u16(image, at):
    return int.from_bytes(image[at : at + 2], "little")


def _u32(image, at):
    return int.from_bytes(image[at : at + 4], "little")


def check_fields(image):
    """Validate every header field except the CRC. Raises HeaderError on the first fault."""
    if len(image) < LEN:
        raise HeaderError(f"image is {len(image)} B, shorter than the {LEN}-byte header")
    if _u32(image, _AT_MAGIC) != MAGIC:
        raise HeaderError(f"magic is 0x{_u32(image, _AT_MAGIC):08X}, not 0x{MAGIC:08X}")
    if _u16(image, _AT_FORMAT) != FORMAT:
        raise HeaderError(f"format is {_u16(image, _AT_FORMAT)}, not {FORMAT}")
    if _u16(image, _AT_HEADER_LEN) != LEN:
        raise HeaderError(f"header length is {_u16(image, _AT_HEADER_LEN)}, not {LEN}")
    image_length = _u32(image, _AT_IMAGE_LENGTH)
    if image_length != len(image):
        raise HeaderError(f"image length field is {image_length}, the file is {len(image)} B")
    entry = _u32(image, _AT_ENTRY_OFFSET)
    if entry & 1 == 0:
        raise HeaderError(f"entry offset 0x{entry:08X} is even; the Thumb bit must be set")
    target = entry & ~1
    if target < LEN or target >= image_length:
        raise HeaderError(
            f"entry target 0x{target:08X} is not in [0x{LEN:X}, 0x{image_length:X})"
        )


def computed_crc(image):
    """The CRC-32 a correct image carries: over the whole image with the CRC word read as zero."""
    body = bytearray(image)
    body[CRC_AT : CRC_AT + 4] = b"\x00\x00\x00\x00"
    return zlib.crc32(bytes(body)) & 0xFFFF_FFFF


def fill(image):
    """Return a copy of `image` with the computed CRC-32 written into the CRC word.
    The linker fills every other field (link.x writes LONG(0) for this one); a starter computes the same value before it branches."""
    check_fields(image)
    out = bytearray(image)
    out[CRC_AT : CRC_AT + 4] = computed_crc(image).to_bytes(4, "little")
    return bytes(out)


def check(image):
    """Verify a finished image: all fields plus the stored CRC. Raises HeaderError on a fault."""
    check_fields(image)
    stored = _u32(image, CRC_AT)
    want = computed_crc(image)
    if stored != want:
        raise HeaderError(f"CRC is 0x{stored:08X}, computed 0x{want:08X}")


def check_loadable(image):
    """`check` plus what the starters refuse: another link address, or an image over MAX_LEN, as the app's RAMLOADGO does. Raises HeaderError."""
    check(image)
    link = _u32(image, _AT_LINK_ADDR)
    if link != LINK_ADDR:
        raise HeaderError(f"image links at 0x{link:08X}, not 0x{LINK_ADDR:08X}")
    if len(image) > MAX_LEN:
        raise HeaderError(f"image is {len(image)} B, over MAX_LEN {MAX_LEN}")


def _main(argv):
    if len(argv) >= 2 and argv[0] == "fill" and len(argv) == 3:
        with open(argv[1], "rb") as handle:
            image = handle.read()
        out = fill(image)
        with open(argv[2], "wb") as handle:
            handle.write(out)
        print(f"CRC 0x{_u32(out, CRC_AT):08X} written, {len(out)} B")
        return 0
    if len(argv) == 2 and argv[0] == "check":
        with open(argv[1], "rb") as handle:
            image = handle.read()
        check(image)
        print(f"OK: {len(image)} B, CRC 0x{_u32(image, CRC_AT):08X}")
        return 0
    sys.stderr.write(__doc__)
    return 2


if __name__ == "__main__":
    try:
        sys.exit(_main(sys.argv[1:]))
    except HeaderError as err:
        sys.stderr.write(f"ramloader_header: {err}\n")
        sys.exit(2)
