#!/usr/bin/env python3
"""The wire of the RAM loader on the host side: frames, the request/reply link with its resends and deadlines, and the plain
sentence of every refusal. The specification is ramloader/README.md; this module only speaks it.
Reads: nothing. Writes: nothing. A library (ramloader_model.py imports it); run directly it refuses any argument."""
import os
import struct
import sys
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from ramloader_pin import Failure, LoaderImage, NotPinned  # noqa: E402

SYNC = bytes([0xD5, 0xA5, 0x52, 0x4C])
HEADER_LEN, MAX_PAYLOAD, CRC_LEN = 9, 1024, 4
PROTOCOL = 1
REPLY_FLAG, ERROR_KIND = 0x80, 0xFF
IDLE_S = 0.100               # ramloader/src/protocol/frame.rs IDLE_MS: a frame cut for this long is given up by the loader
TICK_S = 1e-6               # clock resolution slack: a wait that ends a rounding error before its time must not turn into a busy loop
SILENCE_S = 0.250            # README "Receiving": no reply within this long, then wait this long again before the resend
PIECE_BYTES = 1004           # README "Data piece": what a host sends per piece (the payload limit allows 1006)
CHUNK_HEADER = 18
READ_BYTES = 1024
UNFREEZE = 1

KINDS = {"HELLO": 1, "CRC": 2, "READ": 3, "CHECK": 4, "WRITE": 5, "BOOT": 6, "COMMIT": 7, "STATUS": 8, "RESET": 9, "OFF": 10, "PROOF": 11,
         "IMAGE": 12}
WRITE_KINDS = ("WRITE", "BOOT", "COMMIT")     # what leads to a changed flash: sent only to the pinned loader image (Link.ask)
JUMP_RECORDS = {1: "record written", 2: "record present", 3: "record foreign"}      # reply.rs JumpRecord; 0 = no WRITE of FPGA_B yet
AREAS = {"internal": 1, "boot": 2, "app": 3, "status": 4, "cal": 5, "opt": 6, "drive": 7, "fpga_a": 8, "gap": 9, "fpga_b": 10}
AREA_NAMES = {code: name for name, code in AREAS.items()}
ACCESS_READ_ONLY, ACCESS_WHOLE, ACCESS_UNITS, ACCESS_UNITS_FLAG = 0, 1, 2, 3
REASONS = {1: "UnknownKind", 2: "BadPayload", 3: "NoSuchArea", 4: "BadSequence", 5: "NeedHello", 6: "ReadOnly", 7: "OutOfRange",
           8: "NotChecked", 9: "CrcMismatch", 10: "BatteryLow", 11: "WrongPhase", 12: "FlashFault", 13: "BadOffset", 14: "NotReady",
           15: "Internal", 16: "ImageChanged", 17: "BusBusy"}
KIND_NAMES = {code: name for name, code in KINDS.items()}


class LinkLost(Failure):
    """No reply within the deadline of the command. `fact` is what happened, without the advice, for a sentence that gives its own."""

    def __init__(self, fact, advice=None):
        self.fact = fact
        super().__init__("%s: %s" % (fact, advice) if advice else fact)


class Refused(Failure):
    """The loader answered with an error reply. `fact` as in LinkLost."""

    def __init__(self, reason, request_kind, detail):
        self.reason, self.request_kind, self.detail = reason, request_kind, detail
        self.fact = "The loader refused the request for %s (code %d)" % (command_name(request_kind), reason)
        super().__init__(refusal_sentence(reason, request_kind, detail))


class SessionLost(Refused):
    """The loader does not know this session (NeedHello, BadSequence): connect again with HELLO."""


def encode(kind, seq, payload=b""):
    assert len(payload) <= MAX_PAYLOAD
    head = SYNC + struct.pack("<BHH", kind, seq & 0xFFFF, len(payload)) + payload
    return head + struct.pack("<I", zlib.crc32(head))


class FrameReader:
    """Finds frames in a byte stream the way the loader does: a start word, a length of at most MAX_PAYLOAD and a right CRC, else
    one byte is dropped and the held bytes are searched again."""

    def __init__(self):
        self.buf = bytearray()

    def feed(self, data):
        self.buf += data
        out = []
        while True:
            at = self.buf.find(SYNC)
            if at < 0:
                del self.buf[:max(0, len(self.buf) - len(SYNC) + 1)]
                return out
            del self.buf[:at]
            if len(self.buf) < HEADER_LEN:
                return out
            kind, seq, length = struct.unpack_from("<BHH", self.buf, 4)
            end = HEADER_LEN + length + CRC_LEN
            if length > MAX_PAYLOAD:
                del self.buf[:1]
            elif len(self.buf) < end:
                return out
            elif struct.unpack_from("<I", self.buf, end - CRC_LEN)[0] == zlib.crc32(bytes(self.buf[:end - CRC_LEN])):
                out.append((kind, seq, bytes(self.buf[HEADER_LEN:end - CRC_LEN])))
                del self.buf[:end]
            else:
                del self.buf[:1]

    def idle(self):
        """No byte came for IDLE_S while a frame is incomplete: give its first byte up and search the rest."""
        if self.buf:
            del self.buf[:1]
        return self.feed(b"")


# ---- deadlines: the only place that says how long the loader may be silent ----
# HYPOTHESIS: these rates and times are pessimistic bounds, not measurements of the loader (CRC and read-back run over a whole area, an
# erase of one unit takes up to its table-given time, the engine tries an erase or program up to 5 times); the unit check of the
# loader measures them and these constants then follow.
BASE_S = 3.0
SCAN_BYTES_PER_S = 100_000
UNIT_TRY_S = 2.0
UNIT_TRY_S_PER_64K = 8.0
UNIT_TRIES = 5


def reply_deadline_s(length=0, unit_bytes=0):
    """Seconds the loader may take for one request before it counts as lost. `length`: bytes the command runs over (CRC and PROOF: the
    range; the last piece of a CHECK or WRITE: the whole stream, which it checks or reads back); `unit_bytes`: the erase unit a WRITE
    piece may have to erase (0 = none). That is EVERY WRITE piece, not only the one that crosses the end of a unit: the engine works in
    4 KB windows (ramloader/src/engine/stream.rs process_unit) and erases the 64 KB block at the piece that closes the first
    differing window, and the old validity mark (FPGA block 0, the APP record page: pre_erase_mark) at the first window."""
    unit = UNIT_TRIES * (UNIT_TRY_S + UNIT_TRY_S_PER_64K * unit_bytes / 65536) if unit_bytes else 0.0
    return BASE_S + length / SCAN_BYTES_PER_S + unit


def resend_times():
    """Seconds after the first send at which the same frame is sent again: 0.5 s (silence plus the pause of the README), then the gap
    doubles up to 4 s, so a long command is not buried under copies of its request."""
    t, gap = 0.0, 2 * SILENCE_S
    while True:
        t += gap
        yield t
        gap = min(gap * 2, 4.0)


class Link:
    """One request at a time over a port: send, wait for the reply of that sequence number, resend the same frame while silent.
    `port` has send(bytes), receive(wait_s) -> bytes (b'' on timeout), now(), sleep(s) and loader_pin() -> LoaderImage (NotPinned: none).
    A command of WRITE_KINDS leaves only after the loader named the pinned image in this session."""

    def __init__(self, port, seq=0):
        self.port, self.seq = port, seq
        self.reader = FrameReader()
        self.dropped = 0         # frames that were not the reply awaited (duplicates of an earlier reply, late answers)
        self.resent = 0
        self.image_is_pinned = False

    def reconnect(self):
        self.reader = FrameReader()

    def ask(self, kind_name, payload, deadline_s):
        """`exchange` behind the rule of the pin: every request of a host tool goes through here."""
        if kind_name == "HELLO":
            self.image_is_pinned = False         # a new session can be with another loader
        elif kind_name in WRITE_KINDS:
            self.require_pinned_image()
        return self.exchange(kind_name, payload, deadline_s)

    def image(self):
        """The image the loader runs, or None when the loader does not know the request."""
        try:
            return LoaderImage.unpack(self.ask("IMAGE", b"", reply_deadline_s()))
        except Refused as err:
            if REASONS.get(err.reason) != "UnknownKind":
                raise
            return None

    def require_pinned_image(self):
        """NotPinned unless the loader runs the image of the port's pin. Asked once per session, before its first CHECK or BOOT piece
        (the loader does not answer IMAGE while a CHECK or WRITE stream is open)."""
        if self.image_is_pinned:
            return
        pin, running = self.port.loader_pin(), self.image()
        if running is None:
            raise NotPinned("The loader does not name its image, so it is not the pinned one: nothing is written. Start the pinned loader.")
        if running != pin:
            raise NotPinned("The loader that runs is not the pinned one: nothing is written. It has %s; pinned is %s." % (running, pin))
        self.image_is_pinned = True

    def exchange(self, kind_name, payload, deadline_s):
        """Reply payload of the request; Refused for an error reply, LinkLost when nothing came within `deadline_s`."""
        kind, seq = KINDS[kind_name], self.seq
        frame = encode(kind, seq, payload)
        t0 = self.port.now()
        self.port.send(frame)
        resends = resend_times()
        due = next(resends)
        quiet_since = t0
        while True:
            now = self.port.now()
            if now - t0 >= deadline_s - TICK_S:
                raise LinkLost("The loader does not answer %s within %.0f s" % (kind_name, deadline_s),
                               "check the cable and the unit, then start again.")
            data = self.port.receive(max(0.0, min(due, deadline_s) - (now - t0)))
            if data:
                quiet_since = self.port.now()
                frames = self.reader.feed(data)
            else:
                frames = self.reader.idle() if self.port.now() - quiet_since >= IDLE_S else []
            reply = self._reply_of(frames, kind, seq)
            if reply is not None:
                self.seq = (seq + 1) & 0xFFFF
                return self._payload(reply)
            if self.port.now() - t0 >= due - TICK_S:
                self.port.send(frame)
                self.resent += 1
                due = next(resends)

    def _reply_of(self, frames, kind, seq):
        found = None
        for got in frames:
            if got[1] == seq and got[0] in (kind | REPLY_FLAG, ERROR_KIND) and found is None:
                found = got
            else:
                self.dropped += 1
        return found

    def _payload(self, reply):
        got_kind, _, payload = reply
        if got_kind != ERROR_KIND:
            return payload
        if len(payload) != 6:
            raise Failure("The loader sent a refusal that is not readable: the tool and the loader differ in version.")
        reason, request_kind, detail = struct.unpack("<BBI", payload)
        error = SessionLost if REASONS.get(reason) in ("NeedHello", "BadSequence") else Refused
        raise error(reason, request_kind, detail)


# ---- sentences ----
CHIP_DETAIL = {0xF0: "flash chip of the FPGA", 0xD0: "flash chip of the drive"}      # rl_wire.js CHIP_DETAIL, chipSentence
SENTENCES = {
    "UnknownKind": "The loader does not know the command %(cmd)s: the tool and the loader differ in version.",
    "BadPayload": "The loader refused the %(cmd)s request as malformed.",
    "NoSuchArea": "The loader has no such area.",
    "BadSequence": "The loader lost the order of the requests (it expected number %(detail)d): connect again.",
    "NeedHello": "The loader has no open session (it restarted or the port was reopened): connect again.",
    "ReadOnly": "The loader does not allow this write: the area is read only, or it needs the unfreeze flag.",
    "OutOfRange": "The range lies outside the area or does not fit the erase units of the area.",
    "NotChecked": "The loader has not checked this data yet: write again from the start.",
    "CrcMismatch": "The loader's CRC-32 of the data is %(detail)08x, which differs from the expected one: the data is damaged or is not the file.",
    "BatteryLow": "The battery is too low to write flash: charge the unit and start again.",
    "WrongPhase": "The loader is in another state for %(cmd)s: ask for the status, or restart the loader.",
    "FlashFault": "The flash did not take the data at address %(detail)#010x: the area stays unfinished, write it again.",
    "BadOffset": "The loader expected the next piece of data at offset %(detail)d.",
    "NotReady": "The loader is not ready for %(cmd)s: no backup proof is accepted yet, an area is unfinished, or the app is not valid.",
    "Internal": "The loader could not build its reply.",
    "ImageChanged": "The code of the loader in memory has changed since its start (CRC-32 now %(detail)08x), so it "
                    "writes no bootloader: start the loader again.",
    "BusBusy": "Something else in the scope is using the flash bus, so the loader did not write: switch the scope "
               "off, then switch it on with Save held, and start the install again.",
}
PROOF_MISMATCH = ("The loader's CRC-32 of the internal flash is %(detail)08x, not the one of the stored backup: the backup is of "
                  "another state of the unit, take a new one.")


def chip_sentence(detail):
    """rl_wire.js chipSentence: the sentence of a FlashFault that names a flash chip, None of one that names an address."""
    chip, chip_id = CHIP_DETAIL.get(detail >> 24), "%06x" % (detail & 0xFFFFFF)
    if chip is None:
        return None
    if chip_id in ("000000", "ffffff"):
        return "The %s does not answer (ID %s), so this step wrote nothing: switch the scope off and start the loader again." % (chip, chip_id)
    return ("The installer does not support the %s in this scope (ID %s): it is too small or of an unknown type. "
            "This step wrote nothing." % (chip, chip_id))


def command_name(request_kind):
    return KIND_NAMES.get(request_kind, "request %d" % request_kind)


def refusal_sentence(reason, request_kind, detail):
    """One plain sentence for an error reply (`reason` and `request_kind` as the loader sent them)."""
    name = REASONS.get(reason)
    if name is None:
        return "The loader refused the request for a reason this tool does not know (code %d)." % reason
    if name == "FlashFault" and chip_sentence(detail):
        return chip_sentence(detail)
    cmd = command_name(request_kind)
    text = PROOF_MISMATCH if name == "CrcMismatch" and cmd == "PROOF" else SENTENCES[name]
    return text % {"cmd": cmd, "detail": detail}


if __name__ == "__main__":
    sys.exit("ramloader_wire.py is a library")
