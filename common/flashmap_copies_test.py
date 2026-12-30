#!/usr/bin/env python3
"""The flash addresses that the RAM loader and the page hold as copies equal the flash map of the firmware (toolchain/flash/flashmap.py):
STATUS_PAGE of ramloader/src/layout.rs, and the app base of the original firmware in rl_restore.js. There too: the place of the loader in our
Scope.upp (toolchain/package/loader_start.py). The original bootloaders of flashmap.py and rl_restore.js are those of ramloader/src/formats.rs,
and the flash chips that rl_report.js installs on are those of ramloader/src/spi_flash.rs and fpga_image.rs.
A wrong copy would let a write reach the status page, put the original app at a wrong place, take a backup without the original app for one that
has it, or refuse the way back to a scope that the loader installed on. A file with another value is refused (scratch copies).
Reads those files, writes only to a temp directory. rc 0 = PASS. Run: python3 -I installer/common/flashmap_copies_test.py."""
import os
import re
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'firmware', 'toolchain', 'flash'))
import flashmap  # noqa: E402
sys.path.insert(0, os.path.join(HERE, '..', 'firmware', 'toolchain', 'package'))
import loader_start  # noqa: E402

LAYOUT = os.path.join(HERE, '..', 'ramloader', 'src', 'layout.rs')
FORMATS = os.path.join(HERE, '..', 'ramloader', 'src', 'formats.rs')
RESTORE = os.path.join(HERE, 'rl_restore.js')


def status_page_refusal(layout):
    """Why STATUS_PAGE of the loader's layout file is not the end of the app region of memory.x (None = it is)."""
    sp = flashmap.rust_const(layout, 'STATUS_PAGE')
    if sp == flashmap.STATUS_PAGE:
        return None
    return f'{layout} STATUS_PAGE {sp:#x} != flashmap.STATUS_PAGE {flashmap.STATUS_PAGE:#x} (memory.x FLASH end)'


def original_bootloaders(path, size, crcs):
    """(code bytes, the CRC-32 of each known original bootloader in the order of the file), read with the two patterns."""
    text = open(path).read()
    found = [re.findall(pattern, text, re.M) for pattern in (size, crcs)]
    assert [len(f) for f in found] == [1, 1], f'{path}: the original bootloaders are not declared once'
    numbers = lambda part: tuple(int(n.replace('_', ''), 16) for n in re.findall(r'0x[0-9A-Fa-f_]+', part))
    return numbers(found[0][0])[0], numbers(found[1][0])


def bootloaders_refusal(restore):
    """Why flashmap.py or this rl_restore.js knows other original bootloaders than the loader (None = the same ones)."""
    loader = original_bootloaders(FORMATS, r'^pub const ORIGINAL_CODE_BYTES: u32 = (\w+);', r'^pub const ORIGINAL_CODE_CRCS: \[u32; \d+\] = \[([^\]]+)\];')
    page = original_bootloaders(restore, r'^const ORIGINAL = \{.*\bcodeBytes: (\w+)', r'^const ORIGINAL = \{.*\bcodeCrcs: \[([^\]]+)\]')
    for name, copy in (('flashmap.py', (flashmap.ORIGINAL_CODE_BYTES, flashmap.ORIGINAL_CODE_CRCS)), (restore, page)):
        if copy != loader:
            return f'{name} original bootloaders {copy} != formats.rs {loader}'
    return None


assert not (why := status_page_refusal(LAYOUT)), why
assert not (why := bootloaders_refusal(RESTORE)), why
# a changed value, in the literal or in place of the name, is refused
with tempfile.TemporaryDirectory() as d:
    text = open(LAYOUT).read()
    for old, new in (('APP_END: u32 = 0x0807_D000;', 'APP_END: u32 = 0x0807_C800;'),
                     ('STATUS_PAGE: u32 = APP_END;', 'STATUS_PAGE: u32 = 0x0807_D800;')):
        assert text.count(old) == 1, f'{LAYOUT}: {old}'
        wrong = os.path.join(d, 'layout.rs')
        open(wrong, 'w').write(text.replace(old, new))
        assert status_page_refusal(wrong), f'negative case accepted: {new}'
    text, last = open(RESTORE).read(), f', 0x{flashmap.ORIGINAL_CODE_CRCS[-1]:X}]'
    assert text.count(last) == 1, f'{RESTORE}: {last}'
    wrong = os.path.join(d, 'rl_restore.js')
    open(wrong, 'w').write(text.replace(last, ']'))
    assert bootloaders_refusal(wrong), 'negative case accepted: a list without its last bootloader'

# The code in the browser cannot import the map: its copy of the original app base is equal.
restore = open(RESTORE).read()
m = re.search(r'^const ORIGINAL = \{.*\bappAt: (0x[0-9A-Fa-f]+)\b', restore, re.M)
assert m and int(m.group(1), 16) == flashmap.ORIGINAL_APP_BASE - flashmap.FLASH_BASE, 'rl_restore.js ORIGINAL.appAt != flashmap.ORIGINAL_APP_BASE'
m = re.search(r'^const START_CODE_BYTES = (0x[0-9A-Fa-f]+);', restore, re.M)
assert m and int(m.group(1), 16) == loader_start.START_CODE_BYTES, 'rl_restore.js START_CODE_BYTES != loader_start.START_CODE_BYTES'
report, source = (open(os.path.join(HERE, *path)).read() for path in (('rl_report.js',), ('..', 'ramloader', 'src', 'spi_flash.rs')))
ids = re.search(r'^const DRIVE_IDS: \[\[u8; 3\]; \d+\] = \[(.*)\];', source, re.M)
size = re.search(r'^pub const SPI1_SIZE: u32 = (\w+);', open(os.path.join(HERE, '..', 'ramloader', 'src', 'fpga_image.rs')).read(), re.M)
m = re.search(r'^const DRIVE_IDS = \[([^\]]+)\], FPGA_FLASH_BYTES = (\w+);', report, re.M)
assert ids and size and m, 'the flash chips are not found in rl_report.js or in the loader'
assert re.findall(r'"(\w+)"', m.group(1)) == [''.join(re.findall(r'0x(\w\w)', row)).lower() for row in re.findall(r'\[([^\]]+)\]', ids.group(1))], 'rl_report.js DRIVE_IDS'
assert int(m.group(2), 16) == int(size.group(1), 16), 'rl_report.js FPGA_FLASH_BYTES'

print(f'flashmap_copies_test PASS STATUS_PAGE {flashmap.STATUS_PAGE:#010x} ORIGINAL_APP_BASE {flashmap.ORIGINAL_APP_BASE:#010x} START_CODE_BYTES {loader_start.START_CODE_BYTES} '
      f'original bootloaders {len(flashmap.ORIGINAL_CODE_CRCS)}')
