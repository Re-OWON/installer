// The helpers of the page tests: a unit with the engine of the loader (ramloader/host/engine_unit.mjs), a virtual clock, a fake navigator.serial with real web streams
// and a fake backup folder, one unit per Rig. Shared by ramloader_page_test.mjs and ramloader_page_shots.mjs (the shots build the states of
// the page through the same Controller and the same fake port). `makeHarness` takes what the host has: the page's core `RL`, the oracle JSON
// (USB id, baud rate) the path of the program ramloader-host and a directory for the chip files. Opens no port.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {EngineUnit} from "../ramloader/host/engine_unit.mjs";
import {FakeConsole, makeImage} from "../common/rl_start_fake.mjs";
import RLRescue from "../common/rl_rescue.js";
import RLRestore from "../common/rl_restore.js";
import RLSession from "../common/rl_session.js";
import RLStock from "../common/rl_stock.js";
import ReowonStockStream from "../common/stock_v8_8_2.js";

export const unhex = (text) => Uint8Array.from(Buffer.from(text, "hex"));
export const hex = (bytes) => Buffer.from(bytes).toString("hex");
const concatBytes = (chunks) => { let n = 0; for (const c of chunks) n += c.length; const out = new Uint8Array(n); let o = 0; for (const c of chunks) { out.set(c, o); o += c.length; } return out; };
const sameBytes = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
// A valid *IDN? answer of the original firmware V8.8.2 (its format: RLStock.classifyIdn).
export const STOCK_IDN_REPLY = new TextEncoder().encode("OWON,HDS307S,0,V8.8.2");

export function blob(n, seed = 5) {
  let state = (seed * 2654435761) >>> 0 || 1;
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0;
    out[i] = state & 0xFF;
  }
  return out;
}

function withBytes(image, at, bytes) {
  image.set(bytes, at);
  return image;
}

/** Images of the form the loader asks for: the vectors of an app, vectors and marker of our bootloader, the header of our FPGA image. */
export const appBlob = (n, seed) => withBytes(blob(n, seed), 0, [0, 0, 1, 0x20, 1, 0x61, 0, 8]);
export const bootBlob = (n, seed) =>
  withBytes(withBytes(blob(n, seed), 0, [0, 0, 1, 0x20, 0x45, 1, 0, 8]), 0x40, new TextEncoder().encode("REOWBOOT"));
const withFpgaHeader = (image) => withBytes(withBytes(image, 0x20, [0xCC, 0x55, 0xAA, 0x33]), 0x38, [0xC3, 0, 0, 6, 0, 0, 0, 1]);
export const fpgaBlob = (n, seed) => withFpgaHeader(blob(n, seed));

export const fileOf = (name, bytes) => ({name, arrayBuffer: async () => Uint8Array.from(bytes).buffer});
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
// The names of the files of a release: today's (toolchain/package/file_names.py) and those of 0.1.2, which calls the board `hds307s` "parallel".
export const NAMES = {update: (board) => `reowon-${board}-update-1.2.3-012345678.upp`,
  starter: (board, model) => `reowon-${board}-starter_${model.toLowerCase()}-1.2.3-012345678.upp`};
const FILES_0_1_2 = {parallel: "REOWON-HDS307S-HDS272-HDS242.UPP", hds2102_ls: "REOWON-HDS2102-HDS310S.UPP", hds2202_ls: "REOWON-HDS2202-HDS3202S.UPP"};
export const NAMES_0_1_2 = {update: (board) => FILES_0_1_2[board], starter: (_board, model) => `Scope-${model}.upp`};
export const RELEASE = NAMES.update("hds307s");
// Board -> its release file in a sentence for the user.
export const RELEASE_WORDS = {hds307s: "the release file for the HDS307S, HDS272S, HDS272, HDS242S or HDS242 (reowon-hds307s-update-….upp)",
  hds2102_ls: "the release file for the HDS2102S, HDS2102 or HDS310S (reowon-hds2102_ls-update-….upp)",
  hds2202_ls: "the release file for the HDS2202S, HDS2202 or HDS3202S (reowon-hds2202_ls-update-….upp)"};
// The loader of the release files made here, and the pin line of the page changed to name it.
export const LOADER = makeImage();
export const releasePin = (pagePin) => JSON.stringify({...JSON.parse(pagePin), sha256: sha256(LOADER)});

const ORIGINAL = {bytes: RLRestore.ORIGINAL.codeBytes, crc: RLRestore.ORIGINAL.codeCrcs[0], erasedTo: 0x7D000};   // its app: ORACLE.original_app_at

// The 20 bytes of the model tag `tag` in internal.bin (rl_session.js TAG_AT), or of its version or model; "" = a scope that names none.
export const tagField = (tag) => Uint8Array.from({length: 20}, (_, i) => tag.charCodeAt(i) || 0);

// For originalUnit: a scope named `model` with the tag `tag`.
export const otherBoardOf = (model, tag) => (internal) => {
  internal.set(tagField(tag), RLSession.TAG_AT);
  internal.set(tagField(model), RLRestore.MODEL_AT);
};

// For originalUnit: the unit as our Scope.upp leaves it, the loader in the place of the app (toolchain/package/loader_start.py START_CODE_BYTES).
export const loaderPackageOf = (model) => (internal) => {
  internal.set([0x52, 0x4C, 0x44, 0xD2], RLRestore.ORIGINAL.appAt + 0x80);
  internal.set(new TextEncoder().encode(`${model}\0`), RLRestore.MODEL_AT);
  internal.set(tagField(RLStock.MODELS.find((row) => row.model === model)?.tag ?? ""), RLSession.TAG_AT);
};

// For originalUnit: a scope of the board of the HDS2102 with the tag `tag`, with its original FPGA image.
export const hds2102Of = (RL, tag, version = "V4.7.1") => (internal, fpga) => {
  internal.set(tagField(tag), RLSession.TAG_AT);
  internal.set(tagField(version), RLSession.VERSION_AT);
  setOriginalImage(RL, fpga, 0x6B9C037A);                          // ORIGINAL_IMAGES of rl_session.js, `hds2102_ls`
};

// The last 4 bytes, as a little-endian number, that give `head` and them the CRC-32 `crc`.
export function lastWordFor(RL, head, crc) {
  let state = ~crc >>> 0;
  for (let i = 0; i < 32; i++) state = (state >>> 31 ? ((state ^ 0xEDB88320) << 1 | 1) : state << 1) >>> 0;
  return (state ^ ~RL.crc32(head)) >>> 0;
}
const ORIGINAL_IMAGE = {bytes: 742437, crc: 0x62732C27};             // rl_report.js FPGA_IMAGE_BYTES; ORIGINAL_IMAGES of rl_session.js, `hds307s`
// Changes the FPGA flash `fpga` so that an original image at its start has the CRC-32 `crc`.
export const setOriginalImage = (RL, fpga, crc) => {
  fpga.writeUInt32LE(lastWordFor(RL, fpga.subarray(0, ORIGINAL_IMAGE.bytes - 4), crc), ORIGINAL_IMAGE.bytes - 4);
};

/* OWON's file is not in the repository: `good` is an update file in the same layout with the made-up `app` and the tag of an HDS307S, `other` differs in one byte of
   the app, `foreign` in the tag alone. */
export function owonFiles(app) {
  const KEY = [0x94, 0x94, 0x90, 0xA1, 0x91, 0x89, 0x91, 0x92], plain = new Uint8Array(0xC8 + 40 + app.length), fields = new DataView(plain.buffer);
  [[0x20, 0, 0xC8, 40], [0x60, 1, 0xC8 + 40, app.length]].forEach(([at, ...row]) => row.forEach((value, i) => fields.setUint32(at + 4 * i, value, true)));
  plain.set(app, 0xC8 + 40);
  const fileFor = (tag) => { plain.set(new TextEncoder().encode(`${tag}\0`), 0xA0); return plain.map((byte, i) => byte + KEY[i % 8]); };
  const foreign = fileFor("HDS242_1"), good = fileFor("HDS272SE_1"), other = good.slice();
  other[other.length - 1] ^= 1;
  return {good, other, foreign};
}

// An app with the length and the CRC-32 of the original one, its bytes made up.
export function madeUpOriginalApp(RL) {
  const {length, crc32} = RLRescue.ORIGINAL_APP, app = blob(length, 7), words = new DataView(app.buffer, app.byteOffset);
  words.setUint32(0, 0x20008000, true); words.setUint32(4, 0x0800C901, true);              // vectors that start an app at its place
  words.setUint32(length - 4, lastWordFor(RL, app.subarray(0, -4), crc32), true);
  return app;
}
// For originalUnit, with UNKNOWN_BOOTLOADER: what OWON's updater leaves of our update file behind an unknown bootloader, the loader of `program` for an app.
export const loaderForAnApp = (program) => (internal) => {
  const {appAt, recordAt} = RLRestore.ORIGINAL, image = Buffer.from(JSON.parse(spawnSync(program, ["--info"], {encoding: "utf8"}).stdout).image, "hex");
  internal.fill(0xFF, appAt, recordAt);
  internal.writeUInt32LE(0x20002000, appAt); internal.writeUInt32LE(0x0800C809, appAt + 4);
  image.copy(internal, appAt + 0x80);                              // loader_start.py START_CODE_BYTES
};
export const UNKNOWN_BOOTLOADER = 0x12345678;                         // a CRC-32 that is not in RLRestore.ORIGINAL.codeCrcs
// The last step of the rescue writes the first 12 pages of the app (ramloader/README.md); a fault in this one stops it there.
export const LAST_STEP_PAGE = 0x08000000 + RLRestore.ORIGINAL.appAt + 2 * 2048;

export function makeHarness({RL, ORACLE, program, dir}) {
  const unit = new EngineUnit({program, dir, kinds: RL.KINDS, areas: RL.AREAS, bootWriteS: ORACLE.boot_write_s});
  unit.chips["internal.bin"][RL.DISPLAY_AT.type1] = 1;             // a display of type 1
  unit.chips["internal.bin"].set(tagField("HDS272SE_1"), RLSession.TAG_AT);                     // an HDS307S: a scope of the board `hds307s`
  unit.chips["internal.bin"].set(tagField("V8.8.2"), RLSession.VERSION_AT);
  unit.chips["option.bin"].set([0x00, 0x02]);                      // a processor with 512 KB of flash
  const originalFpga = Buffer.from(unit.chips["fpga.bin"]);
  setOriginalImage(RL, originalFpga, ORIGINAL_IMAGE.crc);
  withFpgaHeader(unit.chips["fpga.bin"]);            // a unit with our bootloader and app has our image in FPGA slot A, too: our whole firmware

  // ---------------------------------------------------------------- a Session straight on the unit (no streams, no timers)
  // `transport` is the plain {send, receive(ms)} of the tools; the port is the host of the page (clock, pin, reopen) over the same unit.
  class DirectPort {
    constructor() {
      this.t = 0; this.pinText = ORACLE.image.pin;
      this.transport = {send: (bytes) => this.send(bytes), receive: (ms) => this.receive(ms / 1000)};
    }
    now() { return this.t; }
    loaderPin() { return RL.parsePin(this.pinText); }
    async send(bytes) { await unit.call({op: "send", data: bytes}); }
    async receive(waitS) { const r = await unit.call({op: "advance", s: waitS}); this.t = r.t; return r.data ?? new Uint8Array(0); }
    async sleep(seconds) { await this.receive(seconds); }
    // the contract of a port: a reopen that fails is a lost link (WebSerialPort.reopen does the same)
    async reopen() { try { await unit.call({op: "reopen"}); } catch (err) { throw new RL.LinkLost(`The serial port cannot be opened (${err.message}).`); } }
  }

  // ---------------------------------------------------------------- virtual clock, fake navigator.serial, fake folder
  const settle = async (unit) => {
    for (;;) {
      await new Promise((resolve) => setImmediate(resolve));
      if (unit.inflight === 0) { await new Promise((resolve) => setImmediate(resolve)); if (unit.inflight === 0) return; }
    }
  };

  class VirtualClock {
    constructor() { this.t = 0; this.timers = new Set(); }
    now() { return this.t; }
    timer(seconds) {
      let entry;
      const promise = new Promise((resolve) => { entry = {at: this.t + seconds, resolve}; });
      this.timers.add(entry);
      return {promise, cancel: () => this.timers.delete(entry)};
    }
  }

  class FakePort {
    constructor(rig) { this.rig = rig; this.isOpen = false; this.readable = this.writable = null; this.lost = false; }
    getInfo() { return {usbVendorId: this.rig.vendor, usbProductId: this.rig.product}; }

    async open(options) {
      assert.equal(options.baudRate, RL.TOOL.BAUD, "baud rate");
      if (this.isOpen) throw new DOMException("The port is already open.", "InvalidStateError");
      const rig = this.rig;
      if (rig.opens > 0) {
        try { await rig.unit.call({op: "reopen"}); } catch (err) { throw new DOMException("Failed to open serial port.", "NetworkError"); }
      }
      rig.opens++; rig.openPort = this; this.isOpen = true; this.lost = false;
      this.readable = new ReadableStream({start: (controller) => { this.controller = controller; }});
      this.writable = new WritableStream({write: async (chunk) => {
        if (this.lost) throw new DOMException("The device has been lost.", "NetworkError");
        rig.written.push(chunk);
        await rig.unit.call({op: "send", data: chunk});
      }});
    }

    async close() {
      if (this.readable.locked || this.writable.locked) throw new TypeError("close() with a locked stream (the page must release its locks)");
      this.isOpen = false; this.readable = this.writable = null;
    }

    deliver(bytes) { if (this.isOpen && !this.lost) this.controller.enqueue(bytes); }
    unplug() { this.lost = true; this.controller.error(new DOMException("The device has been lost.", "NetworkError")); }
  }

  // The port of our app or of the rescue: the console `fake` behind the streams. The port is lost when the starter leaves the USB.
  class ConsolePort extends FakePort {
    constructor(rig, starter, faults) { super(rig); this.lostAt = null; this.usb = starter.usb; this.fake = new FakeConsole(starter, rig.clock, faults); }
    getInfo() { return {usbVendorId: this.usb.vendor, usbProductId: this.usb.product}; }

    async open(options) {
      assert.equal(options.baudRate, RL.TOOL.BAUD, "baud rate");
      this.isOpen = true;
      this.readable = new ReadableStream({start: (controller) => { this.controller = controller; }});
      this.writable = new WritableStream({write: async (chunk) => {
        try { await this.fake.send(chunk); this.deliver(await this.fake.receive(0)); } catch (err) {
          if (!(err instanceof RL.LinkLost)) throw err;
          this.unplug(); this.lostAt = this.rig.clock.now();
        }
      }});
    }
  }

  /* A scope on the original firmware V8.8.2 (USB id *:0x1234). It models the firmware's one-transfer-per-command rule: port.readable and
     port.writable are a fresh stream each time (as a real Web Serial port is after close), and a writer's bytes become one transfer only when
     that writer is closed. *IDN? (one transfer) is answered with `idn` (null: no answer), :MODel? with the model tag `tag`
     (docs/reverse-engineering/devices/firmware.md); a transfer of more than one packet (over 64 B, i.e.
     two packets coalesced) loses the link, so a held writer that never closes answers nothing and a doubled send fails. After the second start
     packet of the stream the scope jumps to the loader and leaves the USB (unplug), so the loader's port (`rig.port`) then appears. `failAfter`:
     the stream is cut after that many packets (the scope leaves mid-stream). */
  class StockPort extends FakePort {
    constructor(rig, {idn = STOCK_IDN_REPLY, tag = "", failAfter = null} = {}) {
      super(rig);
      this.lostAt = null; this.usb = {vendor: rig.vendor, product: RLStock.STOCK_PRODUCT};
      this.idn = idn; this.tag = tag; this.failAfter = failAfter; this.received = []; this.sent = []; this.packets = 0; this.starts = 0;
    }
    getInfo() { return {usbVendorId: this.usb.vendor, usbProductId: this.usb.product}; }

    async open(options) {
      assert.equal(options.baudRate, RL.TOOL.BAUD, "baud rate");
      if (this.isOpen) throw new DOMException("The port is already open.", "InvalidStateError");
      this.isOpen = true;
      Object.defineProperty(this, "writable", {configurable: true, get: () => this.makeWritable()});
      Object.defineProperty(this, "readable", {configurable: true, get: () => this.makeReadable()});
    }

    async close() { this.isOpen = false; }

    unplug() { this.lost = true; this.lostAt = this.rig.clock.now(); }

    makeWritable() {
      const chunks = [];
      return new WritableStream({
        write: async (chunk) => { if (this.lost) throw new DOMException("The device has been lost.", "NetworkError"); chunks.push(Uint8Array.from(chunk)); },
        close: async () => this.commit(concatBytes(chunks)),
      });
    }

    makeReadable() {
      return new ReadableStream({start: (controller) => {
        if (this.lost) { controller.error(new DOMException("The device has been lost.", "NetworkError")); return; }
        for (const bytes of this.received) controller.enqueue(bytes);
        this.received = [];
      }});
    }

    // One USB transfer (a writer closed): the stock firmware reads it as one command.
    commit(bytes) {
      this.sent.push(bytes);
      if (bytes.length > 64) { this.unplug(); return; }          // two packets in one transfer: the firmware loses the link
      if (sameBytes(bytes, new TextEncoder().encode("*IDN?"))) { if (this.idn) this.received.push(this.idn); return; }
      if (sameBytes(bytes, new TextEncoder().encode(":MODel?"))) { this.received.push(new TextEncoder().encode(this.tag)); return; }
      this.packets++;
      if (this.failAfter !== null && this.packets >= this.failAfter) { this.unplug(); return; }   // the scope leaves mid-stream
      if (sameBytes(bytes, ReowonStockStream.START) && ++this.starts === 2) this.unplug();         // the jump: it now runs the loader
    }
  }

  /* The scope has one port at a time: the one of the starter (`console`, null: none) until that is lost, then the loader's, which getPorts
     lists `listedAfterS` later when the user has allowed it (`known`). */
  class FakeSerial {
    constructor(rig) { this.rig = rig; this.port = new FakePort(rig); this.console = null; this.offered = true; this.known = false; this.listedAfterS = 0; this.requests = []; }
    async requestPort(options) {
      this.requests.push(options);
      if (!this.offered) throw new DOMException("No port selected by the user.", "NotFoundError");
      if (this.starting()) return this.console;
      this.known = true;
      return this.port;
    }
    async getPorts() { return this.known && !this.starting() && this.appeared() ? [this.port] : []; }
    appeared() { return this.console === null || this.rig.clock.now() >= this.console.lostAt + this.listedAfterS; }
    starting() { return this.console !== null && !this.console.lost; }
    // the unit was plugged in again: the browser hands out a new object for the same device
    replug() { this.port = new FakePort(this.rig); }
  }

  class MemDir {
    constructor() { this.files = new Map(); this.log = []; this.corrupt = null; }
    async getFileHandle(name, options = {}) {
      if (!this.files.has(name)) {
        if (!options.create) throw new DOMException(`${name} was not found.`, "NotFoundError");
        this.files.set(name, new Uint8Array(0));
      }
      return {
        createWritable: async () => ({
          write: async (data) => { this.pending = data; },
          close: async () => {
            const stored = Uint8Array.from(this.pending);
            if (this.corrupt && this.corrupt.name === name) stored[this.corrupt.at] ^= 1;      // the disk keeps a wrong byte
            this.files.set(name, stored); this.log.push(name);
          },
        }),
        getFile: async () => ({arrayBuffer: async () => this.files.get(name).slice().buffer}),
      };
    }
  }

  // One unit with a clock and a fake serial; `run(promise)` lets the clock go until the promise is settled. `on`: a unit in place of the engine's.
  class Rig {
    constructor(on = unit) {
      this.unit = on;
      this.clock = new VirtualClock(); this.vendor = RL.USB.vendor; this.product = RL.USB.product;
      this.opens = 0; this.openPort = null; this.written = []; this.serial = new FakeSerial(this);
    }

    // The scope runs `starter` (a row of STARTERS) instead of the loader; `faults` as in FakeConsole.
    startsFrom(starter, faults) { return (this.serial.console = new ConsolePort(this, starter, faults)); }

    // The scope runs the original firmware instead of the loader; `opts` as StockPort (idn, tag, failAfter).
    startsFromStock(opts) { return (this.serial.console = new StockPort(this, opts)); }

    async step() {
      const timers = [...this.clock.timers];
      if (!timers.length) return false;
      const at = Math.min(...timers.map((e) => e.at));
      const r = await this.unit.call({op: "advance", s: Math.max(0, at - this.clock.t)});
      this.clock.t = r.t;
      if (r.data) { this.openPort.deliver(r.data); await settle(this.unit); }       // the page sees the bytes before a timer of the same instant
      for (const e of timers) if (this.clock.timers.has(e) && e.at <= this.clock.t + 1e-9) { this.clock.timers.delete(e); e.resolve(); }
      return true;
    }

    async run(promise) {
      let finished = false, failed = false, value;
      promise.then((v) => { finished = true; value = v; }, (e) => { finished = failed = true; value = e; });
      for (let idle = 0; ;) {
        await settle(this.unit);
        if (finished) break;
        if (await this.step()) { idle = 0; continue; }
        if (++idle > 400) throw new Error("the page waits for something and no timer is set: it would wait for ever");
        await new Promise((resolve) => setTimeout(resolve, 5));          // real work of the page that is no timer: a digest
      }
      if (failed) throw value;
      return value;
    }
  }

  async function newUnit() {
    await unit.call({op: "new"});
    return new Rig();
  }

  /* A unit with the original firmware: a code of ORIGINAL.bytes with the CRC-32 the loader knows (the last word is solved for it, as in
     ramloader/src/tests_layout.rs with_original_crc), the vectors of its app, a blank page 0x0800C000, no marker and no record,
     and in FPGA slot A bytes with the CRC-32 of the original image.
     `change(internal, fpga)` alters the flash before the loader starts; `crc`: which bootloader it is, one that is not in RLRestore.ORIGINAL.codeCrcs
     is a bootloader that the loader does not know. */
  async function originalUnit(change = () => {}, crc = ORIGINAL.crc) {
    const ours = {...unit.chips}, internal = Buffer.from(ours["internal.bin"]), code = blob(ORIGINAL.bytes - 4, 71);
    withBytes(code, 0, [0, 0, 1, 0x20, 1, 1, 0, 8]);
    internal.fill(0xFF, 0, ORIGINAL.erasedTo);
    internal.set(code, 0);
    internal.writeUInt32LE(lastWordFor(RL, code, crc), code.length);
    internal.set([0, 0, 1, 0x20, 1, 0xC9, 0, 8], ORACLE.original_app_at);
    const fpga = Buffer.from(originalFpga);
    change(internal, fpga);
    Object.assign(unit.chips, {"internal.bin": internal, "fpga.bin": fpga});
    try { return await newUnit(); } finally { Object.assign(unit.chips, ours); }
  }

  // A release file: the header of toolchain/package/update_file.py over five parts.
  function releaseBytes({loader = LOADER, boot = bootBlob(9000, 92), app = appBlob(3000, 93), fpga_a = fpgaBlob(20000, 94), restore = fpgaBlob(15000, 95), board = "hds307s"} = {}, loadAddress = 0x08006000) {
    const parts = [loader, boot, app, fpga_a, restore], head = new Uint8Array(RL.UPP.HEADER), v = new DataView(head.buffer);
    head.set(new TextEncoder().encode(ORACLE.upp.magic)); v.setUint32(8, RL.UPP.VERSION, true); v.setUint32(RL.UPP.LOAD_ADDRESS, loadAddress, true);
    head.set(new TextEncoder().encode(board), RL.UPP.BOARD);
    parts.forEach((part, k) => { v.setUint32(RL.UPP.PARTS + 8 * k, part.length, true); v.setUint32(RL.UPP.PARTS + 8 * k + 4, RL.crc32(part), true); });
    v.setUint32(RL.UPP.FIELDS, RL.crc32(head.subarray(0, RL.UPP.FIELDS)), true);
    return Uint8Array.from(Buffer.concat([head, ...parts]));
  }
  const releaseFile = (parts) => fileOf(RELEASE, releaseBytes(parts));

  // The server of the page with a release, `upps` = {board: the bytes of its file}, `updates` = {model: [board, the bytes of its starter]} or null, `names`: NAMES or NAMES_0_1_2: `get` answers like fetch, `files` may be changed (null: error 404), `asked` = the addresses.
  function releaseServer(upps, updates = null, names = NAMES) {
    const rows = Object.entries(upps).map(([board, upp]) => ({name: names.update(board), board, length: upp.length, sha256: sha256(upp)}));
    const manifest = {version: "1.2.3", app_build: "1.2.3+0123456789", files: rows}, named = rows.map(({name, board}) => [name, upps[board]]);
    if (updates) {
      manifest.loader_packages = Object.entries(updates).map(([model, [board, upp]]) => ({name: names.starter(board, model), model, board, length: upp.length, sha256: sha256(upp)}));
      named.push(...Object.entries(updates).map(([model, [board, upp]]) => [names.starter(board, model), upp]));
    }
    const server = {asked: [], files: {...Object.fromEntries(named), "manifest.json": new TextEncoder().encode(JSON.stringify(manifest))}};
    server.get = async (url, {cache}) => {
      assert.equal(cache, "no-store", "no old copy out of the cache of the browser");
      server.asked.push(url);
      const file = server.files[url.replace("/firmware/", "")];
      return new Response(file, {status: file ? 200 : 404});
    };
    return server;
  }

  return {releaseBytes, releaseFile, releaseServer, originalUnit, unit, DirectPort, VirtualClock, FakePort, StockPort, FakeSerial, MemDir, Rig, settle, newUnit};
}
