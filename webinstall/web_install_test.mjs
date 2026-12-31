// The cases of web_install_test.py, which gives the arguments: SITE RELEASE PROGRAM DIR [CASE...]. The --live way of web_install.mjs in the real Chrome; navigator.serial
// of the page leads over a DevTools binding to the scope of this process: the console of our app (common/rl_start_fake.mjs), then the engine of the loader
// (ramloader/host/engine_unit.mjs) on chip files in DIR. Opens no serial port.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import RL from "./rl_page_state.js";
import RLStart from "../common/rl_start.js";
import {FakeConsole} from "../common/rl_start_fake.mjs";
import {makeHarness, sha256, unhex} from "./ramloader_page_rig.mjs";
import {webInstall} from "./web_install.mjs";

const [site, release, program, dir, ...chosen] = process.argv.slice(2);
// The parts of the update file for the board of the unit, {length, sha256}, by the packer that made it.
const {parts: PARTS} = JSON.parse(readFileSync(join(release, "manifest.json"), "utf8")).files.find(({board}) => RL.boardNamed(board) === "hds307s");
const BOOT_WRITE_S = 4;                      // as in ramloader_page_test.py: a stand-in, not measured
const PUMP_MS = 10, STILL_MS = 1500;
const SMALL_DRIVE = {drive: 0x20000};        // the backup of the whole drive chip is in the first case alone
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });

// Runs in the page before its scripts: Web Serial with the one port that the scope of the test has now. The scope answers through scopeSays.
function fakeSerial(vendor, products) {
  const asked = new Map(), ports = {};
  const ask = (op, port = null, data = "") => new Promise((done, failed) => {
    asked.set(asked.size + 1, {done, failed});
    window.askScope(JSON.stringify({id: asked.size, op, port, data}));
  });
  class Port {
    constructor(name) { this.name = name; this.readable = this.writable = null; }
    getInfo() { return {usbVendorId: vendor, usbProductId: products[this.name]}; }
    async open() {
      if (this.readable) throw new DOMException("The port is already open.", "InvalidStateError");
      await ask("open", this.name);
      this.readable = new ReadableStream({start: (controller) => { this.controller = controller; }});
      this.writable = new WritableStream({write: (chunk) => ask("write", this.name, chunk.toBase64())});
    }
    async close() {
      if (this.readable.locked || this.writable.locked) throw new TypeError("close() with a locked stream");
      this.readable = this.writable = null;
      await ask("close", this.name);
    }
  }
  for (const name of Object.keys(products)) ports[name] = new Port(name);
  window.scopeSays = ({id, port, data, lost, value}) => {
    const gone = new DOMException("The device has been lost.", "NetworkError");
    if (data) ports[port].controller.enqueue(Uint8Array.fromBase64(data));
    if (lost) ports[port].controller.error(gone);
    if (id && lost) asked.get(id).failed(gone); else if (id) asked.get(id).done(value);
  };
  Object.defineProperty(navigator, "serial", {value: {getPorts: async () => [ports[await ask("plugged")]]}});
}

/** The scope behind the page: our app until its starter leaves the USB, then the loader. `onWrite(count)`: behind each WRITE of the loader. */
class Scope {
  constructor(unit, onWrite) {
    this.unit = unit; this.onWrite = onWrite; this.program = "app"; this.t = 0; this.began = Date.now(); this.work = Promise.resolve(); this.fault = null; this.opens = 0;
    const seconds = () => (Date.now() - this.began) / 1000;
    this.seconds = seconds;
    this.console = new FakeConsole(RLStart.STARTERS.app, {get t() { return seconds(); }, set t(_) { /* the time goes by itself */ }});
  }

  async plugInto(browser) {
    this.browser = browser;
    browser.on("Runtime.bindingCalled", ({payload}) => this.next(() => this.answer(JSON.parse(payload))));
    await browser.call("Runtime.enable");
    await browser.call("Runtime.addBinding", {name: "askScope"});
    await browser.runBeforePage(`(${fakeSerial})(${RL.USB.vendor}, ${JSON.stringify({app: RLStart.STARTERS.app.usb.product, loader: RL.USB.product})})`);
    this.timer = setInterval(() => this.next(() => this.late()), PUMP_MS);
  }

  unplug() { clearInterval(this.timer); return this.work; }
  // One thing after the other, as on the cable. A fault of the test itself ends the run of the case.
  next(step) { this.work = this.work.then(step).catch((err) => { this.fault ??= err; }); }
  say(words) { return this.browser.call("Runtime.evaluate", {expression: `scopeSays(${JSON.stringify(words)})`}); }

  async answer({id, op, port, data}) {
    if (op === "plugged") return this.say({id, value: this.program});
    if (op === "open") { assert.equal(port, this.program); if (port === "loader" && this.opens++) await this.unit.call({op: "reopen"}); }
    if (op !== "write") return this.say({id});
    const bytes = new Uint8Array(Buffer.from(data, "base64"));
    return this.say({id, port, ...await (port === "app" ? this.toConsole(bytes) : this.toLoader(bytes))});
  }

  async toConsole(bytes) {
    try { await this.console.send(bytes); return {data: Buffer.from(await this.console.receive(0)).toString("base64")}; } catch (err) {
      if (!(err instanceof RL.LinkLost)) throw err;
      this.program = "loader";
      return {lost: true};
    }
  }

  async toLoader(bytes) {
    const before = this.unit.executed.WRITE;
    await this.unit.call({op: "send", data: bytes});
    if (this.unit.executed.WRITE !== before) this.onWrite(this.unit.executed.WRITE);
    return {data: await this.replies()};
  }

  // The replies that are ready by now.
  async replies() {
    const got = [];
    for (;;) {
      const {data, t} = await this.unit.call({op: "advance", s: Math.max(0, this.seconds() - this.t)});
      this.t = t;
      if (data === null) return Buffer.concat(got).toString("base64");
      got.push(data);
    }
  }

  async late() {
    if (!this.opens) return;
    const data = await this.replies();
    if (data) await this.say({port: "loader", data});
  }
}

/** One run of web_install.mjs. `prepare(unit)`: the fault. What it printed, how it ended and what the scope and the page were doing when the script closed Chrome. */
async function run(name, {prepare = () => {}, onWrite = () => {}} = {}) {
  const {unit, newUnit} = makeHarness({RL, ORACLE: {boot_write_s: BOOT_WRITE_S}, program, dir: join(dir, name, "chips")});
  await newUnit();
  await prepare(unit);
  const scope = new Scope(unit, onWrite), lines = [], atClose = {}, began = Date.now();
  const beforePage = async (browser) => {
    const close = browser.close.bind(browser);
    browser.close = async () => {
      atClose.error = await browser.run(() => document.querySelector('[data-id="errorText"]')?.textContent.trim() ?? "");
      const {length} = unit.changes;
      await sleep(STILL_MS);
      atClose.writes = unit.changes.length - length;
      await scope.unplug();
      await close();
    };
    await scope.plugInto(browser);
  };
  const passed = await webInstall({site, release, live: true, out: join(dir, name, "out"), ports: [], beforePage, print: (line) => { lines.push(line); console.log(`  ${line}`); }});
  if (scope.fault) throw scope.fault;
  assert.equal(atClose.writes, 0, "the scope is still being written when the script closes the page");
  console.log(`  ${name}: ${((Date.now() - began) / 1000).toFixed(1)} s`);
  return {unit, passed, lines, atClose};
}

async function holdsTheRelease(unit) {
  for (const [area, part] of Object.entries({boot: "bootloader", app: "app", fpga_a: "fpga", fpga_b: "restore"})) {
    const {length, sha256: expected} = PARTS[part];
    assert.equal(sha256(unhex(await unit.query("bytes", {area, offset: 0, length}))), expected, `${area} of the scope is not the ${part} of the file`);
    console.log(`  ${area}: ${length} B as in the file`);
  }
}

const CASES = {
  async install() {
    const {unit, passed, lines} = await run("install");
    assert.ok(passed);
    assert.equal(lines.at(-1), "VERDICT web_install PASS");
    await holdsTheRelease(unit);
    await unit.close();
  },

  // The loader reads the battery where a WRITE opens: the drop in the first area stops the second.
  async battery() {
    const prepare = async (unit) => { await unit.call({op: "model", set: {area_lengths: SMALL_DRIVE}}); await unit.fault("battery_drop_in_write", {offset: 0x10000, mv: 3000}); };
    const {unit, passed, lines, atClose} = await run("battery", {prepare});
    assert.ok(!passed);
    assert.equal(lines.at(-1), "VERDICT web_install FAIL");
    assert.match(atClose.error, /battery/i);
    assert.ok(lines.some((line) => line.includes(atClose.error)), "the sentence of the page is not in the output");
    assert.ok(unit.changes.length > 0, "the drop came before the first write");
    await unit.close();
  },

  async sigterm() {
    const prepare = (unit) => unit.call({op: "model", set: {area_lengths: SMALL_DRIVE}});
    const {unit, passed, lines} = await run("sigterm", {prepare, onWrite: (count) => { if (count === 100) process.kill(process.pid, "SIGTERM"); }});
    assert.ok(passed);
    assert.ok(lines.some((line) => line.includes("SIGTERM")), "the signal did not reach the script");
    await holdsTheRelease(unit);
    await unit.close();
  },
};

const names = chosen.length ? chosen : Object.keys(CASES);
for (const name of names) {
  console.log(name);
  await CASES[name]();
}
console.log(`PASS: ${names.length} cases`);
process.exit(0);                             // the engine of a case may still wait for input
