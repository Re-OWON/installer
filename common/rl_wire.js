"use strict";
/* The wire of the RAM loader (protocol: ramloader/README.md): constants, CRC-32, frames, deadlines, the sentences of a
   refusal, the pin and Link, one request at a time over a {send, receive} transport. The web page (install.html) loads it
   as a plain script, so that the page also works from file://; the command line tool (reowon.mjs) loads it as a module.
   Reads and writes nothing itself. */
const RLWire = (() => {
// ---------------------------------------------------------------- constants
// The loader has these numbers too (ramloader/src/protocol/): installer/agreement/tests/agreement/client_constants.rs compares them, and
// installer/agreement/tests/cdc/main.rs USB. The waits, the resends, the piece size and TOOL (but PACKAGE_MAGIC: toolchain/package/update_file.py)
// are of this program alone.
const SYNC = [0xD5, 0xA5, 0x52, 0x4C];
const WIRE = {
  HEADER_LEN: 9, MAX_PAYLOAD: 1024, CRC_LEN: 4, PROTOCOL: 1, REPLY_FLAG: 0x80, ERROR_KIND: 0xFF, IDLE_S: 0.100, TICK_S: 1e-6,
  SILENCE_S: 0.250, PIECE_BYTES: 1004, CHUNK_HEADER: 18, READ_BYTES: 1024, UNFREEZE: 1,
};
const KINDS = {HELLO: 1, CRC: 2, READ: 3, CHECK: 4, WRITE: 5, BOOT: 6, COMMIT: 7, STATUS: 8, RESET: 9, OFF: 10, PROOF: 11, IMAGE: 12};
const WRITE_KINDS = ["WRITE", "BOOT", "COMMIT"];     // sent only to the pinned loader image (Link.ask)
const AREAS = {internal: 1, boot: 2, app: 3, status: 4, cal: 5, opt: 6, drive: 7, fpga_a: 8, gap: 9, fpga_b: 10};
const ACCESS = {READ_ONLY: 0, WHOLE: 1, UNITS: 2, UNITS_FLAG: 3};
const REASONS = {
  1: "UnknownKind", 2: "BadPayload", 3: "NoSuchArea", 4: "BadSequence", 5: "NeedHello", 6: "ReadOnly", 7: "OutOfRange",
  8: "NotChecked", 9: "CrcMismatch", 10: "BatteryLow", 11: "WrongPhase", 12: "FlashFault", 13: "BadOffset", 14: "NotReady", 15: "Internal",
  16: "ImageChanged", 17: "BusBusy",
};
/* COMMIT_REPLY_S: ramloader/src/run.rs SEND_DEADLINE_CYCLES, once for the bytes of the reply of COMMIT and once for the last packet,
   and LINGER_CYCLES behind it.
   COMMIT_MORE_PAGES: page 0 is written up to three times (ramloader/src/swap.rs): interim, bootloader, and interim again after a fault.
   SIGN_S, only over the original bootloader (ramloader/src/engine/sign.rs): UNIT_TRIES tries of 1 s for each of the WORDS of
   ramloader/src/app_start.rs, the erase before them and the one after a fault. */
const DEADLINE = {BASE_S: 3.0, SCAN_BYTES_PER_S: 100000, UNIT_TRY_S: 2.0, UNIT_TRY_S_PER_64K: 8.0, UNIT_TRIES: 5, COMMIT_REPLY_S: 10.2,
  COMMIT_MORE_PAGES: 2, SIGN_S: 85.0};
const USB = {vendor: 0x5345, product: 0x1236};
const TOOL = {
  RECONNECTS: 2, RECONNECT_PAUSE_S: 2.0, BAUD: 115200, PACKAGE_MAGIC: "REOWONUP",
  BACKUP_FILES: [["internal.bin", ["internal"]], ["option.bin", ["opt"]], ["drive.bin", ["drive"]], ["fpga.bin", ["fpga_a", "gap", "fpga_b"]]],
};
// Page only (the tool has no such constant): the longest a reply waits for the end of a receive of a transport that waits its whole ms.
const RECEIVE_SLICE_S = 0.005;
const LOADER_LIMITS = {HEADER_LEN: 32, MAX_LEN: 24576};
const KIND_NAMES = Object.fromEntries(Object.entries(KINDS).map(([name, code]) => [code, name]));
const AREA_NAMES = Object.fromEntries(Object.entries(AREAS).map(([name, code]) => [code, name]));
const EMPTY = new Uint8Array(0);

// ---------------------------------------------------------------- bytes
const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

// `before`: the CRC-32 of the bytes in front of these.
function crc32(bytes, before = 0) {
  let c = ~before;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function hex8(n) { return (n >>> 0).toString(16).padStart(8, "0"); }
function toHex(bytes) { return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""); }

async function sha256Hex(bytes) {
  return toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

function pack(format, ...values) {
  // format letters: B u8, H u16, I u32, little endian
  const size = {B: 1, H: 2, I: 4};
  const out = new Uint8Array(format.split("").reduce((n, f) => n + size[f], 0));
  const view = new DataView(out.buffer);
  let at = 0;
  format.split("").forEach((f, i) => {
    if (f === "B") view.setUint8(at, values[i]);
    else if (f === "H") view.setUint16(at, values[i], true);
    else view.setUint32(at, values[i] >>> 0, true);
    at += size[f];
  });
  return out;
}

function view(bytes) { return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }

// ---------------------------------------------------------------- failures
// What an error of another library says, as part of a sentence.
const reasonOf = (err) => String(err && err.message ? err.message : err).replace(/\.$/, "");
class Failure extends Error {}
// The loader that runs is not the pinned image, or the page has no usable pin: nothing is written through it.
class NotPinned extends Failure {}
/* `fact` (also of a Refused, and of the Interrupted of noAnswerAfterCommit) is what happened, without the advice and without its full stop, for a
   text that gives an advice of its own. */
class LinkLost extends Failure {
  constructor(fact, advice) {
    super(advice ? `${fact}: ${advice}` : fact);
    this.fact = reasonOf(fact);
  }
}
class Refused extends Failure {
  constructor(reason, requestKind, detail) {
    super(refusalSentence(reason, requestKind, detail));
    this.fact = `The loader refused the request for ${doingOf(requestKind)} (code ${reason})`;
    this.reason = reason; this.requestKind = requestKind; this.detail = detail; this.battery = batteryFault(reason, detail);
  }
}
class SessionLost extends Refused {}
/* The link was lost and picking it up again failed, or the loader went silent after its confirmation: what the loader holds is not known.
   `noAnswer`: it was silent until the end of the wait behind the confirmation; false also for a loader that answered with a refusal. */
class Interrupted extends Failure {
  constructor(message, {noAnswer = false, fact, ...options} = {}) { super(message, options); this.noAnswer = noAnswer; this.fact = fact; }
}

// ---------------------------------------------------------------- frames
function encode(kind, seq, payload = EMPTY) {
  if (payload.length > WIRE.MAX_PAYLOAD) throw new Failure("A request is too long for the loader.");
  const head = concat(Uint8Array.from(SYNC), pack("BHH", kind, seq & 0xFFFF, payload.length), payload);
  return concat(head, pack("I", crc32(head)));
}

function findSync(buf) {
  for (let i = 0; i + SYNC.length <= buf.length; i++) {
    if (buf[i] === SYNC[0] && buf[i + 1] === SYNC[1] && buf[i + 2] === SYNC[2] && buf[i + 3] === SYNC[3]) return i;
  }
  return -1;
}

/* Finds frames in a byte stream the way the loader does: a start word, a length of at most MAX_PAYLOAD and a right CRC,
   else one byte is dropped and the held bytes are searched again. */
class FrameReader {
  constructor() { this.buf = EMPTY; }

  feed(data) {
    this.buf = concat(this.buf, data);
    const out = [];
    for (;;) {
      const at = findSync(this.buf);
      if (at < 0) { this.buf = this.buf.slice(Math.max(0, this.buf.length - SYNC.length + 1)); return out; }
      this.buf = this.buf.slice(at);
      if (this.buf.length < WIRE.HEADER_LEN) return out;
      const v = view(this.buf);
      const kind = v.getUint8(4), seq = v.getUint16(5, true), length = v.getUint16(7, true);
      const end = WIRE.HEADER_LEN + length + WIRE.CRC_LEN;
      if (length > WIRE.MAX_PAYLOAD) this.buf = this.buf.slice(1);
      else if (this.buf.length < end) return out;
      else if (v.getUint32(end - WIRE.CRC_LEN, true) === crc32(this.buf.subarray(0, end - WIRE.CRC_LEN))) {
        out.push({kind, seq, payload: this.buf.slice(WIRE.HEADER_LEN, end - WIRE.CRC_LEN)});
        this.buf = this.buf.slice(end);
      } else this.buf = this.buf.slice(1);
    }
  }

  // No byte came for IDLE_S while a frame is incomplete: give its first byte up and search the rest.
  idle() {
    if (this.buf.length) this.buf = this.buf.slice(1);
    return this.feed(EMPTY);
  }
}

// ---------------------------------------------------------------- deadlines
// HYPOTHESIS: rates and times are pessimistic bounds, not measurements of the loader; the unit check of the loader measures them.
// `units`: how many units of `unitBytes` the loader may write before it replies.
function replyDeadlineS(length = 0, unitBytes = 0, units = 1) {
  const unit = unitBytes ? DEADLINE.UNIT_TRIES * (DEADLINE.UNIT_TRY_S + DEADLINE.UNIT_TRY_S_PER_64K * unitBytes / 65536) : 0.0;
  return DEADLINE.BASE_S + length / DEADLINE.SCAN_BYTES_PER_S + units * unit;
}

const ORIGINAL_FLAG = 2;                                  // ramloader/src/protocol/request.rs ORIGINAL: on every CHECK and WRITE piece of a way back
/* HYPOTHESIS, as above: the pages that the loader may write in one WRITE piece of the original bootloader: the sign page, page 0, and the start
   code into page 0 once more after a fault (ramloader/src/engine/stream.rs). */
const ORIGINAL_BOOT_UNITS = 3;

/* Seconds from COMMIT until the loader answers again, at most: it writes every page of the area `row` (the one of the bootloader), however
   short the file is; `original`: over the original bootloader.
   A try ends at the first erase or word that fails, after 1 s (ramloader/src/fmc.rs BUSY_TIMEOUT_MS).
   HYPOTHESIS: 511 good words of a page take 0.25 s or less; the time from COMMIT to the answer on a scope would prove it. */
function commitDeadlineS(row, original) {
  const unitTryS = DEADLINE.UNIT_TRY_S + DEADLINE.UNIT_TRY_S_PER_64K * row.unitBytes / 65536;
  const pages = row.length / row.unitBytes + DEADLINE.COMMIT_MORE_PAGES;
  return DEADLINE.BASE_S + DEADLINE.COMMIT_REPLY_S + pages * DEADLINE.UNIT_TRIES * unitTryS + (original ? DEADLINE.SIGN_S : 0.0);
}

// Seconds after the first send at which the same frame is sent again: 0.5 s, then the gap doubles up to 4 s.
function* resendTimes() {
  let t = 0.0, gap = 2 * WIRE.SILENCE_S;
  for (;;) { t += gap; yield t; gap = Math.min(gap * 2, 4.0); }
}

// ---------------------------------------------------------------- sentences
// What the user is doing when the loader refuses, in plain words (the frame names stay inside the code).
const DOING = {
  HELLO: "connecting", CRC: "checking a range", READ: "reading", CHECK: "checking the data", WRITE: "writing", BOOT: "sending the bootloader",
  COMMIT: "confirming the bootloader", STATUS: "asking for the state", RESET: "restarting the loader", OFF: "switching off",
  PROOF: "accepting the backup", IMAGE: "asking which loader runs",
};
const SILENT_AFTER_COMMIT = "The loader did not answer after the confirmation of the bootloader: whether the bootloader is written is not known.";
const UNKNOWN_AFTER_COMMIT = (why) => `${SILENT_AFTER_COMMIT} ` +
  `Do not restart the scope or switch it off; wait five minutes, then connect to the loader again. Cause: ${why}.`;
// The end of the wait behind the confirmation; `lost` is the error of the last try, a LinkLost or a SessionLost (which is an answer).
function noAnswerAfterCommit(lost) {
  const why = lost.fact ?? reasonOf(lost);
  return new Interrupted(UNKNOWN_AFTER_COMMIT(why), {noAnswer: lost instanceof LinkLost, fact: `${SILENT_AFTER_COMMIT} Cause: ${why}`});
}
const RUN_AGAIN = "write the bootloader again (with a new backup if the loader refuses the old one)";
const NOT_RUNNING = "No port was chosen, or the browser found no scope. Connect the scope with the USB cable and switch it on, then press Connect " +
  "again and choose it. A scope with the original firmware is in the list only after the loader was started on it.";
/* COMMIT over the original bootloader needs the page at this address for the start code of the original app: NotReady with the address as
   its detail says that other bytes are in it (ramloader/README.md, "Write engine"). */
const START_CODE_PAGE = 0x0800C000;
const OTHER_START_CODE_PAGE = `The page of the flash at 0x${hex8(START_CODE_PAGE)} holds data the installer does not know, and the first install needs that ` +
  "page: nothing was written, the scope keeps its original firmware.";
/* The detail of a FlashFault over a flash chip that is too small or of an unknown type: one of these plus the ID of the chip
   (ramloader/src/engine/mod.rs, FPGA_CHIP_DETAIL); a smaller detail is an address. */
const CHIP_DETAIL = {FPGA: 0xF0000000, DRIVE: 0xD0000000};
function chipSentence(detail) {
  const mark = (detail & 0xFF000000) >>> 0, id = hex8(detail).slice(2);
  if (!Object.values(CHIP_DETAIL).includes(mark)) return null;
  const chip = mark === CHIP_DETAIL.FPGA ? "flash chip of the FPGA" : "flash chip of the drive";
  return id === "000000" || id === "ffffff" ? `The ${chip} does not answer (ID ${id}), so this step wrote nothing: switch the scope off and start the loader again.`
    : `The installer does not support the ${chip} in this scope (ID ${id}): it is too small or of an unknown type. This step wrote nothing.`;
}
const SENTENCES = {
  UnknownKind: (d) => `The loader does not know the request of ${d.doing}: this program and the loader differ in version.`,
  BadPayload: (d) => `The loader refused a request as malformed while ${d.doing}.`,
  NoSuchArea: () => "The loader has no such area.",
  BadSequence: () => "The loader lost the order of the requests: connect again.",
  NeedHello: () => "The loader has no open session (it restarted or the port was reopened): connect again.",
  ReadOnly: () => "The loader does not allow this write: the area is read only, or it needs the switch for the frozen FPGA slot.",
  OutOfRange: () => "The range lies outside the area or does not fit the erase units of the area.",
  NotChecked: () => "The loader has not checked this data yet: write again from the start.",
  CrcMismatch: (d) => `The loader's CRC-32 of the data is ${hex8(d.detail)}, which differs from the expected one: the data is damaged or is not the file.`,
  BatteryLow: () => "The battery is too low to write flash: leave the scope on the charger, then start the step again.",
  WrongPhase: (d) => `The loader is in another state for ${d.doing}: read its state again, or restart the loader.`,
  FlashFault: (d) => chipSentence(d.detail) ?? `The flash did not take the data at address 0x${hex8(d.detail)}: the area stays unfinished, write it again.`,
  BadOffset: (d) => `The loader expected the next piece of data at offset ${d.detail}.`,
  NotReady: (d) => d.detail === START_CODE_PAGE ? OTHER_START_CODE_PAGE : `The loader is not ready for ${d.doing}: no backup is accepted as proof yet, an area is unfinished, or the app is not valid.`,
  Internal: () => "The loader could not build its reply.",
  ImageChanged: (d) => `The code of the loader in memory has changed since its start (CRC-32 now ${hex8(d.detail)}), so it writes no bootloader: start the loader again.`,
  BusBusy: () => "Something else in the scope is using the flash bus, so the loader did not write: switch the scope " +
    "off, then switch it on with Save held, and start the install again.",
};
const PROOF_MISMATCH = (d) => `The loader's CRC-32 of the internal flash is ${hex8(d.detail)}, not the one of the stored backup: ` +
  "the backup is of another state of the scope, take a new one.";
/* What a refusal says of the battery: "low", "unread" (detail 0 of BatteryLow: a conversion failed, or it gave 0 mV, ramloader/src/engine/mod.rs,
   battery_ok; neither says that the battery is empty), or null for a refusal of another reason. */
const batteryFault = (reason, detail) => REASONS[reason] !== "BatteryLow" ? null : detail === 0 ? "unread" : "low";
const NO_BATTERY_READING = () => "The loader got no usable reading of the battery and refused to write flash: try again. If it refuses again, and only when no " +
  "message says to leave the scope on, switch it off, check that the battery is in place, and start the loader again.";

const doingOf = (requestKind) => DOING[KIND_NAMES[requestKind]] ?? `request ${requestKind}`;

/* The sentence of a refusal; request kind 0 = refused before a request (planRestore of rl_restore.js). */
function refusalSentence(reason, requestKind, detail) {
  const name = REASONS[reason];
  if (name === undefined) return `The loader refused the request for a reason this program does not know (code ${reason}).`;
  const cmd = KIND_NAMES[requestKind];
  if (batteryFault(reason, detail) === "unread") return NO_BATTERY_READING();
  const text = name === "CrcMismatch" && cmd === "PROOF" ? PROOF_MISMATCH : SENTENCES[name];
  return text({doing: doingOf(requestKind), detail});
}

// ---------------------------------------------------------------- the end of a HELLO reply
/* The places of the fields behind the area rows of a HELLO reply. An older loader ends at the rows: it leaves out no area and always asks
   the flash chip of the FPGA for its ID. `unreadable` is a mask of areas like the one of the unfinished areas. LENGTH: the end of the first two
   fields; a loader that ends there has no write over its own copy. */
const HELLO_TRAILER = {UNREADABLE: 0, FPGA_ID_READ: 2, LENGTH: 3, OWN_COPY: 3, OWN_COPY_START: 4, OWN_COPY_LENGTH: 8, OWN_COPY_CRC: 12, OWN_COPY_END: 16};
// The byte OWN_COPY; every other value is closed.
const OWN_COPY = {OPEN: 1, REPEAT: 2};
/* The one write over the loader's own copy in the flash (ramloader/README.md "Over the loader's own copy"): {mustRepeat, start, length, crc32} of the
   stream in the area app, or null: closed. `mustRepeat`: its last step stopped, and nothing starts until the stream is written again. */
function ownCopyOf(bytes) {
  const state = bytes[HELLO_TRAILER.OWN_COPY];
  if (bytes.length < HELLO_TRAILER.OWN_COPY_END || !Object.values(OWN_COPY).includes(state)) return null;
  const word = (at) => view(bytes).getUint32(at, true);
  return {mustRepeat: state === OWN_COPY.REPEAT, start: word(HELLO_TRAILER.OWN_COPY_START), length: word(HELLO_TRAILER.OWN_COPY_LENGTH), crc32: word(HELLO_TRAILER.OWN_COPY_CRC)};
}
function helloTrailer(bytes) {
  if (bytes.length < HELLO_TRAILER.LENGTH) return {unreadable: 0, fpgaIdRead: true, ownCopy: null};
  return {unreadable: view(bytes).getUint16(HELLO_TRAILER.UNREADABLE, true), fpgaIdRead: bytes[HELLO_TRAILER.FPGA_ID_READ] !== 0, ownCopy: ownCopyOf(bytes)};
}

// ---------------------------------------------------------------- the pinned loader image
// The four numbers that name a loader image, in the order of the loader's reply.
const IMAGE_FIELDS = ["image_length", "header_crc", "read_only_length", "read_only_crc"];
const imageText = (i) => `${i.image_length} bytes, header CRC-32 ${hex8(i.header_crc)}, read-only part ${i.read_only_length} bytes with CRC-32 ${hex8(i.read_only_crc)}`;

function unpackImage(payload) {
  if (payload.length !== 4 * IMAGE_FIELDS.length) throw new Failure("The loader's answer about its image is not readable: this program and the loader differ in version.");
  return Object.fromEntries(IMAGE_FIELDS.map((name, i) => [name, view(payload).getUint32(4 * i, true)]));
}

// The image a pin line names (the rules of ramloader_pin.py parse); a NotPinned sentence for no pin and for a damaged one.
function parsePin(text) {
  if (text === null) throw new NotPinned("No loader image is pinned: nothing is written to the scope. Its state and a backup can still be read.");
  let pin = null;
  try { pin = JSON.parse(text); } catch (err) { /* not readable: refused below */ }
  const crc = (value) => typeof value === "string" && /^[0-9a-f]{8}$/.test(value);
  const size = (value, limit) => Number.isInteger(value) && value >= LOADER_LIMITS.HEADER_LEN && value <= limit;
  const good = pin !== null && typeof pin === "object" && Object.keys(pin).sort().join() === ["sha256", ...IMAGE_FIELDS].sort().join() &&
    typeof pin.sha256 === "string" && /^[0-9a-f]{64}$/.test(pin.sha256) && crc(pin.header_crc) && crc(pin.read_only_crc) &&
    size(pin.image_length, LOADER_LIMITS.MAX_LEN) && size(pin.read_only_length, pin.image_length);
  if (!good) throw new NotPinned("The pin of the loader image is damaged: nothing is written to the scope. Get this program and its pin again.");
  return {image_length: pin.image_length, header_crc: parseInt(pin.header_crc, 16), read_only_length: pin.read_only_length, read_only_crc: parseInt(pin.read_only_crc, 16)};
}

// ---------------------------------------------------------------- the link
/* One request at a time over a transport: send, wait for the reply of that sequence number, resend the same frame while silent.
   `transport` is the one of the tools, {async send(bytes): done when the bytes have left the PC; async receive(ms) -> what arrived
   within ms}. It may wait the whole ms; the early return the loader protocol needs is made here (receiveEarly). `host` is what only this
   page has: now(), async sleep(s), async reopen() and loaderPin() -> the pinned image (NotPinned: none). A request of WRITE_KINDS leaves
   only after the loader named that image in this session, or behind acceptOwnCopy. */
class Link {
  constructor(transport, host, seq = 0) {
    this.transport = transport; this.host = host; this.seq = seq; this.reader = new FrameReader(); this.dropped = 0; this.resent = 0;
    this.mayWrite = false;
  }

  reconnect() { this.reader = new FrameReader(); }

  // `exchange` behind the rule of the pin: every request of this page goes through here.
  async ask(kindName, payload, deadlineS) {
    if (kindName === "HELLO") this.mayWrite = false;                 // a new session can be with another loader
    else if (WRITE_KINDS.includes(kindName)) await this.requirePinnedImage();
    return this.exchange(kindName, payload, deadlineS);
  }

  // The image the loader runs, or null when the loader does not know the request.
  async image() {
    try { return unpackImage(await this.ask("IMAGE", EMPTY, replyDeadlineS())); } catch (err) {
      if (!(err instanceof Refused) || REASONS[err.reason] !== "UnknownKind") throw err;
      return null;
    }
  }

  // NotPinned unless the loader runs the pinned image of the port. Asked once per session, before its first CHECK or BOOT piece (the loader
  // does not name its image while a CHECK or WRITE stream is open).
  async requirePinnedImage() {
    if (this.mayWrite) return;
    const pin = this.host.loaderPin(), running = await this.image();
    if (running === null) throw new NotPinned("The loader does not name its image, so it is not the pinned one: nothing is written. Start the pinned loader.");
    if (IMAGE_FIELDS.some((name) => running[name] !== pin[name])) {
      throw new NotPinned(`The loader that runs is not the pinned one: nothing is written. It has ${imageText(running)}; pinned is ${imageText(pin)}.`);
    }
    this.mayWrite = true;
  }

  /* For the write over the loader's own copy, once per session: this loader takes no other write then and is the only program of the scope, so it is
     used whatever the pin says. */
  acceptOwnCopy() { this.mayWrite = true; }

  // What the transport gives for `waitS` seconds, but at the first bytes: a transport that waits its whole ms is asked in slices of
  // RECEIVE_SLICE_S, so a reply is seen at most one slice after it arrived (a transport that returns early is not slowed down).
  async receiveEarly(waitS) {
    const {transport, host} = this, end = host.now() + waitS;
    for (;;) {
      const left = end - host.now(), data = await transport.receive(Math.max(0.0, Math.min(left, RECEIVE_SLICE_S)) * 1000);
      if (data.length || end - host.now() <= WIRE.TICK_S) return data;
    }
  }

  async exchange(kindName, payload, deadlineS) {
    const kind = KINDS[kindName], seq = this.seq, {transport, host} = this;
    const frame = encode(kind, seq, payload);
    const t0 = host.now();
    await transport.send(frame);
    const resends = resendTimes();
    let due = resends.next().value, quietSince = t0;
    for (;;) {
      const now = host.now();
      if (now - t0 >= deadlineS - WIRE.TICK_S) {
        throw new LinkLost(`The loader does not answer within ${deadlineS.toFixed(0)} s while ${DOING[kindName]}`, "check the cable and the scope, then start again.");
      }
      const data = await this.receiveEarly(Math.max(0.0, Math.min(due, deadlineS) - (now - t0)));
      let frames;
      if (data.length) { quietSince = host.now(); frames = this.reader.feed(data); }
      else frames = host.now() - quietSince >= WIRE.IDLE_S ? this.reader.idle() : [];
      const reply = this.replyOf(frames, kind, seq);
      if (reply !== null) { this.seq = (seq + 1) & 0xFFFF; return this.payloadOf(reply); }
      if (host.now() - t0 >= due - WIRE.TICK_S) {
        await transport.send(frame);
        this.resent += 1;
        due = resends.next().value;
      }
    }
  }

  replyOf(frames, kind, seq) {
    let found = null;
    for (const got of frames) {
      if (got.seq === seq && (got.kind === (kind | WIRE.REPLY_FLAG) || got.kind === WIRE.ERROR_KIND) && found === null) found = got;
      else this.dropped += 1;
    }
    return found;
  }

  payloadOf(reply) {
    if (reply.kind !== WIRE.ERROR_KIND) return reply.payload;
    if (reply.payload.length !== 6) throw new Failure("The loader sent a refusal that is not readable: this program and the loader differ in version.");
    const v = view(reply.payload);
    const reason = v.getUint8(0), requestKind = v.getUint8(1), detail = v.getUint32(2, true);
    const Kind = ["NeedHello", "BadSequence"].includes(REASONS[reason]) ? SessionLost : Refused;
    throw new Kind(reason, requestKind, detail);
  }
}

return {
  SYNC, WIRE, KINDS, WRITE_KINDS, AREAS, ACCESS, REASONS, DEADLINE, USB, TOOL, RECEIVE_SLICE_S, LOADER_LIMITS,
  KIND_NAMES, AREA_NAMES, EMPTY, crc32, hex8, toHex, sha256Hex, concat, pack, view, reasonOf, Failure, NotPinned, LinkLost,
  Refused, SessionLost, Interrupted, encode, FrameReader, replyDeadlineS, commitDeadlineS, resendTimes, ORIGINAL_FLAG, ORIGINAL_BOOT_UNITS,
  DOING, UNKNOWN_AFTER_COMMIT, noAnswerAfterCommit, RUN_AGAIN, NOT_RUNNING, START_CODE_PAGE, CHIP_DETAIL, SENTENCES, batteryFault, refusalSentence, HELLO_TRAILER, OWN_COPY, helloTrailer, IMAGE_FIELDS, imageText,
  parsePin, Link,
};
})();
if (typeof module === "object") module.exports = RLWire;
