// What the RAM loader's core (rl_wire.js, rl_session.js) needs from Node.js: a serial port as transport and host of a Session, and a backup
// folder on the disk. Used by reowon.mjs. Reads and writes: the serial port it is given and the backup folder.
// The serial package comes from installer/cli/package.json (`npm ci` in installer/cli/).
import {access, mkdir, open, readFile, rename} from "node:fs/promises";
import {join} from "node:path";
import {createInterface} from "node:readline";
import {setTimeout as delay} from "node:timers/promises";
import {fileURLToPath} from "node:url";
import RLWire from "../common/rl_wire.js";
import RLSession from "../common/rl_session.js";

const {EMPTY, Failure, LinkLost, TOOL, USB, concat, parsePin, reasonOf, sha256Hex} = RLWire;

export async function fileBytes(path) {
  try { return new Uint8Array(await readFile(path)); } catch (err) { throw new Failure(`The file ${path} cannot be read (${err.code}).`); }
}

/** The text of common/ramloader.pin: the one loader the tool starts and writes through. A Failure when it is missing or damaged. */
export async function readPin() {
  const path = fileURLToPath(new URL("../common/ramloader.pin", import.meta.url));
  const there = await access(path).then(() => true, (err) => err.code !== "ENOENT");
  const text = there ? new TextDecoder().decode(await fileBytes(path)) : null;
  parsePin(text);
  return text;
}

/** The release file at `path`: {blob, parts, pin}; `parts` as RLSession.parseUpdateFile gives them. A Failure when it is no
 *  whole release file or its loader is not the one of the pin. */
export async function readRelease(path) {
  const pin = await readPin(), blob = await fileBytes(path), parts = RLSession.releaseParts(path, blob);
  if (await sha256Hex(parts.loader) !== JSON.parse(pin).sha256) {
    throw new Failure(`The loader in ${path} is not the pinned one of this program, so nothing is sent: take the program and the file of the same release.`);
  }
  return {blob, parts, pin};
}
const READ_BYTES = 4096;
// The longest a request waits to be taken by the port. A busy loader takes no USB data, so a repeated request can wait longer in the PC;
// that is no lost link: the deadline of the reply decides.
const SEND_LIMIT_S = 2.0;

/** Aborted by the first Ctrl-C or SIGTERM, for the port and the caller to stop at a whole request; the second one ends the process at once. */
export function stopSignal() {
  const stop = new AbortController();
  const stopped = () => { if (stop.signal.aborted) process.exit(1); else stop.abort(); };
  for (const name of ["SIGINT", "SIGTERM"]) process.on(name, stopped);
  return stop.signal;
}

/** The serial package. Loaded at the first use, so that a wrong command line is told without it. */
export async function serialBinding() {
  let serial;
  try { serial = await import("@serialport/bindings-cpp"); } catch (err) {
    if (err.code !== "ERR_MODULE_NOT_FOUND") throw err;
    throw new Failure("The serial package is not installed: run `npm ci` in the directory of reowon.mjs.");
  }
  return serial.autoDetect();
}

/** The path of the one loader among the listed ports (`vendorId`, `productId`: hex text); a Failure for none or several. */
export function loaderPath(ports) {
  const has = (text, id) => parseInt(text, 16) === id;
  const found = ports.filter((p) => has(p.vendorId, USB.vendor) && has(p.productId, USB.product));
  if (found.length === 1) return found[0].path;
  const id = `${USB.vendor.toString(16)}:${USB.product.toString(16)}`;
  throw new Failure(`${found.length ? "More than one" : "No"} serial port with USB id ${id}: connect the scope with the loader running, or name the port with --port.`);
}

const timer = (seconds) => {
  let handle;
  const promise = new Promise((resolve) => { handle = setTimeout(resolve, seconds * 1000, null); });
  return {promise, cancel: () => clearTimeout(handle)};
};

/** The {send, receive} transport and the host of a Session on one serial port. `path` null: the loader is found by its USB id, also after
 *  it was plugged in again. `pin`: the text of a pin line; null: no writing request leaves the port (Link.requirePinnedImage).
 *  `signal`: once it is aborted no request begins and every call throws its reason, which is no Failure: no step is tried again. */
export class NodeSerialPort {
  constructor(binding, path = null, pin = null, signal = new AbortController().signal) {
    this.signal = signal; this.binding = binding; this.path = path; this.pin = pin; this.port = null; this.reading = null; this.writing = Promise.resolve();
  }

  async reopen() {
    this.signal.throwIfAborted();
    await this.close();
    try {
      this.port = await this.binding.open({path: this.path ?? loaderPath(await this.binding.list()), baudRate: TOOL.BAUD});
    } catch (err) {
      if (err instanceof Failure) throw err;
      throw new LinkLost(`The serial port cannot be opened (${reasonOf(err)}).`);
    }
  }

  // After a stop, a request the port is still taking goes out whole first. A lost link has no such wait: its request is given up.
  async close() {
    const port = this.port;
    if (this.signal.aborted) await this.writing;
    this.port = this.reading = null; this.writing = Promise.resolve();
    if (port) try { await port.close(); } catch (err) { /* the port is gone already */ }
  }

  // Done when the port took the bytes, or after SEND_LIMIT_S; later requests wait behind bytes that are not taken yet.
  async send(bytes) {
    this.signal.throwIfAborted();
    const port = this.opened(), limit = timer(SEND_LIMIT_S);
    const write = this.writing.then(() => { this.signal.throwIfAborted(); return port.write(Buffer.from(bytes)); });
    this.writing = write.catch(() => {});
    try { await Promise.race([write, limit.promise]); } catch (err) {
      this.signal.throwIfAborted();
      throw new LinkLost(`The serial port refused the data (${reasonOf(err)})`, "check the cable.");
    } finally { limit.cancel(); }
  }

  // The first bytes that arrive within `ms`, else none. A read that is pending at the end is kept for the next call. The link asks for a
  // few ms at a time (RECEIVE_SLICE_S), so a stop is seen soon.
  async receive(ms) {
    this.signal.throwIfAborted();
    const limit = timer(ms / 1000);
    this.reading ??= this.readOnce(this.opened());
    const got = await Promise.race([this.reading, limit.promise]);
    limit.cancel();
    if (got === null) return EMPTY;
    this.reading = null;
    if (got.err) throw new LinkLost(`The serial port was closed by the scope (${reasonOf(got.err)})`, "check the cable.");
    return got.data;
  }

  async readOnce(port) {
    const buffer = Buffer.alloc(READ_BYTES);
    try { return {data: concat(buffer.subarray(0, (await port.read(buffer, 0, buffer.length)).bytesRead))}; } catch (err) { return {err}; }
  }

  opened() {
    if (this.port === null) throw new LinkLost("The serial port is not open", "check the cable.");
    return this.port;
  }

  now() { return performance.now() / 1000; }
  async sleep(seconds) {
    await delay(seconds * 1000, undefined, {signal: this.signal}).catch(() => {});      // it rejects for the stop only
    this.signal.throwIfAborted();
  }
  loaderPin() { return parsePin(this.pin); }
}

/** The lines that the owner types. `signal`: once it is aborted `line` throws its reason. */
export class Keyboard {
  constructor(signal) {
    this.input = createInterface({input: process.stdin, terminal: false});           // no terminal of its own: Ctrl-C stays a signal of the process
    this.lines = this.input[Symbol.asyncIterator]();
    this.stopped = new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), {once: true}));
    this.stopped.catch(() => {});
  }

  /** The next line behind `question`, or null when nobody can type (the input has ended). */
  async line(question) {
    console.log(question);
    const {value, done} = await Promise.race([this.lines.next(), this.stopped]);
    return done ? null : value.trim();
  }

  close() { this.input.close(); }
}

/** A backup folder on the disk (the store of Session.backup): a file has its name only when it is complete, and is read back. */
export class DiskFolder {
  constructor(dir) { this.dir = dir; }

  async manifest() { return this.readOne("manifest.json"); }

  /** The bytes of a file of the folder, or null when it is not there. */
  async readOne(name) {
    try { return new Uint8Array(await readFile(join(this.dir, name))); } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  /** The files of a backup, name -> bytes or null, for `verifyBackup`. */
  async readAll() {
    const files = {};
    for (const name of RLSession.BACKUP_NAMES) files[name] = await this.readOne(name);
    return files;
  }

  async put(name, data) {
    const path = join(this.dir, name);
    await mkdir(this.dir, {recursive: true});
    const file = await open(`${path}.tmp`, "w");
    try { await file.writeFile(data); await file.sync(); } finally { await file.close(); }
    await rename(`${path}.tmp`, path);
    return new Uint8Array(await readFile(path));
  }
}
