#!/usr/bin/env python3
"""Host test of update_file.py, and damaged files for the tests of the readers (`without_part`).
 1 The header fields stand at the offsets of the layout, and parse gives back what build was given.
 2 parse refuses every one-bit damage, every cut, one extra byte, every empty part and a file of version 2; build refuses an empty part.
Run: python3 -I installer/common/update_file_test.py. Last line: UPDATE_FILE_TEST PASS."""
import os
import struct
import sys
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, '..', 'firmware', 'toolchain', 'flash'))
import flashmap  # noqa: E402
import update_file  # noqa: E402

COMMIT = bytes(i * 11 for i in range(20)).hex()
PARTS = ('loader', 'bootloader', 'app', 'fpga', 'restore')       # the order in the file


def reason(blob):
    try:
        update_file.parse(blob)
    except ValueError as e:
        return str(e)
    return None


def with_header(blob, changes):
    """`blob` with u32 `changes` {offset: value} in the header and the header CRC-32 renewed."""
    head = bytearray(blob[:update_file.HEADER])
    for offset, value in changes.items():
        struct.pack_into('<I', head, offset, value)
    struct.pack_into('<I', head, 80, zlib.crc32(head[:80]))
    return bytes(head) + blob[update_file.HEADER:]


def without_part(blob, index):
    """`blob` with the part `index` of PARTS cut out: length 0, CRC-32 0, and nothing else wrong."""
    lengths = struct.unpack_from('<10I', blob, 32)[::2]
    start = update_file.HEADER + sum(lengths[:index])
    return with_header(blob[:start] + blob[start + lengths[index]:], {32 + 8 * index: 0, 36 + 8 * index: 0})


def build_refuses(pack):
    try:
        update_file.build(pack)
    except AssertionError:
        return True
    return False


def check():
    """All of the above; returns the length of the file."""
    app = bytes(i * 7 & 0xFF for i in range(600))
    fpga = update_file.Fpga(bytes(i ^ 0x5A for i in range(100)), 0x53C3, 0x0102)
    pack = update_file.Package(COMMIT, flashmap.APP_BASE, b'loader' * 9, b'boot' * 11, app, fpga, b'restore' * 13)
    parts = (pack.loader, pack.bootloader, app, fpga.image, pack.restore)
    blob = update_file.build(pack)
    assert update_file.parse(blob) == pack
    assert (blob[:8], blob[12:32].hex(), update_file.HEADER) == (b'REOWONUP', COMMIT, 84)
    assert struct.unpack_from('<I', blob, 8) == (3,)
    assert struct.unpack_from('<10I', blob, 32) == tuple(n for part in parts for n in (len(part), zlib.crc32(part)))
    assert struct.unpack_from('<IHHI', blob, 72) == (flashmap.APP_BASE, 0x53C3, 0x0102, zlib.crc32(blob[:80]))
    assert blob[84:] == b''.join(parts)

    for at in range(len(blob)):
        assert reason(blob[:at]), f'cut at {at}'
        for bit in range(8):
            assert reason(blob[:at] + bytes([blob[at] ^ 1 << bit]) + blob[at + 1:]), f'damage at {at} bit {bit}'
    assert reason(blob + b'\0') == 'file length'
    assert reason(with_header(blob, {8: 2})) == 'no update file of version 3'

    for index, name in enumerate(PARTS):
        assert reason(without_part(blob, index)) == 'empty part', f'{name}: {reason(without_part(blob, index))}'
        empty = fpga._replace(image=b'') if name == 'fpga' else b''
        assert build_refuses(pack._replace(**{name: empty})), f'build took an empty {name}'
    assert build_refuses(pack._replace(commit=COMMIT[:9])), 'build took a short commit'
    return len(blob)


if __name__ == '__main__':
    print(f'UPDATE_FILE_TEST PASS (header {update_file.HEADER} B, {check()} B file)')
