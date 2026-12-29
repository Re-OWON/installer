"""What the internal flash of a unit must hold after an install by the RAM loader, and the compare against it: for the
emulator run (ramloader_e2e_tool.py). It is written from the write rules of
ramloader/README.md ("Write engine"), not taken from the code of the loader, so it judges that code. A library; reads and writes no file."""
import struct
import zlib

import flashmap as F

RECORD_MAGIC = b"ReOW"          # ramloader/src/formats.rs APP_MAGIC
BOOT_BYTES = F.APP_BASE - F.FLASH_BASE


def padded(data, size=F.PAGE_BYTES):
    """`data` up to the end of its last page (or block of `size`): the loader leaves the rest erased."""
    return data.ljust(-(-len(data) // size) * size, b"\xFF")


def expected(before, boot, app=None):
    """[(what, bytes)] of the whole internal flash after BOOT (`app` None) or after BOOT and APP: a file or the flash `before` the install, except what
    the loader leaves erased: the rest of the bootloader area, of the app's last page and of the record page."""
    ranges = [("bootloader file", boot), ("erased rest of the bootloader area", b"\xFF" * (BOOT_BYTES - len(boot)))]
    if app is None:
        return ranges + [("original app and pages as before", before[BOOT_BYTES:])]
    status, app_end = F.STATUS_PAGE - F.FLASH_BASE, BOOT_BYTES + len(padded(app))
    record_page, record = status - F.PAGE_BYTES, status - F.RECORD_BYTES
    ranges.append(("app file", app))
    if app_end > record_page:                  # the app reaches into the record page
        ranges.append(("erased rest up to the app record", b"\xFF" * (record - BOOT_BYTES - len(app))))
    else:
        ranges += [("erased rest of the app's last page", padded(app)[len(app):]), ("as before up to the record page", before[app_end:record_page]),
                   ("erased start of the record page", b"\xFF" * (record - record_page))]
    return ranges + [("app record", padded(struct.pack("<4sII", RECORD_MAGIC, len(app), zlib.crc32(app)), F.RECORD_BYTES)),
                     ("status, identity and calibration pages as before", before[status:])]


def differences(got, want):
    wrong = [i for i, (a, b) in enumerate(zip(got, want)) if a != b]
    return {"bytes": len(want), "count": len(wrong) + abs(len(got) - len(want)), "first": wrong[0] if wrong else None}


def compare_ranges(flash, ranges):
    """One row per range: {'what', 'start' (address), 'bytes', 'count' (bytes that differ or are missing), 'first' (address or None)}. Bytes of
    `flash` behind the last range are a row of their own."""
    rows, at = [], 0
    for what, want in ranges:
        d = differences(flash[at:at + len(want)], want)
        rows.append({"what": what, "start": F.FLASH_BASE + at, "bytes": len(want), "count": d["count"],
                     "first": None if d["first"] is None else F.FLASH_BASE + at + d["first"]})
        at += len(want)
    if len(flash) > at:
        rows.append({"what": "bytes behind the last range", "start": F.FLASH_BASE + at, "bytes": 0, "count": len(flash) - at, "first": None})
    return rows
