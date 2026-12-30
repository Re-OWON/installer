#!/usr/bin/env python3
"""The flash addresses that the RAM loader and the page hold as copies equal the flash map of the firmware (toolchain/flash/flashmap.py):
STATUS_PAGE of ramloader/src/layout.rs, and the app base of the original firmware in rl_restore.js. There too: the place of the loader in our
Scope.upp (toolchain/package/loader_start.py). A wrong copy would let a write reach the status page, put the original app at a wrong place or
take a backup without the original app for one that has it. A layout.rs with another value is refused (scratch copies).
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


def status_page_refusal(layout):
    """Why STATUS_PAGE of the loader's layout file is not the end of the app region of memory.x (None = it is)."""
    sp = flashmap.rust_const(layout, 'STATUS_PAGE')
    if sp == flashmap.STATUS_PAGE:
        return None
    return f'{layout} STATUS_PAGE {sp:#x} != flashmap.STATUS_PAGE {flashmap.STATUS_PAGE:#x} (memory.x FLASH end)'


assert not (why := status_page_refusal(LAYOUT)), why
# a changed value, in the literal or in place of the name, is refused
with tempfile.TemporaryDirectory() as d:
    text = open(LAYOUT).read()
    for old, new in (('APP_END: u32 = 0x0807_D000;', 'APP_END: u32 = 0x0807_C800;'),
                     ('STATUS_PAGE: u32 = APP_END;', 'STATUS_PAGE: u32 = 0x0807_D800;')):
        assert text.count(old) == 1, f'{LAYOUT}: {old}'
        wrong = os.path.join(d, 'layout.rs')
        open(wrong, 'w').write(text.replace(old, new))
        assert status_page_refusal(wrong), f'negative case accepted: {new}'

# The code in the browser cannot import the map: its copy of the original app base is equal.
restore = open(os.path.join(HERE, 'rl_restore.js')).read()
m = re.search(r'^const ORIGINAL = \{.*\bappAt: (0x[0-9A-Fa-f]+)\b', restore, re.M)
assert m and int(m.group(1), 16) == flashmap.ORIGINAL_APP_BASE - flashmap.FLASH_BASE, 'rl_restore.js ORIGINAL.appAt != flashmap.ORIGINAL_APP_BASE'
m = re.search(r'^const START_CODE_BYTES = (0x[0-9A-Fa-f]+);', restore, re.M)
assert m and int(m.group(1), 16) == loader_start.START_CODE_BYTES, 'rl_restore.js START_CODE_BYTES != loader_start.START_CODE_BYTES'
print(f'flashmap_copies_test PASS STATUS_PAGE {flashmap.STATUS_PAGE:#010x} ORIGINAL_APP_BASE {flashmap.ORIGINAL_APP_BASE:#010x} START_CODE_BYTES {loader_start.START_CODE_BYTES}')
