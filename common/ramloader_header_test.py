#!/usr/bin/env python3
"""Tests for ramloader_header.py: the fill/check round trip and every refusal."""

import os
import sys
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import ramloader_header as rh  # noqa: E402


def make_image(
    length=64,
    magic=rh.MAGIC,
    fmt=rh.FORMAT,
    header_len=rh.LEN,
    entry=0x21,  # 0x20 target + Thumb bit, inside the image
    image_length=None,
):
    """A synthetic image with a valid header unless an argument overrides a field."""
    if image_length is None:
        image_length = length
    image = bytearray(length)
    image[0:4] = magic.to_bytes(4, "little")
    image[4:6] = fmt.to_bytes(2, "little")
    image[6:8] = header_len.to_bytes(2, "little")
    image[8:12] = (0x2000_2000).to_bytes(4, "little")  # link address
    image[12:16] = entry.to_bytes(4, "little")
    image[16:20] = image_length.to_bytes(4, "little")
    image[20:22] = (1).to_bytes(2, "little")  # loader version
    # some non-zero body so the CRC is not trivial
    for i in range(rh.LEN, length):
        image[i] = (i * 7) & 0xFF
    return bytes(image)


def expect_error(fragment, image, finished=False):
    try:
        rh.check(image) if finished else rh.fill(image)
    except rh.HeaderError as err:
        assert fragment in str(err), f"got {err!r}, wanted {fragment!r}"
        return
    raise AssertionError(f"expected a HeaderError containing {fragment!r}")


def test_fill_then_check_round_trips():
    filled = rh.fill(make_image())
    rh.check(filled)  # must not raise
    stored = int.from_bytes(filled[rh.CRC_AT : rh.CRC_AT + 4], "little")
    # the stored CRC is zlib crc32 over the image with the CRC word zeroed
    body = bytearray(filled)
    body[rh.CRC_AT : rh.CRC_AT + 4] = b"\x00\x00\x00\x00"
    assert stored == zlib.crc32(bytes(body)) & 0xFFFF_FFFF


def test_check_rejects_a_flipped_body_byte():
    filled = bytearray(rh.fill(make_image()))
    filled[40] ^= 0x01
    expect_error("CRC is", bytes(filled), finished=True)


def test_refusals():
    expect_error("magic is", make_image(magic=0x1234_5678))
    expect_error("format is", make_image(fmt=2))
    expect_error("header length", make_image(header_len=16))
    expect_error("image length field", make_image(image_length=100))
    expect_error("shorter than", make_image(length=16))
    expect_error("Thumb bit", make_image(entry=0x20))  # even target, no Thumb bit
    expect_error("not in", make_image(entry=0x11))  # target 0x10 < header length 32
    expect_error("not in", make_image(entry=0x81))  # target 0x80 >= image length 64


def test_check_loadable_refuses_another_link_address_and_a_long_image():
    rh.check_loadable(rh.fill(make_image(length=rh.MAX_LEN)))  # exactly MAX_LEN is allowed
    elsewhere = bytearray(make_image())
    elsewhere[8:12] = (0x2000_0000).to_bytes(4, "little")
    expect_loadable("links at 0x20000000", rh.fill(bytes(elsewhere)))
    expect_loadable("over MAX_LEN", rh.fill(make_image(length=rh.MAX_LEN + 4)))
    expect_loadable("CRC is", make_image())  # an unfilled CRC


def expect_loadable(fragment, image):
    try:
        rh.check_loadable(image)
    except rh.HeaderError as err:
        assert fragment in str(err), f"got {err!r}, wanted {fragment!r}"
        return
    raise AssertionError(f"expected a HeaderError containing {fragment!r}")


def main():
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_")]
    for test in tests:
        test()
        print(f"ok {test.__name__}")
    print(f"{len(tests)} passed")


if __name__ == "__main__":
    main()
