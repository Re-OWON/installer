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

// The answers to ACQ and to NOTE? (`acq` and `note` of mcu/console/src/reply/keys.rs) in the states of the scope part.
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
const LINK_REFUSALS = {"REG?": "ERR register 0..255", REG: "ERR REG <0..255> <0..65535>"};      // mcu/console/src/parse/table.rs; `num` of args.rs takes decimal only

/* The ADC of a board with the link, behind the rows of docs/developer/50-lvds-board.md, section 5: a word to register 0x70 is the two
   bytes of the test pattern, each sent for 5 samples; bit 9 of row 229 is the half of CH1, bit 8 that of CH2. Group A is sent by the half of CH2 (a GUESS
   of that page). `lanes` {number: fault}: {bit} another bit arrives, {inverted}, {stuck: level}, {changes: true}: 0 and 1 in turn, {late: level}: stuck in
   the later half of each word of 8 samples.
   `starts`: what a start with each of the 8 delays comes to (STARTS), null: the rows of the link stay as `regs` has them. The delay is in bits 6:4 of the word to
   register 0x29 (mcu/fpgamap/src/adc_side/lvds/words.rs); the lock comes LOCK_S after the last word.
   Board code 2 (docs/developer/51-lvds-board-2202.md): a word of the snapshot is 8 samples, bit 3 of row 226 shows the later 4 (section 3); the ADC has a
   clock, so the link locks, once the clock chip got its 16 words over the rows 230 and 231, the last of each 8 starts its lock, and a word sent within
   CHIP_WORD_S of the one before is ignored (section 5). `chip`: {deaf: how many set-ups it does not take, loses: the delay in whose first start it loses its
   set-up}. */
const LOCK_S = 0.3, CHIP_WORD_S = 0.000104, CHIP_LAST_WORD = 0x01F40000;
const STARTS = {good: [1, 0x100, 0x100], locked: [1, 0x112, 0], lane4: [1, 0x110, 0x100], slipped: [5, 0x100, 0x100], unlocked: [0, 0, 0]};      // rows 225, 237 and 238 after the start
class FakeAdc {
  constructor(board, lanes, starts, clock, chip) {
    Object.assign(this, {lanes, starts, clock, delay: 0, wordAt: 0, wordSamples: board === 2 ? 8 : 4});
    this.bytes = {CH1: 0x827D, CH2: 0x827D}; this.taken = null;
    this.chip = board === 2 ? {deaf: 0, loses: null, ...chip, set: false, words: [], freeAt: 0} : null;
  }

  // The word of 32 bits goes out with the write of its high half.
  chipWord(word) {
    const {chip, clock} = this;
    if (clock.t < chip.freeAt) return;
    chip.freeAt = clock.t + CHIP_WORD_S;
    chip.words.push(word);
    if (chip.words.length < 16) return;
    if (chip.words[7] === CHIP_LAST_WORD && word === CHIP_LAST_WORD) chip.set = chip.deaf-- <= 0;
    chip.words = [];
  }

  write(regs, n, value) {
    if (n === 229 && (value & 0xFF) === 0x70) for (const [half, bit] of [["CH1", 0x200], ["CH2", 0x100]]) if (value & bit) this.bytes[half] = regs[228];
    if (n === 224) this.wordAt = Infinity;
    if (n === 229 && this.clock.t < this.wordAt + LOCK_S) this.wordAt = this.clock.t;        // a word to a locked ADC leaves the lock alone
    if (n === 229 && (value & 0xFF) === 0x29) this.delay = regs[228] >> 4 & 7;
    if (n === 231 && this.chip) this.chipWord(value * 0x10000 + regs[230]);
    if (n === 229 && this.chip?.loses === this.delay) Object.assign(this.chip, {set: false, loses: null});
    if (n === 232) this.taken = Array.from({length: 16}, (_, lane) => Array.from({length: 8 * this.wordSamples}, (_sample, at) => this.level(lane, at)));
  }

  level(lane, at) {
    const {bit = lane % 8, inverted = false, stuck = null, changes = false, late = null} = this.lanes[lane] ?? {}, word = this.bytes[lane < 8 ? "CH2" : "CH1"];
    if (late !== null && at % 8 >= 4) return late;
    return stuck ?? (changes ? at % 2 : (word >> bit + (Math.floor(at / 5) % 2 ? 0 : 8) & 1) ^ inverted);
  }

  // One of the rows 225, 237 and 238.
  link(n) { return this.clock.t < this.wordAt + LOCK_S || this.chip?.set === false ? 0 : STARTS[this.starts[this.delay]][[225, 237, 238].indexOf(n)]; }

  // One of the rows 233 to 236 with the word that row 226 picks.
  row(regs, n) {
    const pick = regs[226] ?? 0, first = this.wordSamples * (pick >> 4) + (this.wordSamples === 8 ? 4 * (pick >> 3 & 1) : 0);
    return this.taken === null ? 0 : [0, 1, 2, 3].flatMap((lane) => this.taken[4 * (n - 233) + lane].slice(first, first + 4)).reduce((sum, level, at) => sum + level * 2 ** at, 0);
  }
}

/* The console of a starter as a {send, receive} transport. The app (console_ram_loader and take_pass of
   mcu/fw/src/console_cmd/ram_loader.rs) names the row in its refusals, drops a take after 5 s and restarts after an ended take: the port goes
   once the answer is read. The rescue (mcu/boot/src/load.rs) names no row, has no time-out, and first gives a held answer to the line of a
   modem probe. `fault` {kind, line}: double (line n is taken twice), silent (no answer to line n), stall (before line n: 6 s for the app, a
   USB suspend for the rescue), gone (the port goes at line n), dropping (the take is gone before every line). `go`: the answer to RAMLOADGO,
   `goAfter`: the seconds until it comes (the app waits for the PC to finish a read of its drive); `lost` true: the port goes before that answer is read. `whole`: receive waits its whole ms, as in a browser.
   The app also has the lines of askLink: `regs` {number: value} the FPGA registers (REG writes them too; one that is not named reads 0), `mute` the
   lines that get no answer, `cut` a line whose first send throws LinkLost while the port stays, `part` the state of the scope part (PARTS), `lanes` the
   faults of the lanes from the ADC `starts` what its starts come to and `chip` the faults of the clock chip (FakeAdc). `sentAt`: the time of each line of `sent`. */
export class FakeConsole {
  constructor(starter, clock, {fault = null, go = null, goAfter = 0, lost = false, begin = null, whole = false, regs = {}, mute = [], cut = null, part = "up", lanes = {},
    starts = null, chip = {}} = {}) {
    Object.assign(this, {starter, clock, fault, go, goAfter, lost, begin, whole, regs: {...regs}, mute, cut, part});
    this.app = starter.name === "app"; this.held = this.app ? "" : "ERR syntax\r\n";
    this.adc = new FakeAdc((regs[5] ?? 0) >> 8, lanes, starts, clock, chip);
    this.sent = []; this.sentAt = []; this.out = ""; this.taking = this.gone = this.leaving = this.released = false;
    this.length = this.last = this.line = 0; this.staged = [];
  }

  async send(bytes) {
    if (this.gone) throw new LinkLost("The serial port refused the data (EIO): check the cable.");
    const command = String.fromCharCode(...bytes);
    assert.match(command, /^[^\n]+\n$/);
    this.sent.push(command.trimEnd()); this.sentAt.push(this.clock.t);
    if (command.trimEnd() === this.cut) { this.cut = null; throw new LinkLost("The serial port refused the data (EIO): check the cable."); }
    const answer = this.mute.includes(command.trimEnd()) ? null : this.answer(...command.trimEnd().split(" "));
    if (this.gone) throw new LinkLost("The serial port refused the data (EIO): check the cable.");
    if (answer !== null) this.out += `${this.held}${answer}\r\n`;
    this.held = "";
  }

  async receive(ms) {
    if (this.gone || (this.leaving && !this.out)) { this.gone = true; throw new LinkLost("The serial port was closed by the scope (EIO): check the cable."); }
    if (this.whole || !this.out) this.clock.t += ms / 1000;
    if (this.late && this.clock.t >= this.late.at) { this.out += `${this.late.answer}\r\n`; this.late = null; this.end(); }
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
    if (this.app && Object.hasOwn(LINK_ROWS, word)) return args.every((arg) => /^\d+$/.test(arg)) ? this.linkRow(word, ...args.map(Number)) : LINK_REFUSALS[word];
    switch (word) {
      case "RAMLOAD": return this.beginTake(Number(args[0]));
      case "RAMLOADW": return this.write(parseInt(args[0], 16), Buffer.from(args[1], "hex"));
      case "RAMLOADX": this.end(); return "RAMLOADX ok";
      case "RAMLOADGO": return this.start();
      default: return "ERR syntax";
    }
  }

  linkRow(word, n, value) {
    if (word === "REG?" && n >= 233 && n <= 236) this.regs[n] = this.adc.row(this.regs, n);
    if (word === "REG?" && this.adc.starts && [225, 237, 238].includes(n)) this.regs[n] = this.adc.link(n);
    if (word === "REG") this.adc.write(this.regs, n, value);
    return LINK_ROWS[word](this.regs, n, value);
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
    if (this.goAfter) { this.late = {at: this.clock.t + this.goAfter, answer: refused}; return null; }
    if (refused === null) this.leaving = true;                 // the starter leaves the USB and jumps into the loader
    else if (refused !== "ERR RAMLOADGO not started") this.end();
    return refused;
  }
}
