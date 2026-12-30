// A unit whose loader is the program `ramloader-host` (ramloader/host/README.md): the engine and the `Link` of the loader image over chip
// files. The rig of the page tests sends frames to it and queries it. The faults of the link and the time are made here, on the way of the
// frames: the program answers at once, and a reply becomes ready on a virtual clock. Writes: the chip files below the directory it is given.
import {spawn} from "node:child_process";
import {closeSync, openSync, mkdirSync, readSync, writeFileSync} from "node:fs";
import {createInterface} from "node:readline";
import {join} from "node:path";
import {crc32} from "node:zlib";
import assert from "node:assert/strict";

const FLASH_BASE = 0x08000000, OPTION_BASE = 0x1FFFF7E0;
const INTERNAL_BYTES = 0x80000, OPTION_BYTES = 48, DRIVE_BYTES = 8 << 20, FPGA_BYTES = 2 << 20;
const PAGE = 2048, APP_AT = 0x6000, RECORD_AT = 0x7CFF0, MARKER_AT = 0x40;
const SETTINGS = {battery_mv: 4000, chip_id: 0x0F300E04, page_fault: "none"};
const HELLO_HEAD = 18, HELLO_ROW = 14, ROW_LENGTH_AT = 6;     // the area count is the last byte of the head; a row begins with the area code
const PAYLOAD_AT = 9, CRC_BYTES = 4, PIECE_HEAD = 18;         // sync, kind, sequence, length; area, flags, start, offset, total, CRC-32
const REPLY_FLAG = 0x80, ERROR_KIND = 0xFF, UNKNOWN_KIND = 1;
const LOADER_IDLE_S = 0.1, LOADER_IDLE_WAIT_MS = 130;          // IDLE_MS of the `Link`; the program measures it in real time

// The chip of each area, where the area begins in it and in the addresses of the engine, and the size of its write units.
const AREAS = {
  internal: ["internal.bin", 0], boot: ["internal.bin", 0], app: ["internal.bin", APP_AT], status: ["internal.bin", 0x7D000],
  cal: ["internal.bin", 0x7D800], opt: ["option.bin", 0], drive: ["drive.bin", 0], fpga_a: ["fpga.bin", 0], gap: ["fpga.bin", 0xC0000],
  fpga_b: ["fpga.bin", 0x100000],
};
// The areas the engine writes (the gap: the jump record behind slot B), by the chip names of its report: first byte, end, write unit, name.
const WRITTEN = {
  internal: [[FLASH_BASE, FLASH_BASE + APP_AT, PAGE, "boot"], [FLASH_BASE + APP_AT, FLASH_BASE + 0x7D000, PAGE, "app"]],
  drive: [[0, DRIVE_BYTES, 4096, "drive"]],
  fpga: [[0, 0xC0000, 65536, "fpga_a"], [0xC0000, 0x100000, 65536, "gap"], [0x100000, FPGA_BYTES, 65536, "fpga_b"]],
};

function noise(bytes, seed) {
  let state = (seed * 2654435761) >>> 0 || 1;
  for (let i = 0; i < bytes.length; i++) {
    state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0;
    bytes[i] = state & 0xFF;
  }
}

/** The chips of a unit with our bootloader and a valid app. Most of the big chips is erased: the program starts in the time it takes to
 * load the bytes that are not. */
function chipsOfAUnit() {
  const internal = Buffer.alloc(INTERNAL_BYTES, 0xFF), option = Buffer.alloc(OPTION_BYTES);
  const drive = Buffer.alloc(DRIVE_BYTES, 0xFF), fpga = Buffer.alloc(FPGA_BYTES, 0xFF);
  const appBytes = 4 * PAGE;
  noise(internal.subarray(0, 0x14000), 1); noise(internal.subarray(0x7D000), 2); noise(option, 3);
  for (const at of [0, 0x400000, DRIVE_BYTES - 0x1000]) noise(drive.subarray(at, at + (at ? 0x1000 : 0x10000)), 4 + at);
  for (const [at, length] of [[0, 0x30000], [0xC0000, 0x1000], [0x100000, 0x4000]]) noise(fpga.subarray(at, at + length), 7 + at);
  internal.writeUInt32LE(0x20010000, 0); internal.writeUInt32LE(FLASH_BASE + 0x145, 4);
  internal.write("REOWBOOT", MARKER_AT, "latin1");
  internal.writeUInt32LE(0x20010000, APP_AT); internal.writeUInt32LE(FLASH_BASE + APP_AT + 0x101, APP_AT + 4);
  internal.write("ReOW", RECORD_AT, "latin1");
  internal.writeUInt32LE(appBytes, RECORD_AT + 4); internal.writeUInt32LE(crc32(internal.subarray(APP_AT, APP_AT + appBytes)), RECORD_AT + 8);
  return {"internal.bin": internal, "option.bin": option, "drive.bin": drive, "fpga.bin": fpga};
}

/** The frame with changed payload bytes and a right CRC-32: a fault inside the loader's or the host's memory, not of the link. */
function framed(frame, payload) {
  const head = Buffer.concat([frame.subarray(0, PAYLOAD_AT), payload]);
  head.writeUInt16LE(payload.length, PAYLOAD_AT - 2);
  const tail = Buffer.alloc(CRC_BYTES);
  tail.writeUInt32LE(crc32(head));
  return Buffer.concat([head, tail]);
}

// Whether a CHECK, WRITE or BOOT frame ends its stream.
function isLastPiece(frame) {
  const at = PAYLOAD_AT + 6, piece = frame.length - PAYLOAD_AT - PIECE_HEAD - CRC_BYTES;
  return frame.readUInt32LE(at) + piece === frame.readUInt32LE(at + 4);
}

/** One run of the program on the files of `dir`. */
class Loader {
  constructor(program, dir) {
    this.child = spawn(program, [dir], {stdio: ["pipe", "pipe", "pipe"]});
    this.sent = this.got = 0; this.served = this.replied = -1; this.unfinished = [];
    this.chunks = []; this.changes = []; this.end = null; this.wake = () => {};
    this.child.stdin.on("error", () => {});                  // a program that ended says why on stderr
    this.child.stdout.on("data", (data) => { this.chunks.push(data); this.got += data.length; this.wake(); });
    createInterface({input: this.child.stderr}).on("line", (line) => this.told(line));
    this.closed = new Promise((resolve) => this.child.on("close", () => { this.end ??= "the program ended"; this.wake(); resolve(); }));
  }

  told(line) {
    const words = line.split(" ");
    if (words[0] === "served") {
      this.served = Number(words[1]); this.replied = Number(words[3]);
      this.unfinished = words[5] === "-" ? [] : words[5].split(",").map(Number);
      this.wake();
    }
    else if (words[0] === "erase" || words[0] === "program") this.changes.push([words[0], words[1], Number(words[2]), Number(words[3])]);
    else if (words[0] === "end:") this.end = words.slice(1).join(" ");
    else this.end = line;
  }

  /** Waits until the program has served all it got, or has ended: it tells no `served` for the request it ends with. The bytes of its
   * replies. */
  async idle() {
    while (!(this.served === this.sent && this.got === this.replied) && this.end === null) await new Promise((resolve) => { this.wake = resolve; });
    if (this.end !== null) await this.closed;
    const data = Buffer.concat(this.chunks);
    this.chunks = [];
    return data;
  }

  async deliver(bytes) { this.child.stdin.write(bytes); this.sent += bytes.length; return this.idle(); }
  async stop() { this.child.stdin.end(); await this.closed; }
}

/** `options`: the program, a directory for the chip files, the `kinds` of the protocol and the seconds the write of a COMMIT takes. Every
 * `call` is done in the order of the calls. Times are of the virtual clock. */
export class EngineUnit {
  constructor({program, dir, kinds, areas, bootWriteS}) {
    Object.assign(this, {program, dir, kinds, bootWriteS});
    this.kindNames = Object.fromEntries(Object.entries(kinds).map(([name, code]) => [code, name]));
    this.areaNames = Object.fromEntries(Object.entries(areas).map(([name, code]) => [code, name]));
    this.chips = chipsOfAUnit(); this.inflight = 0; this.last = Promise.resolve(); this.loader = null;
    mkdirSync(dir, {recursive: true});
  }

  call(request) {
    this.inflight++;
    const done = this.last.then(() => {
      const method = this[`op_${request.op}`];
      assert.ok(method, `no operation ${request.op}`);
      return method.call(this, request);
    });
    this.last = done.catch(() => {});
    return done.finally(() => { this.inflight--; });
  }

  query(what, extra = {}) { return this.call({op: "query", what, ...extra}).then((r) => r.value); }
  fault(name, extra = {}) { return this.call({op: "fault", name, ...extra}); }
  close() { return this.call({op: "stop"}); }

  async op_stop() { if (this.loader) await this.loader.stop(); this.loader = null; }

  /** A unit as `chipsOfAUnit` says, its loader started, on a new port. */
  async op_new() {
    await this.op_stop();
    for (const [name, bytes] of Object.entries(this.chips)) writeFileSync(join(this.dir, name), bytes);
    this.settings = {...SETTINGS}; this.changes = []; this.executed = {}; this.previous = null; this.gone = false;
    this.lastWriteS = 0;
    this.image = null; this.areaLengths = {}; this.hangAfterCommit = this.noImageKind = false;
    this.readGlitches = []; this.streamGlitches = [];
    this.saveSettings();
    this.op_new_port();
    await this.start();
  }

  /** The same unit switched off and on and its loader started again (the chip files as they are), behind a new port. */
  async op_restart() { await this.op_stop(); this.op_new_port(); this.gone = false; this.executed = {}; await this.start(); }

  /** The same unit, its loader still running, behind a new port. */
  op_new_port() {
    this.t = 0; this.busyUntil = 0; this.lastSend = 0; this.unanswered = false; this.queue = []; this.down = false;
    this.sent = this.reopened = 0;
    this.cutAt = null; this.reopenFails = false; this.onPiece = null;
    this.rules = {request: {lost: new Set(), kinds: new Set()}, reply: {kinds: new Set()}};
  }

  async start() { this.loader = new Loader(this.program, this.dir); this.previous = null; await this.loader.idle(); }

  saveSettings() { writeFileSync(join(this.dir, "settings.txt"), Object.entries(this.settings).map(([name, value]) => `${name} = ${value}\n`).join("")); }
  set(name, value) { this.settings[name] = value; this.saveSettings(); }

  op_unit({set}) {
    for (const [name, value] of Object.entries(set)) { assert.ok(name in SETTINGS, name); this.set(name, value); }
  }

  op_model({set}) {
    const switches = {
      image: (v) => { this.image = v; },
      area_lengths: (v) => { this.areaLengths = v; },         // a unit with smaller chips: HELLO names these lengths, the loader serves the rest as before
      last_write_s: (v) => { this.lastWriteS = v; },          // the seconds the loader needs for the last piece of a WRITE; its reply comes behind them
      hang_after_commit: (v) => { this.hangAfterCommit = v; }, no_image_kind: (v) => { this.noImageKind = v; },
      commit_fault: (v) => this.set("commit_fault", v ? "9" : "none"), image_changed: (v) => this.set("image", v ? "changed" : "intact"),
    };
    for (const [name, value] of Object.entries(set)) { assert.ok(switches[name], `no switch ${name}`); switches[name](value); }
  }

  op_fault({name, at, kind, value, area, command, offset, mask, mv}) {
    const faults = {
      request_lost: () => this.rules.request.lost.add(at),
      cut_at_request_of: () => this.rules.request.kinds.add(this.kinds[kind]), reply_lost_of: () => this.rules.reply.kinds.add(this.kinds[kind]),
      no_kind_faults: () => { this.rules.request.kinds.clear(); this.rules.reply.kinds.clear(); },
      cut_at: () => { this.cutAt = value; }, reopen_fails: () => { this.reopenFails = value; },
      read_glitch: () => this.readGlitches.push({area, offset, mask}), stream_glitch: () => this.streamGlitches.push({command, offset, mask}),
      cut_in_write: () => { this.onPiece = (pieceAt) => { if (pieceAt >= offset) { this.onPiece = null; this.cutAt = this.sent; } }; },
      battery_drop_in_write: () => { this.onPiece = (pieceAt) => { if (pieceAt >= offset) this.set("battery_mv", mv); }; },
      no_hook: () => { this.onPiece = null; },
    };
    assert.ok(faults[name], `no fault ${name}`);
    faults[name]();
  }

  // ---------------------------------------------------------------- the way of a frame to the loader and of its reply back
  async op_send({data}) {
    const index = this.sent++;
    let frame = Buffer.from(data);
    if (this.rules.request.kinds.has(frame[4])) this.cutAt = index;
    if (this.cutAt !== null && index >= this.cutAt) this.down = true;
    const {lost} = this.rules.request;
    if (this.down || this.gone || lost.has(index) || lost.has("all")) return;
    await this.silence();
    this.lastSend = this.t;
    const name = this.kindNames[frame[4]], repeated = this.previous !== null && frame.equals(this.previous);
    this.previous = frame;
    if (!repeated) this.executed[name] = (this.executed[name] || 0) + 1;
    if (["CHECK", "WRITE", "BOOT"].includes(name)) frame = this.piece(name, frame);
    await this.deliver(frame, name, repeated);
  }

  piece(name, frame) {
    const payload = Buffer.from(frame.subarray(PAYLOAD_AT, -CRC_BYTES)), offset = payload.readUInt32LE(6);
    if (name === "WRITE") this.onPiece?.(offset);
    const glitch = this.streamGlitches.findIndex((g) => g.command === name && g.offset === offset);
    if (glitch < 0) return frame;
    payload[PIECE_HEAD] ^= this.streamGlitches.splice(glitch, 1)[0].mask;
    return framed(frame, payload);
  }

  /** The loader gives an incomplete frame up after a silence; one may be in it when a frame got no reply. */
  async silence() {
    if (!this.unanswered || this.t - this.lastSend < LOADER_IDLE_S || this.gone) return;
    this.unanswered = false;
    await new Promise((resolve) => setTimeout(resolve, LOADER_IDLE_WAIT_MS));
    this.take(await this.loader.idle(), null);
  }

  /** The loader answers a repeat from its copy of the reply: it does not execute the request again. */
  async deliver(frame, name, repeated) {
    const replies = await this.loader.deliver(frame), changes = this.loader.changes.splice(0);
    this.changes.push(...changes);
    this.unanswered = replies.length === 0;
    if (name === "WRITE" && !repeated && isLastPiece(frame)) this.busyUntil = Math.max(this.t, this.busyUntil) + this.lastWriteS;
    this.take(replies, frame);
    if (name === "COMMIT" && !repeated && replies[4] !== ERROR_KIND) {
      this.busyUntil += this.bootWriteS;
      this.gone = this.hangAfterCommit;
    }
    if (this.loader.end === "reset" || this.loader.end === "off") this.gone = true;
    else assert.equal(this.loader.end, null, "ramloader-host");
  }

  /** The replies of the loader go into the queue of the port, each ready when the loader gets to its request. */
  take(replies, request) {
    for (let at = 0; at < replies.length;) {
      const end = at + PAYLOAD_AT + replies.readUInt16LE(at + PAYLOAD_AT - 2) + CRC_BYTES;
      const frame = this.changedReply(replies.subarray(at, end), request);
      const {kinds} = this.rules.reply;
      at = end;
      this.busyUntil = Math.max(this.t, this.busyUntil);
      if (this.down || kinds.has(frame[4] & ~REPLY_FLAG)) continue;
      this.queue.push({at: this.busyUntil, frame});
    }
  }

  changedReply(frame, request) {
    const name = this.kindNames[frame[4] & ~REPLY_FLAG];
    if (name === "IMAGE" && this.noImageKind) {
      const refusal = Buffer.from(frame);
      refusal[4] = ERROR_KIND;
      return framed(refusal, Buffer.from([UNKNOWN_KIND, this.kinds.IMAGE, 0, 0, 0, 0]));
    }
    if (name === "HELLO" && frame[4] !== ERROR_KIND && Object.keys(this.areaLengths).length) return framed(frame, this.shorterAreas(frame));
    if (name === "IMAGE" && this.image) {
      const numbers = Buffer.alloc(16);
      this.image.forEach((number, i) => numbers.writeUInt32LE(number, 4 * i));
      return framed(frame, numbers);
    }
    if (name !== "READ" || !this.readGlitches.length) return frame;
    const area = this.areaNames[request[PAYLOAD_AT]], start = request.readUInt32LE(PAYLOAD_AT + 1);
    const payload = Buffer.from(frame.subarray(PAYLOAD_AT, -CRC_BYTES));
    const hit = this.readGlitches.findIndex((g) => g.area === area && g.offset >= start && g.offset < start + payload.length);
    if (hit < 0) return frame;
    const [{offset, mask}] = this.readGlitches.splice(hit, 1);
    payload[offset - start] ^= mask;
    return framed(frame, payload);
  }

  /** The payload of a HELLO reply with the lengths of `areaLengths` in the rows of the area table. */
  shorterAreas(frame) {
    const payload = Buffer.from(frame.subarray(PAYLOAD_AT, -CRC_BYTES));
    for (const [area, length] of Object.entries(this.areaLengths)) {
      const row = Array.from({length: payload[HELLO_HEAD - 1]}, (_, i) => HELLO_HEAD + i * HELLO_ROW).find((at) => this.areaNames[payload[at]] === area);
      assert.ok(row !== undefined && length <= payload.readUInt32LE(row + ROW_LENGTH_AT), `no area ${area} of at least ${length} bytes`);
      payload.writeUInt32LE(length, row + ROW_LENGTH_AT);
    }
    return payload;
  }

  /** The first reply that is ready within `s` seconds, else the time goes by: the bytes of the reply, or null, and the clock. */
  async op_advance({s}) {
    const until = this.t + s;
    let first = null;
    for (const item of this.queue) if (item.at <= until && (first === null || item.at < first.at)) first = item;
    if (first === null) { this.t = until; await this.silence(); return {data: null, t: this.t}; }
    this.queue.splice(this.queue.indexOf(first), 1);
    this.t = Math.max(this.t, first.at);
    return {data: Uint8Array.from(first.frame), t: this.t};
  }

  op_reopen() {
    if (this.reopenFails) throw new Error("the port is not there");
    this.down = false; this.queue = []; this.cutAt = null; this.reopened++;
    return {t: this.t};
  }

  // ---------------------------------------------------------------- what a test asks about the unit
  /** [area, offset of the write unit] of each change of `kind`, in order. */
  units(kind) {
    const list = [];
    for (const [what, chip, address, length] of this.changes) {
      if (what !== kind) continue;
      const [start, , unit, area] = WRITTEN[chip].find(([first, end]) => address >= first && address < end);
      for (let at = Math.floor((address - start) / unit) * unit; at < address - start + length; at += unit) {
        const before = list[list.length - 1];
        if (!before || before[0] !== area || before[1] !== at) list.push([area, at]);
      }
    }
    return list;
  }

  /** The units the loader programmed, in the order of the last program of each: the unit with the mark of an area is behind the others. */
  programmed() {
    const units = this.units("program");
    return units.filter(([area, at], i) => !units.slice(i + 1).some(([a, b]) => a === area && b === at));
  }

  bytes({area, offset, length}) {
    const [name, base] = AREAS[area], bytes = Buffer.alloc(length), file = openSync(join(this.dir, name), "r");
    readSync(file, bytes, 0, length, base + offset);
    closeSync(file);
    return bytes.toString("hex");
  }

  async op_query(request) {
    const answers = {
      executed: () => ({...this.executed}), programmed: () => this.programmed(), erased: () => this.units("erase"), unfinished: () => this.loader.unfinished.map((code) => this.areaNames[code]).sort(),
      reopened: () => this.reopened, gone: () => this.gone, sent: () => this.sent, bytes: () => this.bytes(request),
    };
    assert.ok(answers[request.what], `no query ${request.what}`);
    return {value: await answers[request.what]()};
  }
}
