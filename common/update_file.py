"""The container of the release file REOWON.UPP, version 3, and the definition of its layout: one file
with the loader, the bootloader, the app image, the FPGA image and the restore image. `build` writes it, `parse` reads it
back. The other reader is parseUpdateFile of installer/common/rl_session.js; the page test compares the
two. A library: it opens no file. Layout (little endian; an empty part is refused):
   0  magic "REOWONUP"           8  version u32              12  commit, 20 bytes
  32  length u32, CRC-32 u32 of loader, bootloader, app, FPGA image and restore image (five pairs)
  72  load address of the app   76  FPGA image id u16        78  register map revision u16
  80  CRC-32 of bytes 0 to 79   84  the five parts in the order of their pairs
The restore image is what FPGA slot B holds: the FPGA loads it when slot A is not whole."""
import re
import struct
import zlib
from collections import namedtuple

MAGIC, VERSION = b"REOWONUP", 3
FIELDS = struct.Struct("<8sI20s10IIHH")      # every header field before the header's own CRC-32
HEADER = FIELDS.size + 4
Fpga = namedtuple("Fpga", "image image_id map_rev")
# commit: 40 hex digits; fpga: Fpga; restore: the bytes of the restore image
Package = namedtuple("Package", "commit load_address loader bootloader app fpga restore")


def build(package):
    """The bytes of the file for a Package."""
    assert re.fullmatch(r"[0-9a-f]{40}", package.commit), f"commit {package.commit!r} is not a full hash"
    parts = (package.loader, package.bootloader, package.app, package.fpga.image, package.restore)
    assert all(parts), "empty part"
    pairs = [number for part in parts for number in (len(part), zlib.crc32(part))]
    head = FIELDS.pack(MAGIC, VERSION, bytes.fromhex(package.commit), *pairs, package.load_address, *package.fpga[1:])
    return head + struct.pack("<I", zlib.crc32(head)) + b"".join(parts)


def parse(blob):
    """Package of a file made by `build`; ValueError on anything else."""
    if len(blob) < HEADER:
        raise ValueError("shorter than a header")
    magic, version, commit, *pairs, load_address, image_id, map_rev = FIELDS.unpack_from(blob)
    if (magic, version) != (MAGIC, VERSION):
        raise ValueError("no update file of version %d" % VERSION)
    if struct.unpack_from("<I", blob, FIELDS.size)[0] != zlib.crc32(blob[:FIELDS.size]):
        raise ValueError("header CRC")
    lengths, crcs = pairs[::2], pairs[1::2]
    if not all(lengths):
        raise ValueError("empty part")
    if len(blob) != HEADER + sum(lengths):
        raise ValueError("file length")
    parts, at = [], HEADER
    for length in lengths:
        parts.append(blob[at:at + length])
        at += length
    if [zlib.crc32(part) for part in parts] != crcs:
        raise ValueError("image CRC")
    loader, bootloader, app, image, restore = parts
    return Package(commit.hex(), load_address, loader, bootloader, app, Fpga(image, image_id, map_rev), restore)
