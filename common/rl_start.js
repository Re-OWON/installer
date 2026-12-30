"use strict";
/* The start of the RAM loader: the PC takes a loader image to our running app, or to our bootloader (the rescue), over the console rows
   RAMLOAD <len>, RAMLOADW <hex offset> <hex bytes>, RAMLOADX (drop the take) and RAMLOADGO (check and start); then the loader's port is
   waited for and says HELLO. Both starters answer `ok` alike; their refusals differ (STARTERS). Loaded after rl_wire.js, rl_session.js and
   adc_start.js: by a page as a plain script, by rl_start_node.mjs as a module. Opens nothing itself: the transport, the clock and the way to the
   loader's port are passed in (start). */
const RLStart = ((wire, session, adcStart) => {
const {LOADER_LIMITS, RECEIVE_SLICE_S, TOOL, USB, WIRE, crc32, concat, toHex, hex8, view, Failure, LinkLost} = wire;

// ---------------------------------------------------------------- constants
const START = {
  LINE_BYTES: 128,        // the most bytes one RAMLOADW takes (S1W_MAX, mcu/console/src/lib.rs)
  ANSWER_S: 3.0,          // one reply; under the 5 s after which the app drops a take, so that RAMLOADX still arrives
  GO_REPLY_S: 12.0,       // how long a refusal of RAMLOADGO is waited for; the port vanishing is the normal case. Over the 10 s that the app waits
                          // for the PC to finish a read of its drive (START_WAIT_MS, mcu/app/src/ram_loader.rs)
  LOADER_WAIT_S: 20.0,    // the loader's port after RAMLOADGO
  LOADER_POLL_S: 0.5,
  LINE_PLAN_S: 0.03,      // a planning figure, not measured: one line and its answer over USB
  RESTARTS: 2,            // how often a take that the rescue dropped (a USB suspend) is begun again
};
// The header of a loader image, ramloader/src/image_header.rs (its lengths: LOADER_LIMITS of rl_wire.js).
const IMAGE_HEADER = {MAGIC: 0xD2444C52, FORMAT: 1, LINK_ADDR: 0x20002000, CRC_AT: 28};
const REPLY_PREFIXES = ["RAMLOAD", "ERR"];
/* What askLink reads: registers of the FPGA in decimal (fpga/scope/regmap_v3.py); the board code is bits 15:8 of BOARD_AT. */
const LINK = {
  BOARD_AT: 5,
  /* By board code, for the boards in adc_start.js: the step from one PICK to the next, and how long the starts with every delay and the lane test take
     (a planning figure, not measured). HDS2102 and HDS310S: a word of the snapshot is 4 samples of each lane. HDS2202: 8, and bit 3 of PICK shows the later
     half of them (snap_half in fpga/scope/link.py). */
  BOARDS: {1: {PICK_STEP: 16, SWEEP_S: 40}, 2: {PICK_STEP: 8, SWEEP_S: 55}},
  FACTS: [6, 73, 74, 225, 237, 238, 239],
  STATUS: 225, LOCKED: 1, LOCK_LOST: 2, SLIP: 4,           // the bits of STATUS: locked now; the lock was lost, the crossing slipped since the last CHECK of adc_start.js
  WATCHED: [225, 239], WATCH_S: 20, EVERY_S: 0.5,
  DELAYS: 8, LOCK_POLL_S: 0.02,
  STARTED: [225, 237, 238, 239],     // read after a start; 237 and 238 are the lane check of the groups A and B:
  LANES_OFF: 0xFF, LANE_0_TOGGLED: 0x100,
  SNAP: 232, PICK: 226, PICK_END: 128, LANES: [233, 234, 235, 236],
  SENDING: 8, SENDING_READS: 5,      // bit 3 of STATUS: a word to the ADC is still going out; how often it is read until it is gone
  WORD: 228, SEND: 229,              // the value of a word to the ADC; the write of its register and its half sends it
  PATTERN: 0x70, PATTERN_START: 0x827D,          // the two bytes of the test pattern, and what the start of the link writes there (words.rs in mcu/fpgamap)
  CH1: 0x200, CH2: 0x100, BOTH: 0x300,           // the halves of the ADC, bits of SEND
  /* The words of the lane test. Both bytes are equal, so each lane has one steady level: bit k of the byte is bit 0, 1 and 2 of the number k in the first
     three; the last two tell an inverted lane from an exchanged one. */
  LANE_WORDS: [0xAAAA, 0xCCCC, 0xF0F0, 0x0000, 0xFFFF],
  SECOND_LINE_S: 0.2,                // FPGA? has a second line when only a power-on loads slot A
  NO_SAMPLES: "ACQ ERR adc sends no samples",    // the answer to ACQ while the link starts or is off (mcu/console/src/reply/keys.rs)
  FAULTS: ["ADC sends no clock", "ADC data out of step", "ADC link keeps failing"],    // NOTE? once the start of the link was given up (mcu/ui/src/note.rs)
  SCREENS: [":DATa:WAVe:SCReen:CH1?", ":DATa:WAVe:SCReen:CH2?"],
  SCREEN_S: 63,                      // the app waits up to 60 s for a record (READY_MAX_MS, mcu/scope-core/src/acq.rs) and takes no other line meanwhile
  EMPTY_S: 0.3,                      // after an empty line: how long the rest of a length that begins with that byte is waited for
};
const SIGNAL_QUESTION = "Connect a signal to CH1 of the scope now, so that report.txt can hold its curve. The probe on the 1 kHz output of the scope is enough. " +
  "Without a signal the reading goes on too.";
// The rescue's answers to a line that is not ours, e.g. the AT text of a program that looks for modems.
const STRAY = ["ERR syntax", "ERR too long"];
const SWITCH_OFF_ON = "switch the scope off and on again, it then starts as usual";

/* The two programs that take an image: `usb` the id of their port, `holds` what becomes of a take without RAMLOADX, `dropped` with
   it, `retakes` whether a dropped take is begun again, `refusal` the sentence for an ERR answer of RAMLOADGO: the app's is shown as the
   app says it, but for `busy` (APP_REFUSALS). The app restarts the scope after RAMLOADX only if a take had begun (mcu/console/README.md). */
const APP_REFUSALS = {
  "ERR RAMLOADGO busy": "The scope was still busy, most often because the PC is reading its drive, so it did not start the loader and restarts now: " +
    "wait half a minute after its screen is back, then start the loader again.",
};
const RESCUE_REFUSALS = {
  "ERR incomplete": "The rescue did not get the whole image (ERR incomplete): run start again.",
  "ERR header": "The rescue finds no loader header in the image (ERR header): build the image again and run start again.",
  "ERR link addr": "The image is not linked for the loader's address, says the rescue (ERR link addr): build the image again and run start again.",
  "ERR length": "The rescue does not take an image of this length (ERR length): build the image again and run start again.",
  "ERR entry": "The entry point of the image lies outside the image, says the rescue (ERR entry): build the image again and run start again.",
  "ERR crc": "The rescue found the CRC of the image wrong (ERR crc), so it was damaged on the way: check the cable and run start again.",
};
const STARTERS = {
  app: {
    name: "app", usb: {vendor: USB.vendor, product: 0x1235}, retakes: false,
    holds: "the app drops the take after 5 s without a line and the scope restarts",
    dropped: "RAMLOADX dropped the take, the scope restarts if the take had begun",
    refusal: (line) => (Object.hasOwn(APP_REFUSALS, line) ? APP_REFUSALS[line] : line),
  },
  rescue: {
    name: "rescue", usb: {vendor: USB.vendor, product: 0x1237}, retakes: true,
    holds: "the rescue keeps the take until the next RAMLOAD", dropped: "RAMLOADX dropped the take and the rescue runs as before",
    refusal: (line) => (Object.hasOwn(RESCUE_REFUSALS, line) ? RESCUE_REFUSALS[line] : `The rescue refused to start the image (${line}): run start again.`),
  },
};

// ---------------------------------------------------------------- the image
// Why a starter would refuse this image, or null. The CRC-32 is over the whole image with its own word read as zero.
function imageFault(image) {
  const {HEADER_LEN, MAX_LEN} = LOADER_LIMITS, {MAGIC, FORMAT, LINK_ADDR, CRC_AT} = IMAGE_HEADER;
  const hex = (n) => `0x${hex8(n).toUpperCase()}`;
  if (image.length < HEADER_LEN) return `image is ${image.length} B, shorter than the ${HEADER_LEN}-byte header`;
  const v = view(image), u16 = (at) => v.getUint16(at, true), u32 = (at) => v.getUint32(at, true);
  if (u32(0) !== MAGIC) return `magic is ${hex(u32(0))}, not ${hex(MAGIC)}`;
  if (u16(4) !== FORMAT) return `format is ${u16(4)}, not ${FORMAT}`;
  if (u16(6) !== HEADER_LEN) return `header length is ${u16(6)}, not ${HEADER_LEN}`;
  if (u32(16) !== image.length) return `image length field is ${u32(16)}, the file is ${image.length} B`;
  const entry = u32(12), target = entry - 1;
  if (entry % 2 === 0) return `entry offset ${hex(entry)} is even; the Thumb bit must be set`;
  if (target < HEADER_LEN || target >= image.length) {
    return `entry target ${hex(target)} is not in [0x${HEADER_LEN.toString(16).toUpperCase()}, 0x${image.length.toString(16).toUpperCase()})`;
  }
  const computed = crc32(concat(image.subarray(0, CRC_AT), new Uint8Array(4), image.subarray(CRC_AT + 4)));
  if (u32(CRC_AT) !== computed) return `CRC is ${hex(u32(CRC_AT))}, computed ${hex(computed)}`;
  if (u32(8) !== LINK_ADDR) return `image links at ${hex(u32(8))}, not ${hex(LINK_ADDR)}`;
  if (image.length > MAX_LEN) return `image is ${image.length} B, over MAX_LEN ${MAX_LEN}`;
  return null;
}

/** The RAMLOADW lines ({off, chunk}, in order) of a loader image; a Failure for one that the starters refuse. */
function checked(image) {
  const fault = imageFault(image), lines = [];
  if (fault !== null) throw new Failure(`The image is not a loader image the app takes: ${fault}.`);
  for (let off = 0; off < image.length; off += START.LINE_BYTES) lines.push({off, chunk: image.subarray(off, off + START.LINE_BYTES)});
  return lines;
}

// ---------------------------------------------------------------- the console
// A battery refusal arrives as the record `%LOWBAT <length> <command> <below 0|1> <mV> <floor>`, numbers in hex (mcu/console/src/reply/flash.rs).
function replyText(line) {
  const m = /^%LOWBAT \d+ (\S*) +([01]) ([0-9a-f]+) ([0-9a-f]+)$/.exec(line);
  if (m === null) return line;
  const what = m[2] === "1" ? `ERR low battery ${parseInt(m[3], 16)} mV < ${parseInt(m[4], 16)}` : "ERR battery unreadable";
  return m[1] ? `${m[1]} ${what}` : what;
}

/* The console as lines of text over a {send(bytes), receive(ms)} transport; a transport whose port is gone throws LinkLost. */
class ConsoleLines {
  constructor(transport, clock) { this.transport = transport; this.clock = clock; this.text = ""; }

  send(command) { return this.transport.send(new TextEncoder().encode(`${command}\n`)); }

  // The next whole line that arrives before `end`, or null. What waits in the PC is read before the time is judged: a PC that slept between
  // a line and its answer finds the answer there.
  async next(end) {
    for (;;) {
      const cut = this.text.indexOf("\n");
      if (cut >= 0) {
        const line = this.text.slice(0, cut).trim();
        this.text = this.text.slice(cut + 1);
        return replyText(line);
      }
      const left = Math.max(0, end - this.clock.now());
      const got = await this.transport.receive(Math.min(left, RECEIVE_SLICE_S) * 1000);
      if (!got.length && left <= WIRE.TICK_S) return null;
      this.text += String.fromCharCode(...got);
    }
  }

  async answer(end, prefixes) {
    for (;;) {
      const line = await this.next(end);
      if (line === null || prefixes.some((prefix) => line.startsWith(prefix))) return line;
    }
  }

  // What arrived before a command is dropped.
  async drop() {
    this.text = "";
    while ((await this.transport.receive(0)).length) { /* dropped */ }
  }

  // A query whose answer is 4 bytes of length, low byte first, then so many bytes: the text for the report. The answer of a query that failed is an
  // empty line; null: none.
  async askCounted(command, seconds) {
    await this.drop();
    let end = this.clock.now() + seconds, empty = false;
    await this.send(command);
    for (;;) {
      const got = Uint8Array.from(this.text, (c) => c.charCodeAt(0));
      if (this.text.startsWith("ERR ")) { if (this.text.includes("\n")) return this.text.trim(); } else if (got.length >= 4) {
        const length = view(got).getUint32(0, true);
        if (got.length >= 4 + length) return `${length} points, one signed byte each in hexadecimal, 25 for a division: ${toHex(got.subarray(4, 4 + length))}`;
      } else if (!empty && /^\r?\n$/.test(this.text)) { empty = true; end = this.clock.now() + LINK.EMPTY_S; }
      const left = end - this.clock.now();
      if (left <= 0) return empty && got.length < 4 ? "no points" : got.length ? `cut off: ${toHex(got)}` : null;
      this.text += String.fromCharCode(...await this.transport.receive(Math.min(left, RECEIVE_SLICE_S) * 1000));
    }
  }

  // One command and its answer, null for none within ANSWER_S. What arrived before is dropped; a held answer to a line of somebody else
  // comes first and is passed over, ours then has ANSWER_S again.
  async ask(command, prefixes = REPLY_PREFIXES) {
    await this.drop();
    const end = this.clock.now() + START.ANSWER_S;
    await this.send(command);
    let line = await this.answer(end, prefixes);
    if (!STRAY.includes(line)) return line;
    const again = this.clock.now() + START.ANSWER_S;
    while (STRAY.includes(line)) line = await this.answer(again, prefixes);
    return line;
  }
}

// ---------------------------------------------------------------- the link to the ADC
// The start of the answer to a line of askLink. A register is named in it, so an answer that comes late is not taken for the one of the next line.
function linkAnswers(command) {
  const [word, register] = command.split(" ");
  return [register === undefined ? {"FPGA?": "%FPGA ", "NOTE?": "NOTE ", ACQ: "ACQ "}[word] : `%REG ${Number(register).toString(16)} `, "ERR"];
}

/* Whether the scope part of the app is "up", "starting" or "off"; null: the app does not say. ACQ tells up from the rest: it starts the acquisition, which
   the loader ends anyway. NOTE? then names the fault of a link that is off. A key closes that note, so a link that stayed locked through the whole
   watch (`locked`) while no samples come is off too: a start resets it. */
async function scopePart(ask, locked) {
  const answer = await ask("ACQ");
  if (answer !== null && answer.startsWith("ACQ started")) return "up";
  if (answer !== LINK.NO_SAMPLES) return null;
  const note = await ask("NOTE?") ?? "";
  return locked || LINK.FAULTS.some((fault) => note.includes(fault)) ? "off" : "starting";
}

// The number in the answer to `REG? <n>`, or null.
function registerValue(answer) {
  const value = /^%REG \w+ ([0-9a-f]+)$/.exec(answer ?? "");
  return value && parseInt(value[1], 16);
}

// The next 32 or 64 samples of each lane, as the answers of the lane rows in order of time, 4 samples in each; the caller puts PICK back.
async function snapshot(ask, board) {
  const words = [];
  await ask(`REG ${LINK.SNAP} 0`);
  for (let pick = 0; pick < LINK.PICK_END; pick += board.PICK_STEP) {
    await ask(`REG ${LINK.PICK} ${pick}`);
    for (const register of LINK.LANES) words.push(registerValue(await ask(`REG? ${register}`)));
  }
  return words;
}

// What each of the 16 lanes does in a snapshot: 0 or 1 = steady at this level, "changes", "not read". Lane n is in bits 4n+3 to 4n over the four rows.
function laneLevels(words) {
  return Array.from({length: 16}, (_, lane) => {
    const mine = words.filter((_word, at) => at % LINK.LANES.length === lane >> 2);
    if (mine.includes(null)) return "not read";
    const samples = mine.map((word) => (word >> 4 * (lane % 4)) & 0xF);
    return samples.every((four) => four === 0) ? 0 : samples.every((four) => four === 0xF) ? 1 : "changes";
  });
}

// The words of a lane test name the bit that arrives on a lane. `levels`: of this lane, one for each of LANE_WORDS; `bit`: the one it should carry; `samples`: how
// many a snapshot has of a lane.
function laneText(bit, levels, samples) {
  if (levels.includes("not read")) return "not read";
  const changing = LINK.LANE_WORDS.filter((_, at) => levels[at] === "changes");
  if (changing.length) return `changes, its ${samples} samples are not all equal with ${changing.map((word) => `0x${word.toString(16).toUpperCase().padStart(4, "0")}`).join(", ")}`;
  const [one, two, four, low, high] = levels;
  if (new Set(levels).size === 1) return `stuck at ${low}`;
  if (low === high) return `no bit fits, its levels are ${levels.join(" ")}`;
  const found = (one ^ low) + 2 * (two ^ low) + 4 * (four ^ low);
  return `bit ${found}${found === bit ? "" : `, not ${bit}`}${low === 1 ? ", inverted" : ""}`;
}

/* Which half of the ADC sends on the lanes of a group. `levels`: as in laneText, for each lane; `halves`: the level of each lane with 0x0000 in the half of
   CH1 and 0xFFFF in that of CH2. A lane that does not follow the words says nothing. */
function groupText(levels, halves) {
  const senders = levels.map(([, , , low, high], lane) => (new Set([low, high, 0, 1]).size > 2 || low === high ? null
    : halves[lane] === low ? "CH1" : halves[lane] === high ? "CH2" : null)).filter(Boolean);
  if (new Set(senders).size !== 1) return "which half of the ADC sends on it is not clear";
  return `sent by the half of the ADC for ${senders[0]} (0x${(LINK[senders[0]] + LINK.PATTERN).toString(16)})`;
}

/* Which bit of the ADC arrives on which lane: lane n of a group should carry bit n (docs/developer/50-lvds-board.md, section 1). The words change what the
   ADC sends, so they go out only while the scope part is off and the link is locked; the firmware leaves these registers alone then. `undo` is `ask` for
   the lines that put back what was changed: a stop does not hold them up. */
async function askLanes(ask, undo, tell, board) {
  let lost = false;
  const send = async (half, value, say = ask) => {            // -> whether the app took it
    const answers = [await say(`REG ${LINK.WORD} ${value}`), await say(`REG ${LINK.SEND} ${half + LINK.PATTERN}`)];
    let status;
    for (let n = 0; n < LINK.SENDING_READS; n++) {
      status = registerValue(await say(`REG? ${LINK.STATUS}`));
      if (status === null || !(status & LINK.SENDING)) break;
    }
    lost ||= status !== null && status % 2 === 0;
    return answers.every((answer) => registerValue(answer) !== null);
  };
  const shoot = async (sent) => {
    const levels = laneLevels(await snapshot(ask, board));
    return sent ? levels : levels.map(() => "not read");
  };
  tell("Test of the lanes: words to register 0x70 of the ADC, the test pattern, written while the ADC runs. It is not known whether the ADC takes them then.");
  const shots = [];
  try {
    for (const value of LINK.LANE_WORDS) {
      shots.push(await shoot(await send(LINK.BOTH, value)));
    }
    const low = await send(LINK.CH1, 0x0000), high = await send(LINK.CH2, 0xFFFF);
    shots.push(await shoot(low && high));
  } finally {
    await send(LINK.BOTH, LINK.PATTERN_START, undo);
    await undo(`REG ${LINK.PICK} 0`);
  }
  if (lost) return tell("The link was lost during the test of the lanes: its readings tell nothing about them.");
  const samples = 4 * LINK.PICK_END / board.PICK_STEP, halves = shots.pop(), levels = halves.map((_, lane) => shots.map((shot) => shot[lane]));
  levels.forEach((mine, lane) => tell(`lane ${lane % 8} of group ${"AB"[lane >> 3]}: ${laneText(lane % 8, mine, samples)}`));
  for (const at of [0, 1]) tell(`group ${"AB"[at]}: ${groupText(levels.slice(8 * at, 8 * at + 8), halves.slice(8 * at, 8 * at + 8))}`);
}

/* One start of the ADC and its link with this first delay, line by line as the firmware makes it (adc_start.js); `setUp`: with the
   words to the clock chip in front. A line without its answer ends the start,
   else a dead console holds up each of its lines for ANSWER_S. -> {delay, missing: that line}, or {delay, seen: the link was locked at the end of the
   wait, status, groups: the rows of the lane check}. */
async function startAdc(ask, clock, {board, delay, setUp}) {
  const row = async (command) => registerValue(await ask(command));
  const write = async ([register, value, pauseMs]) => {        // -> the line, when the app did not take it
    const command = `REG ${register} ${Array.isArray(value) ? value[delay] : value}`;
    if (await row(command) === null) return command;
    if (pauseMs) await clock.sleep(pauseMs / 1000);
    return null;
  };
  for (const step of [...(setUp ? board.CLOCK : []), ...board.STEPS]) {
    const missing = await write(step);
    if (missing !== null) return {delay, missing};
  }
  const end = clock.now() + adcStart.LOCK_LIMIT_MS / 1000, status = `REG? ${LINK.STATUS}`;
  let seen = false;
  for (;;) {
    const value = await row(status);
    if (value === null) return {delay, missing: status};
    seen = (value & LINK.LOCKED) !== 0;
    if (seen || clock.now() >= end) break;
    await clock.sleep(LINK.LOCK_POLL_S);
  }
  const missing = await write(board.CHECK), rows = [];
  if (missing !== null) return {delay, missing};
  for (const register of LINK.STARTED) {
    const value = await row(`REG? ${register}`);
    if (value === null) return {delay, missing: `REG? ${register}`};
    rows.push(value);
  }
  return {delay, seen, status: rows[0], groups: rows.slice(1, 3)};
}

// "good", "locked" (but not good), "unlocked" or "unknown": what a start of startAdc came to, judged as the firmware does it (lanes_good in lvds.rs).
function startResult({missing, status, groups}) {
  if (missing !== undefined) return "unknown";
  if (!(status & LINK.LOCKED)) return "unlocked";
  const good = !(status & (LINK.LOCK_LOST | LINK.SLIP)) && groups.every((word) => (word & (LINK.LANES_OFF | LINK.LANE_0_TOGGLED)) === LINK.LANE_0_TOGGLED);
  return good ? "good" : "locked";
}

// A row of the lane check: bit k = lane k did not change together with lane 0, bit 8 = lane 0 changed.
function checkText(word) {
  const off = [1, 2, 3, 4, 5, 6, 7].filter((lane) => word >> lane & 1), changes = (word & LINK.LANE_0_TOGGLED) !== 0;
  if (!off.length) return changes ? "all lanes in step, lane 0 changes" : "all lanes steady";
  return `lane${off.length > 1 ? "s" : ""} ${off.join(", ")} not in step with lane 0, lane 0 ${changes ? "changes" : "does not change"}`;
}

function startText(start) {
  const result = startResult(start), {delay, missing, seen, status, groups, again} = start;
  const name = `Delay ${delay}: ${again ? "not locked at first; after the words to the clock chip were sent again: " : ""}`;
  if (result === "unknown") return `${name}not known, the start ended at the line ${missing}, which the scope did not take.`;
  if (result === "unlocked") return `${name}not good, ${seen ? "locked only for a moment" : "not locked"}.`;          // the rows of the lanes read 0 then
  const words = ["locked", ...(status & LINK.LOCK_LOST ? ["the lock was lost in between"] : []), ...(status & LINK.SLIP ? ["the crossing to the core clock slipped"] : []),
    ...groups.map((word, at) => `group ${"AB"[at]}: ${checkText(word)}`)];
  return `${name}${result === "good" ? "good" : "not good"}, ${words.join("; ")}.`;
}

/* The start of the ADC once with each first delay, then once more with the first good one, else with the first that locked, so that the lane test finds the
   test pattern on. The words to the clock chip go out when the firmware sends them (clock_chip.rs in mcu/fpgamap): in the first start and in the one after a
   start without a lock; a start that had none and does not lock is made again with them (set_up_again). -> what the last start came to (startResult). Only while the scope part is off: the firmware leaves the ADC alone then. A stop has nothing
   to put back: RUN begins with the levels of LINK_CTL and writes every row of the start again (Step::PowerDown in lvds.rs). */
async function sweepDelays(ask, clock, tell, board) {
  let setUp = board.CLOCK.length > 0;                        // whether the next start sends the words to the clock chip
  const once = async (delay, words) => {
    tell(`${words}${setUp ? ", with the words to the clock chip" : ""}:`);
    const start = await startAdc(ask, clock, {board, delay, setUp});
    if (start.missing === undefined) setUp = board.CLOCK.length > 0 && !start.seen;
    return start;
  };
  const begin = async (delay, words) => {
    const had = setUp, start = await once(delay, words);
    return setUp && !had ? {...await once(delay, `${words}, once more`), again: true} : start;
  };
  tell("The scope part is off, so the ADC is now started with each of the 8 delays of its clock, in the way of the firmware.");
  const starts = [];
  for (let delay = 0; delay < LINK.DELAYS; delay++) starts.push(await begin(delay, `Start with delay ${delay}`));
  starts.forEach((start) => tell(startText(start)));
  const having = (result) => starts.filter((start) => startResult(start) === result).map((start) => start.delay), good = having("good"), locked = having("locked");
  const rest = [["Locked, but not good", locked], ["Not locked", having("unlocked")], ["Not known", having("unknown")]].filter(([, delays]) => delays.length);
  tell([["Good delays", good.length ? good : ["none"]], ...rest].map(([name, delays]) => `${name}: ${delays.join(", ")}.`).join(" "));
  const [chosen] = [...good, ...locked];
  if (chosen === undefined) return startResult(starts.at(-1));
  const last = await begin(chosen, `One more start, with delay ${chosen}, for the test of the lanes`);
  tell(startText(last));
  return startResult(last);
}

/** What our app says about the link between the ADC and the FPGA, for report.txt: each line that was sent with its answer, unchanged; null on a
 *  board without that link. Asked before the take: the loader restarts the processor. transport, clock: as start; onRead(seconds): the
 *  reading begins and takes about so long, once more when the ADC is started with every delay; onSignal(): the scope part is up, ask the user SIGNAL_QUESTION -> true: a signal is connected,
 *  false: go on without one, null: there is nobody to ask. check(): throws when the user stops the reading; what it changed is put back first. */
async function askLink({transport, clock, onRead, onSignal, check = () => {}}) {
  const told = [];
  const asker = (lines) => async (command) => {
    let answer = null, second = null;
    try {
      answer = LINK.SCREENS.includes(command) ? await lines.askCounted(command, LINK.SCREEN_S) : await lines.ask(command, linkAnswers(command));
      if (command === "FPGA?" && answer !== null) second = await lines.next(clock.now() + LINK.SECOND_LINE_S);
    } catch (err) { if (!(err instanceof LinkLost)) throw err; }
    told.push(`${command} -> ${answer ?? "no answer"}`, ...(second ? [second] : []));
    return answer;
  };
  const checked = {async send(bytes) { check(); await transport.send(bytes); }, async receive(ms) { check(); return transport.receive(ms); }};
  const ask = asker(new ConsoleLines(checked, clock)), undo = asker(new ConsoleLines(transport, clock));
  await ask("FPGA?");
  const code = registerValue(await ask(`REG? ${LINK.BOARD_AT}`)) >> 8;
  if (!Object.hasOwn(LINK.BOARDS, code)) return null;
  const board = {...LINK.BOARDS[code], ...adcStart.BOARDS[code]};
  onRead(LINK.WATCH_S);
  await ask("NOTE?");
  for (const register of LINK.FACTS) await ask(`REG? ${register}`);
  const begin = clock.now();
  let locked = true;
  for (let at = 0; at < LINK.WATCH_S && clock.now() < begin + LINK.WATCH_S; at += LINK.EVERY_S) {
    await clock.sleep(Math.max(0, begin + at - clock.now()));
    for (const register of LINK.WATCHED) {
      const value = registerValue(await ask(`REG? ${register}`));
      if (register === LINK.STATUS) locked &&= value % 2 === 1;
    }
  }
  try { await snapshot(ask, board); } finally { await undo(`REG ${LINK.PICK} 0`); }
  const part = await scopePart(ask, locked);
  if (part === "up") {
    const signal = await onSignal();
    told.push(`Signal on CH1: ${signal === null ? "nobody was asked" : signal ? "connected, says the user" : "none, says the user"}.`);
    for (const query of LINK.SCREENS) await ask(query);
  } else if (part === "off") {
    const tell = (line) => { told.push(line); };
    onRead(board.SWEEP_S);
    const result = await sweepDelays(ask, clock, tell, board);
    if (result === "good" || result === "locked") await askLanes(ask, undo, tell, board);
    else tell(`The lanes were not tested: ${result === "unlocked" ? "the link is not locked" : "it is not known whether the link is locked"}.`);
  }
  return [`State of the scope part: ${part ?? "not known"}.`, ...told];
}

// ---------------------------------------------------------------- the take
// The starter says `not started`: its take is gone at this offset.
class Dropped extends Error {
  constructor(off, answer) { super(answer); this.off = off; this.answer = answer; }
}

/* One take over the console of `starter` (a row of STARTERS): the sentences of the ways it ends. */
class Take {
  constructor(lines, starter, say) { this.console = lines; this.starter = starter; this.say = say; }

  async call(command, where) {
    try { return await this.console.ask(command); } catch (err) {
      if (!(err instanceof LinkLost)) throw err;
      throw new Failure(`The console went away ${where} (${wire.reasonOf(err)}): ${this.starter.holds}; connect again and run start again (RAMLOADX cannot be sent).`);
    }
  }

  // RAMLOADX, best effort; the tail of the sentence that says what it did.
  async drop() {
    let answer = null;
    try { answer = await this.console.ask("RAMLOADX"); } catch (err) { if (!(err instanceof LinkLost)) throw err; }
    if (answer === "RAMLOADX ok") return this.starter.dropped;
    return `RAMLOADX got no answer: ${this.starter.holds}`;
  }

  async stop(why) { throw new Failure(`${why}; ${await this.drop()}; run start again.`); }

  async begin(length) {
    const answer = await this.call(`RAMLOAD ${length}`, "before the first line");
    if (answer !== "RAMLOAD ok") await this.stop(`The ${this.starter.name} did not take the image (${answer ?? `no answer within ${START.ANSWER_S} s`})`);
  }

  async write({off, chunk}) {
    const answer = await this.call(`RAMLOADW ${off.toString(16)} ${toHex(chunk)}`, `at offset ${off}`);
    if (answer === "RAMLOADW ok") return;
    if (answer === null) await this.stop(`The line at offset ${off} got no answer within ${START.ANSWER_S} s: it is lost`);
    if (answer.endsWith("not started")) throw new Dropped(off, answer);
    await this.stop(`The ${this.starter.name} refused the line at offset ${off} (${answer}): a line was lost or doubled`);
  }

  // RAMLOAD and every line. The app's dropped take ends the run; the rescue's is begun again, RESTARTS times at most.
  async put(lines, length) {
    for (let attempt = 0; ; attempt++) {
      await this.begin(length);
      try {
        for (const line of lines) await this.write(line);
        return;
      } catch (err) {
        if (!(err instanceof Dropped)) throw err;
        if (!this.starter.retakes) await this.stop(`The app dropped the take at offset ${err.off} (no line for 5 s, ${err.answer})`);
        if (attempt === START.RESTARTS) await this.stop(`The rescue dropped the take ${attempt + 1} times, the last at offset ${err.off} (${err.answer})`);
        this.say(`The rescue dropped the take at offset ${err.off} (${err.answer}): taking the image again.`);
      }
    }
  }

  // RAMLOADGO. An error answer is a Failure; no answer, or the port vanishing (the starter left the USB), is the handover.
  async go() {
    try {
      await this.console.send("RAMLOADGO");
      this.say(`Image sent, RAMLOADGO given: the ${this.starter.name} hands over to the loader.`);
      const end = this.console.clock.now() + START.GO_REPLY_S;
      for (let line = await this.console.next(end); line !== null; line = await this.console.next(end)) {
        if (/^(RAMLOADGO )?ERR/.test(line) && !STRAY.includes(line)) throw new Failure(this.starter.refusal(line));
      }
    } catch (err) { if (!(err instanceof LinkLost)) throw err; }
  }
}

// ---------------------------------------------------------------- the loader
/** The one port `find()` lists, waited for up to LOADER_WAIT_S; several are not guessed. */
async function waitLoader(find, clock) {
  const end = clock.now() + START.LOADER_WAIT_S;
  for (;;) {
    const found = await find();
    if (found.length === 1) return found[0];
    if (clock.now() >= end) {
      throw new Failure(`The loader's port (USB id ${USB.vendor.toString(16)}:${USB.product.toString(16)}) did not appear within ${START.LOADER_WAIT_S} s ` +
        `(${found.length ? `${found.length} ports found, name one with --port` : "none found"}): ${SWITCH_OFF_ON}.`);
    }
    await clock.sleep(START.LOADER_POLL_S);
  }
}

/** Open the loader's port and say HELLO; the port can show up a moment before it opens and answers, so a lost link is tried again.
 *  `host` = the host of a Session (reopen, close, now, sleep), `transport` its bytes. Returns the Hello; the port stays open. */
async function connectLoader(host, transport = host) {
  for (let attempt = 0; ; attempt++) {
    try {
      await host.reopen();
      return await new session.Session(transport, host).connect();
    } catch (err) {
      await host.close();
      if (!(err instanceof LinkLost) || attempt === TOOL.RECONNECTS) throw err;
    }
    await host.sleep(TOOL.RECONNECT_PAUSE_S);
  }
}

/** Let go of the starter's port, wait for the loader's port and say HELLO; the tail every starter shares after the image is on the scope.
 *  clock {now(), sleep(s)} in seconds; say(sentence): progress; loader {release(), find(), connect(port)}: let go of the starter's port,
 *  list the loader's ports ({path}), open one -> its Hello. */
async function reachLoader({clock, say, loader}) {
  await loader.release();
  const port = await waitLoader(loader.find, clock);
  const hello = await loader.connect(port);
  say(`The loader runs on ${port.path}: version ${hello.version}, battery ${hello.batteryMv} mV, chip id ${hex8(hello.chipId)}.`);
  return hello;
}

/** Take `image` into `starter` (a row of STARTERS), start it, wait for the loader's port and say HELLO; a Failure for every way it stops.
 *  transport {send(bytes), receive(ms)}: the open port of the starter; clock, say, loader: as reachLoader. */
async function start(image, starter, {transport, clock, say, loader}) {
  const lines = checked(image);
  say(`Taking ${image.length} bytes in ${lines.length} lines.`);
  const take = new Take(new ConsoleLines(transport, clock), starter, say);
  await take.put(lines, image.length);
  await take.go();
  return reachLoader({clock, say, loader});
}

return {START, IMAGE_HEADER, STARTERS, APP_REFUSALS, RESCUE_REFUSALS, SIGNAL_QUESTION, checked, askLink, waitLoader, connectLoader, reachLoader, start};
})(typeof module === "object" ? require("./rl_wire.js") : RLWire, typeof module === "object" ? require("./rl_session.js") : RLSession,
  typeof module === "object" ? require("./adc_start.js") : RLAdcStart);
if (typeof module === "object") module.exports = RLStart;
