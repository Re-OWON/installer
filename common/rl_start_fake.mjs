// The fakes of a program that starts the loader: images that the starters take, and the console of our app or of the bootloader's rescue.
// Shared by rl_start_test.mjs and ramloader_page_rig.mjs. Opens no port.
import assert from "node:assert/strict";
import RLWire from "./rl_wire.js";

const {EMPTY, LinkLost, concat, crc32, pack} = RLWire;
export const TAKE_TIMEOUT_S = 5.0;                 // TIMEOUT_MS of mcu/app/src/ram_loader.rs

// A loader image that both starters take; `link` is its link address.
export function makeImage(length = 300, link = 0x20002000) {
  const head = concat(pack("IHHIIIHH", 0xD2444C52, 1, 32, link, 0x21, length, 1, 0), new Uint8Array(8));
  const image = concat(head, Uint8Array.from({length: length - 32}, (_, i) => ((i + 32) * 7) & 0xFF));
  image.set(pack("I", crc32(image)), 28);
  return image;
}
export const uncheckedImage = () => { const image = makeImage(); image.fill(0, 28, 32); return image; };

// The answers to ACQ (`acq` of mcu/console/src/reply/keys.rs) and to NOTE? (mcu/fw/src/console_cmd/adc_link_tests.rs) in the states of the scope part.
const PARTS = {
  up: {ACQ: "ACQ started tb 9", "NOTE?": "NOTE - -"},
  starting: {ACQ: "ACQ ERR adc sends no samples", "NOTE?": "NOTE - -"},
  off: {ACQ: "ACQ ERR adc sends no samples", "NOTE?": "NOTE - ADC data out of step"},
};
// The answer to `:DATa:WAVe:SCReen:CH<n>?` (`screen_query` of mcu/app/src/scpi_tree/screen.rs): the length, then the points; no line end.
export const screenPoints = (ch) => Uint8Array.from({length: 600}, (_, i) => (i * ch) & 0xFF);
const SCREEN_QUERY = /^:DATa:WAVe:SCReen:CH([12])\?$/;

// The answers to the other lines of askLink: `fpga` of mcu/console/src/reply/screen.rs (the line of its test), `note` of keys.rs, `reg` of bus.rs.
const LINK_ROWS = {
  "FPGA?": () => "%FPGA 49 1 30e1 4 1 beef 30e1 4 match 1111 2222 1 fff",
  "REG?": (regs, n) => `%REG ${n.toString(16)} ${(regs[n] ?? 0).toString(16)}`,
  REG: (regs, n, value) => { regs[n] = value; return `%REG ${n.toString(16)} ${value.toString(16)}`; },
};

/* The console of a starter as a {send, receive} transport. The app (console_ram_loader and take_pass of
   mcu/fw/src/console_cmd/ram_loader.rs) names the row in its refusals, drops a take after 5 s and restarts after an ended take: the port goes
   once the answer is read. The rescue (mcu/boot/src/load.rs) names no row, has no time-out, and first gives a held answer to the line of a
   modem probe. `fault` {kind, line}: double (line n is taken twice), silent (no answer to line n), stall (before line n: 6 s for the app, a
   USB suspend for the rescue), gone (the port goes at line n), dropping (the take is gone before every line). `go`: the answer to RAMLOADGO,
   `lost` true: the port goes before that answer is read. `whole`: receive waits its whole ms, as in a browser.
   The app also has the lines of askLink: `regs` {number: value} the FPGA registers (REG writes them too; one that is not named reads 0), `mute` the
   lines that get no answer, `cut` a line whose first send throws LinkLost while the port stays, `part` the state of the scope part (PARTS). */
export class FakeConsole {
  constructor(starter, clock, {fault = null, go = null, lost = false, begin = null, whole = false, regs = {}, mute = [], cut = null, part = "up"} = {}) {
    Object.assign(this, {starter, clock, fault, go, lost, begin, whole, regs: {...regs}, mute, cut, part});
    this.app = starter.name === "app"; this.held = this.app ? "" : "ERR syntax\r\n";
    this.sent = []; this.out = ""; this.taking = this.gone = this.leaving = this.released = false;
    this.length = this.last = this.line = 0; this.staged = [];
  }

  async send(bytes) {
    if (this.gone) throw new LinkLost("The serial port refused the data (EIO): check the cable.");
    const command = String.fromCharCode(...bytes);
    assert.match(command, /^[^\n]+\n$/);
    this.sent.push(command.trimEnd());
    if (command.trimEnd() === this.cut) { this.cut = null; throw new LinkLost("The serial port refused the data (EIO): check the cable."); }
    const answer = this.mute.includes(command.trimEnd()) ? null : this.answer(...command.trimEnd().split(" "));
    if (this.gone) throw new LinkLost("The serial port refused the data (EIO): check the cable.");
    if (answer !== null) this.out += `${this.held}${answer}\r\n`;
    this.held = "";
  }

  async receive(ms) {
    if (this.gone || (this.leaving && !this.out)) { this.gone = true; throw new LinkLost("The serial port was closed by the scope (EIO): check the cable."); }
    if (this.whole || !this.out) this.clock.t += ms / 1000;
    const got = this.out;
    this.out = "";
    return got ? Uint8Array.from(got, (c) => c.charCodeAt(0)) : EMPTY;
  }

  why(rowName, text) { return this.app ? `ERR ${rowName} ${text}` : `ERR ${text}`; }
  end() { this.leaving = this.app && this.taking; this.taking = false; }      // RamLoader::end: without a take nothing ends

  answer(word, ...args) {
    if (word === "RAMLOADW") this.lineFault();
    if (this.app && this.taking && this.clock.t - this.last >= TAKE_TIMEOUT_S) this.taking = false;
    if (this.app && Object.hasOwn(PARTS.up, word)) return PARTS[this.part][word];
    if (this.app && SCREEN_QUERY.test(word)) {
      this.out += this.part === "up" ? String.fromCharCode(...pack("I", 600), ...screenPoints(Number(SCREEN_QUERY.exec(word)[1]))) : "\n";
      return null;
    }
    if (this.app && Object.hasOwn(LINK_ROWS, word)) return LINK_ROWS[word](this.regs, ...args.map(Number));
    switch (word) {
      case "RAMLOAD": return this.beginTake(Number(args[0]));
      case "RAMLOADW": return this.write(parseInt(args[0], 16), Buffer.from(args[1], "hex"));
      case "RAMLOADX": this.end(); return "RAMLOADX ok";
      case "RAMLOADGO": return this.start();
      default: return "ERR syntax";
    }
  }

  lineFault() {
    const kind = this.fault && (this.fault.kind === "dropping" || this.fault.line === this.line) ? this.fault.kind : null;
    if (kind === "gone") this.gone = true;
    if (kind === "stall" && this.app) this.clock.t += 6;
    if (kind === "dropping" || (kind === "stall" && !this.app)) this.taking = false;
    this.line += 1;
  }

  beginTake(length) {
    if (this.begin) return this.begin;
    if (!(length > 0 && length <= 24576)) return this.why("RAMLOAD", "length");
    this.taking = true; this.length = length; this.staged = []; this.last = this.clock.t;
    return "RAMLOAD ok";
  }

  write(off, data) {
    if (!this.taking) return this.why("RAMLOADW", "not started");
    if (off !== this.staged.length) return this.why("RAMLOADW", "offset");
    if (off + data.length > this.length) return this.why("RAMLOADW", "past end");
    const kind = this.fault && this.fault.line === this.line - 1 ? this.fault.kind : null;
    this.staged.push(...data); this.last = this.clock.t;
    if (kind === "double") this.staged.push(...data);
    return kind === "silent" ? null : "RAMLOADW ok";
  }

  start() {
    const refused = this.go ?? (this.taking && this.staged.length === this.length ? null : this.why("RAMLOADGO", "incomplete"));
    if (this.lost) { this.leaving = true; return null; }
    if (refused === null) this.leaving = true;                 // the starter leaves the USB and jumps into the loader
    else if (refused !== "ERR RAMLOADGO not started") this.end();
    return refused;
  }
}
