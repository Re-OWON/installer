// The test of rl_start.js and rl_start_node.mjs under node: the take of a loader image over the console of the app or of the bootloader's
// rescue, on a fake console, a fake serial package and a virtual clock. Then damaged copies of rl_start.js, which the cases must notice.
// Run by rl_start_test.py, which gives the argument: the path of a JSON file with images, what ramloader_header.py says of them, and release files.
// It runs in a copy of the tool whose pin names the loader of the good release file; the bad one has a copy of its own.
// Opens no port. Exit 0 all passed, 1 not.
import assert from "node:assert/strict";
import {mkdtempSync, readFileSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import vm from "node:vm";
import RLWire from "../common/rl_wire.js";
import RLSession from "../common/rl_session.js";
import RLAdcStart from "../common/adc_start.js";
import RLStartFile from "../common/rl_start.js";
import {startCommand} from "./rl_start_node.mjs";
import {TAKE_TIMEOUT_S, makeImage, uncheckedImage, screenPoints, FakeConsole} from "../common/rl_start_fake.mjs";

const ORACLE = JSON.parse(readFileSync(process.argv[2], "utf8"));
const {EMPTY, Failure, LinkLost, concat, pack, toHex} = RLWire;
const APP_PATH = "/dev/ttyACM0", RESCUE_PATH = "/dev/ttyACM2", LOADER_PATH = "/dev/ttyACM7";
const row = (path, productId, vendorId = "5345") => ({path, vendorId, productId});

class Clock {
  t = 0;
  now() { return this.t; }
  async sleep(seconds) { this.t += seconds; }
}

const HELLO = {version: 7, batteryMv: 4000, chipId: 0x12345678};

/* Every case for one copy of rl_start.js. */
function casesOf(RLStart) {
  const {START, STARTERS, APP_REFUSALS, RESCUE_REFUSALS} = RLStart;
  const both = Object.values(STARTERS);

  // One start: {console, said, clock, hello, error, finds}. `ports` = what the list of loader ports says from `appears` s on.
  async function run(image, starter, {appears = 2, ports = [{path: LOADER_PATH}], ...faults} = {}) {
    const clock = new Clock(), said = [], fake = new FakeConsole(starter, clock, faults), got = {console: fake, said, clock, finds: 0};
    const loader = {
      release: async () => { fake.released = true; },
      find: async () => { got.finds += 1; assert.ok(fake.released, "the console is let go before the loader is looked for"); return clock.t >= appears ? ports : []; },
      connect: async (port) => { assert.equal(port, ports[0]); return HELLO; },
    };
    try { got.hello = await RLStart.start(image, starter, {transport: fake, clock, say: (text) => said.push(text), loader}); } catch (err) {
      if (!(err instanceof Failure)) throw err;
      got.error = err.message;
    }
    return got;
  }

  async function stopped(image, starter, options, ...words) {
    const got = await run(image, starter, options);
    assert.ok(got.error, "the start went on");
    for (const word of words) assert.ok(got.error.includes(word), `${JSON.stringify(word)} is not in: ${got.error}`);
    return got;
  }

  return {
    async "a good run sends the lines in order, starts and says hello"() {
      for (const starter of both) for (const whole of [false, true]) {
        const image = makeImage(), {console: fake, said, clock, hello} = await run(image, starter, {whole});
        assert.equal(hello, HELLO);
        assert.deepEqual(fake.sent.map((c) => c.split(" ").slice(0, 2).join(" ")), ["RAMLOAD 300", "RAMLOADW 0", "RAMLOADW 80", "RAMLOADW 100", "RAMLOADGO"]);
        assert.deepEqual(fake.sent.slice(1, 4).map((c) => c.split(" ")[2].length / 2), [128, 128, 44]);
        assert.deepEqual(Uint8Array.from(fake.staged), image);
        assert.deepEqual(said, ["Taking 300 bytes in 3 lines.", `Image sent, RAMLOADGO given: the ${starter.name} hands over to the loader.`,
          "The loader runs on /dev/ttyACM7: version 7, battery 4000 mV, chip id 12345678."]);       // the rescue's held answer is never shown
        assert.ok(clock.t >= 2 && clock.t < START.GO_REPLY_S + START.LOADER_WAIT_S);
      }
    },

    async "an image of full size takes 192 lines"() {
      for (const starter of both) {
        const image = makeImage(24576), {console: fake, hello} = await run(image, starter);
        assert.equal(hello, HELLO);
        assert.equal(fake.sent.length, 192 + 2);
        assert.equal(toHex(Uint8Array.from(fake.staged)), toHex(image));
      }
    },

    async "a bad image is refused before the console is touched"() {
      const bad = [[makeImage(300, 0x20000000), "links at 0x20000000"], [uncheckedImage(), "CRC is"], [makeImage(24580), "over MAX_LEN"], [EMPTY, "shorter than"]];
      for (const starter of both) for (const [image, words] of bad) {
        const {console: fake, said, clock} = await stopped(image, starter, {}, "The image is not a loader image the app takes: ", words);
        assert.deepEqual([fake.sent, said, clock.t], [[], [], 0]);
      }
    },

    async "the image check says what ramloader_header.py says"() {
      assert.deepEqual({...RLStart.IMAGE_HEADER, ...RLWire.LOADER_LIMITS}, ORACLE.header);
      assert.ok(ORACLE.images.length >= 10);
      for (const {hex, fault} of ORACLE.images) {
        let said = null;
        try { RLStart.checked(Uint8Array.from(Buffer.from(hex, "hex"))); } catch (err) { said = err.message; }
        assert.equal(said, fault === null ? null : `The image is not a loader image the app takes: ${fault}.`);
      }
    },

    async "a wrong offset ends with one sentence and RAMLOADX"() {
      for (const starter of both) {
        const {console: fake, error} = await run(makeImage(600), starter, {fault: {kind: "double", line: 1}});
        assert.equal(error, `The ${starter.name} refused the line at offset 256 (${fake.why("RAMLOADW", "offset")}): a line was lost or doubled; ` +
          (starter.name === "app" ? "RAMLOADX dropped the take, the scope restarts if the take had begun"
            : "RAMLOADX dropped the take and the rescue runs as before") + "; run start again.");
        assert.equal(fake.sent.at(-1), "RAMLOADX");
        assert.equal(fake.taking, false);
      }
    },

    async "a dropped take ends the run of the app and is taken again on the rescue"() {
      const app = await stopped(makeImage(600), STARTERS.app, {fault: {kind: "stall", line: 2}},
        "The app dropped the take at offset 256 (no line for 5 s, ERR RAMLOADW not started); RAMLOADX");
      assert.equal(app.console.sent.at(-1), "RAMLOADX");
      const {console: fake, said, hello} = await run(makeImage(600), STARTERS.rescue, {fault: {kind: "stall", line: 2}});
      assert.equal(hello, HELLO);
      assert.equal(fake.sent.filter((c) => c === "RAMLOAD 600").length, 2);
      assert.deepEqual(Uint8Array.from(fake.staged), makeImage(600));
      assert.ok(said.includes("The rescue dropped the take at offset 256 (ERR not started): taking the image again."), said.join("\n"));
      assert.ok(!fake.sent.includes("RAMLOADX"));
    },

    async "a rescue that keeps dropping the take gives up"() {
      const {console: fake} = await stopped(makeImage(), STARTERS.rescue, {fault: {kind: "dropping"}},
        "The rescue dropped the take 3 times, the last at offset 0 (ERR not started)", "run start again");
      assert.equal(fake.sent.filter((c) => c === "RAMLOAD 300").length, 3);
    },

    async "a line without an answer is a lost line"() {
      for (const starter of both) for (const whole of [false, true]) {
        const {console: fake, clock} = await stopped(makeImage(600), starter, {whole, fault: {kind: "silent", line: 1}},
          "The line at offset 128 got no answer within 3 s: it is lost", "RAMLOADX dropped the take");
        assert.equal(fake.sent.at(-1), "RAMLOADX");
        assert.ok(clock.t > START.ANSWER_S - 0.001 && clock.t < TAKE_TIMEOUT_S, `RAMLOADX goes out before the app drops the take itself: ${clock.t}`);
      }
    },

    async "the starter refusing the length is shown, with RAMLOADX"() {
      for (const starter of both) {
        const begin = starter.name === "app" ? "ERR RAMLOAD length" : "ERR length";
        const {console: fake} = await stopped(makeImage(), starter, {begin}, `The ${starter.name} did not take the image (${begin}); RAMLOADX`);
        assert.deepEqual(fake.sent, ["RAMLOAD 300", "RAMLOADX"]);
      }
    },

    async "a refused start is shown as the app says it"() {
      const refusals = [["%LOWBAT 9 RAMLOADGO 1 ce4 d48", "RAMLOADGO ERR low battery 3300 mV < 3400"], ["%LOWBAT 9 RAMLOADGO 0 0 0", "RAMLOADGO ERR battery unreadable"],
        ["%LOWBAT 0  0 0 0", "ERR battery unreadable"], ["ERR RAMLOADGO crc", "ERR RAMLOADGO crc"], ["ERR RAMLOADGO no header", "ERR RAMLOADGO no header"]];
      for (const [go, shown] of refusals) {
        const {console: fake, error, finds} = await run(makeImage(), STARTERS.app, {go});
        assert.equal(error, shown);
        assert.deepEqual([fake.sent.at(-1), fake.released, finds], ["RAMLOADGO", false, 0]);
      }
    },

    async "every refusal of the rescue is one sentence with the next step"() {
      const answers = ["ERR incomplete", "ERR header", "ERR link addr", "ERR length", "ERR entry", "ERR crc"];      // mcu/boot/src/load.rs
      assert.deepEqual(Object.keys(RESCUE_REFUSALS).sort(), [...answers].sort());
      for (const go of [...answers, "ERR unheard of"]) {
        const {error, finds} = await run(makeImage(), STARTERS.rescue, {go});
        assert.ok(error.includes(`(${go})`) && /^The [^.]*run start again\.$/.test(error), error);
        assert.equal(finds, 0);
      }
    },

    async "the console going away in the middle is one sentence"() {
      for (const starter of both) {
        const {console: fake} = await stopped(makeImage(600), starter, {fault: {kind: "gone", line: 2}},
          "The console went away at offset 256 (", starter.holds, "connect again and run start again (RAMLOADX cannot be sent).");
        assert.ok(fake.sent.at(-1).startsWith("RAMLOADW 100 ") && !fake.sent.includes("RAMLOADX"));
      }
    },

    async "a loader port that never appears ends the wait and names the way back"() {
      for (const starter of both) {
        const {clock} = await stopped(makeImage(), starter, {appears: Infinity},
          "The loader's port (USB id 5345:1236) did not appear within 20 s (none found): switch the scope off and on again");
        assert.ok(clock.t >= START.LOADER_WAIT_S && clock.t <= START.GO_REPLY_S + START.LOADER_WAIT_S + START.LOADER_POLL_S + 1, String(clock.t));
      }
    },

    async "two loader ports are not guessed"() {
      const {hello} = await stopped(makeImage(), STARTERS.app, {ports: [{path: "/dev/a"}, {path: "/dev/b"}]}, "2 ports found, name one with --port");
      assert.equal(hello, undefined);
    },

    async "a lost link to the loader is tried again, then given up"() {
      for (const [failures, kind] of [[2, LinkLost], [3, LinkLost], [1, Failure]]) {
        const calls = [], host = {
          t: 0, now() { return this.t; }, async sleep(s) { this.t += s; calls.push(`sleep ${s}`); }, loaderPin: () => ({text: "", pin: null}),
          async close() { calls.push("close"); },
          async reopen() { calls.push("open"); if (calls.filter((c) => c === "open").length <= failures) throw new kind("silent."); },
          async send(frame) { this.reply = RLWire.encode(0x81, frame[5] | frame[6] << 8, helloPayload()); },
          async receive() { const got = this.reply ?? EMPTY; this.reply = null; return got; },
        };
        const again = ["open", "close", "sleep 2"];
        if (kind === LinkLost && failures === 2) {
          assert.equal((await RLStart.connectLoader(host)).version, 7);
          assert.deepEqual(calls, [...again, ...again, "open"]);
        } else {
          await assert.rejects(RLStart.connectLoader(host), /silent/);
          assert.deepEqual(calls, kind === LinkLost ? [...again, ...again, "open", "close"] : ["open", "close"]);
        }
      }
    },

    async "the app that is busy is one sentence with the next step, though its port goes after the answer"() {
      const {console: fake, error, finds, clock} = await run(makeImage(), STARTERS.app, {go: "ERR RAMLOADGO busy"});
      assert.equal(error, APP_REFUSALS["ERR RAMLOADGO busy"]);
      assert.ok(!error.includes("ERR") && /^The [^.]*start the loader again\.$/.test(error), error);
      assert.ok(fake.leaving, "the app restarts");
      assert.deepEqual([fake.sent.at(-1), finds], ["RAMLOADGO", 0]);
      assert.ok(clock.t < 1, "a refusal is told at once");
    },

    async "the refusal of an app that first waited 10 s for its drive is still heard"() {
      const {error, finds} = await run(makeImage(), STARTERS.app, {go: "ERR RAMLOADGO busy", goAfter: 10.1});
      assert.deepEqual([error, finds], [APP_REFUSALS["ERR RAMLOADGO busy"], 0]);
    },

    async "the app that holds no take any more is shown as it says it"() {
      const {console: fake, error, finds} = await run(makeImage(), STARTERS.app, {go: "ERR RAMLOADGO not started"});
      assert.equal(error, "ERR RAMLOADGO not started");
      assert.deepEqual([fake.leaving, fake.sent.at(-1), finds], [false, "RAMLOADGO", 0]);
    },

    async "a port that is gone after a refused line still gives the refusal"() {
      const fault = {kind: "double", line: 1}, clock = new Clock(), fake = new FakeConsole(STARTERS.app, clock, {fault});
      const answer = fake.answer.bind(fake);
      fake.answer = (word, ...args) => { if (word === "RAMLOADX") fake.gone = true; return answer(word, ...args); };
      await assert.rejects(RLStart.start(makeImage(600), STARTERS.app, {transport: fake, clock, say() {}, loader: {}}),
        {message: "The app refused the line at offset 256 (ERR RAMLOADW offset): a line was lost or doubled; RAMLOADX got no answer: " +
          "the app drops the take after 5 s without a line and the scope restarts; run start again."});
    },

    async "the link to the ADC is asked line by line on its board only, and the lane pick is put back"() {
      const app = async (faults, signal = true) => {
        const clock = new Clock(), fake = new FakeConsole(STARTERS.app, clock, faults), reads = [];
        const told = await RLStart.askLink({transport: fake, clock, onRead: (seconds) => reads.push(seconds), onSignal: async () => { reads.push(fake.sent.at(-1)); return signal; }});
        return {state: told && told[0], told: told && told.filter((line) => line.includes(" -> ")), signal: told && told.find((line) => line.startsWith("Signal")), all: told, fake, clock, reads};
      };
      const regs = {5: 0x0100, 225: 5, 239: 0x1ff}, asks = (...numbers) => numbers.map((n) => `REG? ${n}`);
      const lines = ["FPGA?", "REG? 5", "NOTE?", ...asks(6, 73, 74, 225, 237, 238, 239), ...Array(40).fill(asks(225, 239)).flat(), "REG 232 0",
        ...[0, 16, 32, 48, 64, 80, 96, 112].flatMap((value) => [`REG 226 ${value}`, ...asks(233, 234, 235, 236)]), "REG 226 0", "ACQ"];
      const curves = [1, 2].map((ch) => `:DATa:WAVe:SCReen:CH${ch}?`);
      const good = await app({regs});
      assert.deepEqual(good.fake.sent, [...lines, ...curves]);
      assert.deepEqual(good.told.map((line) => line.split(" -> ")[0]), [...lines, ...curves]);
      // The state of the scope part; the user is asked for a signal only when it is up, before the curves are read.
      assert.deepEqual([good.state, good.signal], ["State of the scope part: up.", "Signal on CH1: connected, says the user."]);
      assert.deepEqual(good.told.slice(-2), [1, 2].map((ch) => `${curves[ch - 1]} -> 600 points, one signed byte each in hexadecimal, 25 for a division: ${Buffer.from(screenPoints(ch)).toString("hex")}`));
      assert.equal((await app({regs}, false)).signal, "Signal on CH1: none, says the user.");
      const unlocked = {...regs, 225: 0};
      for (const [part, registers, state] of [["starting", unlocked, "starting"], ["off", unlocked, "off"], ["starting", regs, "off"]]) {     // the last: a key closed the note
        const down = await app({regs: registers, part});
        const sent = [...lines, "NOTE?", ...(state === "off" ? ["REG 224 14"] : [])];
        assert.deepEqual([down.state, down.signal, down.fake.sent.slice(0, sent.length), down.reads], [`State of the scope part: ${state}.`, undefined, sent, state === "off" ? [20, 40] : [20]]);
        // The ADC is started and gets words only when the scope part is off.
        assert.equal(down.fake.sent.length > sent.length, state === "off");
        assert.equal(down.all.includes("The lanes were not tested: the link is not locked."), part === "off");
      }
      assert.deepEqual(good.told.slice(0, 4), ["FPGA? -> %FPGA 49 1 30e1 4 1 beef 30e1 4 match 1111 2222 1 fff", "REG? 5 -> %REG 5 100", "NOTE? -> NOTE - -", "REG? 6 -> %REG 6 0"]);
      assert.deepEqual([good.told[9], good.told.at(-4), good.reads], ["REG? 239 -> %REG ef 1ff", "REG 226 0 -> %REG e2 0", [20, "ACQ"]]);
      assert.ok(good.clock.t >= 19.5 && good.clock.t < 21, String(good.clock.t));
      for (const board of [0, 0x0300]) {
        const other = await app({regs: {5: board}});
        assert.deepEqual([other.told, other.fake.sent, other.reads], [null, ["FPGA?", "REG? 5"], []]);
      }
      for (const faults of [{mute: ["REG? 74", "REG? 235"]}, {cut: "REG? 235"}, {cut: "REG 226 112"}]) {
        const {told, fake} = await app({regs, ...faults}), missing = faults.mute ?? [faults.cut];
        assert.deepEqual(fake.sent, [...lines, ...curves]);
        assert.deepEqual([...new Set(told.filter((line) => line.endsWith("no answer")))], missing.map((line) => `${line} -> no answer`));
        assert.equal(fake.regs[226], 0);
      }
    },

    async "report.txt names the bit that arrives on each lane, and the ADC has its test pattern back"() {
      const test = async (lanes, faults = {}) => {
        const clock = new Clock(), fake = new FakeConsole(STARTERS.app, clock, {regs: {5: 0x0100, 225: 1}, part: "off", lanes, ...faults});
        const told = await RLStart.askLink({transport: fake, clock, onRead() {}, onSignal: assert.fail});
        const begin = told.findIndex((line) => line.startsWith("Test of the lanes: ")), sent = told.slice(begin).filter((line) => line.includes(" -> ")).map((line) => line.split(" -> ")[0]);
        assert.deepEqual([fake.adc.bytes, fake.regs[226], told.slice(begin).some((line) => line.startsWith("REG 224"))], [{CH1: 0x827D, CH2: 0x827D}, 0, false]);
        return {fake, sent, lines: told.slice(begin).filter((line) => /^(lane|group|The) /.test(line))};
      };
      const good = await test({}), names = Array.from({length: 16}, (_, n) => `lane ${n % 8} of group ${n < 8 ? "A" : "B"}: `);
      const groups = ["group A: sent by the half of the ADC for CH2 (0x170)", "group B: sent by the half of the ADC for CH1 (0x270)"];
      assert.deepEqual(good.lines, [...names.map((name, n) => `${name}bit ${n % 8}`), ...groups]);
      const word = (value, send) => [`REG 228 ${value}`, `REG 229 ${send}`, "REG? 225"];
      const shot = ["REG 232 0", ...[0, 16, 32, 48, 64, 80, 96, 112].flatMap((value) => [`REG 226 ${value}`, ...[233, 234, 235, 236].map((n) => `REG? ${n}`)])];
      assert.deepEqual(good.sent, [...[0xAAAA, 0xCCCC, 0xF0F0, 0x0000, 0xFFFF].flatMap((value) => [...word(value, 0x370), ...shot]),
        ...word(0x0000, 0x270), ...word(0xFFFF, 0x170), ...shot, ...word(0x827D, 0x370), "REG 226 0"]);

      const bad = await test({3: {bit: 5}, 5: {bit: 3}, 6: {inverted: true}, 9: {stuck: 0}, 10: {stuck: 1}, 12: {changes: true}, 15: {bit: 0, inverted: true}});
      const faults = {3: "bit 5, not 3", 5: "bit 3, not 5", 6: "bit 6, inverted", 9: "stuck at 0", 10: "stuck at 1", 15: "bit 0, not 7, inverted",
        12: "changes, its 32 samples are not all equal with 0xAAAA, 0xCCCC, 0xF0F0, 0x0000, 0xFFFF"};
      assert.deepEqual(bad.lines, [...names.map((name, n) => name + (faults[n] ?? `bit ${n % 8}`)), ...groups]);

      // An answer that is missing is no level, and a word that did not go out tells nothing.
      const cut = await test({}, {cut: "REG 228 61680"});
      assert.deepEqual(cut.lines, [...names.map((name) => `${name}not read`), ...groups]);
      const mute = await test({}, {mute: ["REG? 234"]});
      assert.deepEqual([mute.lines[3], mute.lines[4], mute.lines[8]], [`${names[3]}bit 3`, `${names[4]}not read`, `${names[8]}bit 0`]);

      // The link goes while the words are out: the rows of the lanes then read 0, which is no stuck lane.
      const clock = new Clock(), fake = new FakeConsole(STARTERS.app, clock, {regs: {5: 0x0100, 225: 1}, part: "off"}), send = fake.send.bind(fake);
      fake.send = (bytes) => { if (String.fromCharCode(...bytes) === "REG 228 61680\n") fake.regs[225] = 2; return send(bytes); };
      const told = await RLStart.askLink({transport: fake, clock, onRead() {}, onSignal: assert.fail});
      assert.equal(told.at(-1), "The link was lost during the test of the lanes: its readings tell nothing about them.");
      assert.ok(!told.some((line) => line.startsWith("lane ")) && fake.adc.bytes.CH1 === 0x827D);
    },

    // The fault: the report says "no lock" of an ADC that runs with another delay, or the lane test runs without the test pattern. A tester sends one report.
    async "the ADC is started with each delay, and the lane test follows a start with the best one"() {
      const sweep = async (starts, faults = {}, check) => {
        const clock = new Clock(), fake = new FakeConsole(STARTERS.app, clock, {regs: {5: 0x0100}, part: "off", starts, ...faults}), all = [];
        const told = await RLStart.askLink({transport: fake, clock, onRead() {}, onSignal: assert.fail, check: () => check?.(fake)}).catch((err) => err);
        for (let at = fake.sent.indexOf("REG 224 14"); at >= 0; at = fake.sent.indexOf("REG 224 14", at + 2)) all.push(at);
        const words = Array.isArray(told) ? told.filter((line) => /^(Delay|Good|One more|The lanes) /.test(line)) : null;
        // The delay of each start: the word to register 0x29 of the first half.
        return {fake, told, words, starts: all.map((at) => /^REG 228 (\d+)$/.exec(fake.sent[fake.sent.indexOf("REG 229 297", at) - 1])?.[1] >> 4 & 7), at: all};
      };
      const row = (n, start) => Array.from({length: 8}, (_, delay) => (delay === n ? start : "unlocked")), every = [0, 1, 2, 3, 4, 5, 6, 7];
      const no = (...delays) => delays.map((delay) => `Delay ${delay}: not good, not locked.`);

      const five = "Delay 5: good, locked; group A: all lanes in step, lane 0 changes; group B: all lanes in step, lane 0 changes.";
      const good = await sweep(row(5, "good").with(3, "locked"));
      const three = "Delay 3: not good, locked; group A: lanes 1, 4 not in step with lane 0, lane 0 changes; group B: all lanes steady.";
      assert.deepEqual(good.words, [...no(0, 1, 2), three, ...no(4), five, ...no(6, 7), "Good delays: 5. Locked, but not good: 3. Not locked: 0, 1, 2, 4, 6, 7.",
        "One more start, with delay 5, for the test of the lanes:", five]);
      assert.deepEqual(good.starts, [...every, 5]);
      assert.ok(good.told.includes("lane 7 of group B: bit 7"));
      // Each line of a start goes out as the firmware writes it, and no earlier after the one before.
      const steps = [...RLAdcStart.BOARDS[1].STEPS, null, RLAdcStart.BOARDS[1].CHECK], first = good.at[5], sent = good.fake.sent.slice(first, good.at[6]), times = good.fake.sentAt.slice(first, good.at[6]);
      assert.deepEqual(sent.filter((line) => line.startsWith("REG ")), steps.filter(Boolean).map(([register, value]) => `REG ${register} ${[value].flat().at(value.length ? 5 : 0)}`));
      assert.deepEqual(sent.slice(-5), ["REG 227 0", "REG? 225", "REG? 237", "REG? 238", "REG? 239"]);
      RLAdcStart.BOARDS[1].STEPS.forEach(([, , pause], at) => assert.ok(times[at + 1] - times[at] >= pause / 1000 - 1e-9, `the pause after line ${at} of a start`));
      assert.ok(times.at(-4) - times.at(-5) >= RLAdcStart.BOARDS[1].CHECK[2] / 1000 - 1e-9);

      const locked = await sweep(row(6, "slipped").with(4, "locked"));
      assert.deepEqual([locked.starts, locked.words[8]], [[...every, 4], "Good delays: none. Locked, but not good: 4, 6. Not locked: 0, 1, 2, 3, 5, 7."]);
      assert.ok(locked.words[6].startsWith("Delay 6: not good, locked; the crossing to the core clock slipped; group A: all lanes in step"), locked.words[6]);
      assert.ok(locked.told.some((line) => line.startsWith("Test of the lanes: ")));

      const never = await sweep(row(0, "unlocked"));
      assert.deepEqual([never.starts, never.words], [every, [...no(...every), "Good delays: none. Not locked: 0, 1, 2, 3, 4, 5, 6, 7.", "The lanes were not tested: the link is not locked."]]);
      assert.ok(!never.fake.sent.includes("REG 228 43690"));

      // A line without an answer ends its start, not the sweep.
      const cut = await sweep(row(5, "good"), {cut: "REG 228 61729"});
      assert.deepEqual([cut.starts.length, cut.starts.at(-1), cut.words[2]], [9, 5, "Delay 2: not known, the start ended at the line REG 228 61729, which the scope did not take."]);
      assert.ok(cut.words[8].endsWith(" Not known: 2."), cut.words[8]);

      // A stop in the sweep: no line after it. The start of RUN writes every row again, so nothing is put back.
      const stop = new Error("stopped"), stopped = await sweep(row(0, "good"), {}, (fake) => { if (fake.sent.includes("REG 228 61729")) throw stop; });
      assert.deepEqual([stopped.told, stopped.fake.sent.at(-1), stopped.fake.regs[226]], [stop, "REG 228 61729", 0]);
    },

    // The faults: the report of an HDS2202 says "no lock" of a good scope, as its clock chip got no words, or calls a lane good that fails in every second pad word.
    async "on the HDS2202 the clock chip gets its words as the firmware sends them, and both halves of a snapshot are read"() {
      const CLOCK = RLAdcStart.BOARDS[2].CLOCK.map(([register, value]) => `REG ${register} ${value}`), STEPS = RLAdcStart.BOARDS[2].STEPS;
      const read = async (starts, faults = {}) => {
        const clock = new Clock(), fake = new FakeConsole(STARTERS.app, clock, {regs: {5: 0x0200}, part: "off", starts, ...faults}), reads = [];
        const told = await RLStart.askLink({transport: fake, clock, onRead: (seconds) => reads.push(seconds), onSignal: assert.fail});
        const sent = told.map((line) => line.split(" -> ")[0]), begins = told.filter((line) => /^(Start with|One more)/.test(line));
        // The starts that begin with the words, each of them whole.
        const withWords = begins.filter((line) => CLOCK.every((command, n) => sent[sent.indexOf(line) + 1 + n] === command));
        assert.deepEqual([withWords, sent.filter((line) => line === CLOCK.at(-1)).length], [begins.filter((line) => line.endsWith(", with the words to the clock chip:")), 2 * withWords.length]);
        return {sent, reads, withWords, count: begins.length, words: told.filter((line) => /^(Delay|Good) /.test(line)), lanes: told.filter((line) => /^(lane|group) /.test(line))};
      };
      const all = (start) => Array(8).fill(start), steady = "good, locked; group A: all lanes in step, lane 0 changes; group B: all lanes in step, lane 0 changes.";
      const names = Array.from({length: 16}, (_, n) => `lane ${n % 8} of group ${n < 8 ? "A" : "B"}: `), first = "Start with delay 0, with the words to the clock chip:";
      const groups = ["group A: sent by the half of the ADC for CH2 (0x170)", "group B: sent by the half of the ADC for CH1 (0x270)"];

      const good = await read(all("good"));
      assert.deepEqual(good.words, [...[0, 1, 2, 3, 4, 5, 6, 7].map((delay) => `Delay ${delay}: ${steady}`), "Good delays: 0, 1, 2, 3, 4, 5, 6, 7.", `Delay 0: ${steady}`]);
      assert.deepEqual([good.withWords, good.count, good.reads], [[first], 9, [20, 55]]);
      const begin = good.sent.indexOf(first) + 1 + CLOCK.length;
      assert.deepEqual(good.sent.slice(begin, begin + STEPS.length), STEPS.map(([register, value]) => `REG ${register} ${[value].flat()[0]}`));
      assert.deepEqual(good.lanes, [...names.map((name, n) => `${name}bit ${n % 8}`), ...groups]);
      const snap = good.sent.indexOf("REG 232 0");
      assert.deepEqual(good.sent.slice(snap + 1, snap + 81).filter((line) => line.startsWith("REG ")), Array.from({length: 16}, (_, n) => `REG 226 ${8 * n}`));

      // The chip does not take its first set-up, and loses it again in the start with delay 3, which is then made once more.
      const again = await read(all("good"), {chip: {deaf: 1, loses: 3}});
      assert.deepEqual([again.words[0], again.words[1], again.words[3], again.words[8]], ["Delay 0: not good, not locked.", `Delay 1: ${steady}`,
        `Delay 3: not locked at first; after the words to the clock chip were sent again: ${steady}`, "Good delays: 1, 2, 3, 4, 5, 6, 7. Not locked: 0."]);
      assert.deepEqual([again.withWords, again.count], [[first, first.replace("0", "1"), "Start with delay 3, once more, with the words to the clock chip:"], 10]);

      const lane = await read(all("lane4"), {lanes: {4: {late: 0}}});
      assert.equal(lane.words[8], "Good delays: none. Locked, but not good: 0, 1, 2, 3, 4, 5, 6, 7.");
      assert.deepEqual(lane.lanes, [...names.map((name, n) => name + (n === 4 ? "changes, its 64 samples are not all equal with 0xF0F0, 0xFFFF" : `bit ${n % 8}`)), ...groups]);
    },

    async "a port that is gone before the refusal is read ends in the bounded wait for the loader"() {
      const {error, clock} = await run(makeImage(), STARTERS.app, {go: "ERR RAMLOADGO busy", lost: true, appears: Infinity});
      assert.ok(error.includes("did not appear within 20 s (none found): switch the scope off and on again"), error);
      assert.ok(clock.t <= START.LOADER_WAIT_S + START.LOADER_POLL_S + 1);
    },
  };
}

function helloPayload() {
  // ramloader/README.md "Commands", the reply of HELLO: protocol, version, battery, chip id, two JEDEC ids, unfinished areas, number of areas,
  // then one row per area: code, access, start, length, unit. The one row here is the bootloader, which every loader names.
  return concat(pack("BHHI", 1, 7, 4000, 0x12345678), new Uint8Array(6), pack("HB", 0, 1),
    pack("BBIII", RLWire.AREAS.boot, RLWire.ACCESS.WHOLE, 0x08000000, 24576, 2048));
}

// ---------------------------------------------------------------- the command
// startCommand over a fake serial package that lists `ports` and must not open one.
async function command(argv, ports, run = startCommand) {
  const said = [], complained = [];
  const binding = {list: async () => ports, open: async () => { throw new Error("a port is opened"); }};
  const code = await run(argv, {binding, say: (text) => said.push(text), complain: (text) => complained.push(text)});
  return {code, said: said.join("\n"), complained: complained.join("\n")};
}

const COMMAND_CASES = {
  async "the dry run tells port, lines and time and opens nothing"(files) {
    const dry = (...ports) => command(["start", files.good, "--dry"], ports);
    const app = await dry(row(APP_PATH, "1235"));
    assert.deepEqual(app, {code: 0, complained: "", said: "Image checked: 300 bytes, 3 lines of up to 128 bytes.\n" +
      "Starter: the app, port /dev/ttyACM0. Expected time: transfer about 0 s (a planning figure of 0.03 s per line, not measured), then up to 20 s for the loader's port."});
    assert.match((await dry(row(RESCUE_PATH, "1237"))).said, /Starter: the rescue, port \/dev\/ttyACM2\./);
    const refused = async (words, ...ports) => { const got = await dry(...ports); assert.equal(got.code, 1); assert.ok(got.complained.startsWith(words), got.complained); };
    await refused("No console port of the app was found: connect the scope with the app running, or name it with --console.");
    await refused("More than one console port of the app was found", row("/dev/a", "1235"), row("/dev/b", "1235"));
    await refused("More than one serial port of the rescue was found: connect one scope in rescue mode, or name the port with --console.",
      row("/dev/a", "1237"), row("/dev/b", "1237"));
    const bad = await command(["start", files.bad, "--dry"], [row(APP_PATH, "1235")], files.startBad);
    assert.ok(bad.code === 1 && bad.said === "" && bad.complained.includes("not a loader image"));
  },

  async "the port of the rescue is preferred, a named port tells its starter"(files) {
    const app = row(APP_PATH, "1235"), rescue = row(files.port, "1237"), other = [row("/dev/ttyS0"), row("/dev/x", "1237", "1209"), row("/dev/y", "1236")];
    const starterOf = async (ports, ...options) => /Starter: the (\w+), port (\S+)\. /.exec((await command(["start", files.good, "--dry", ...options], ports)).said)?.slice(1);
    assert.deepEqual(await starterOf([...other, app]), ["app", APP_PATH]);
    assert.deepEqual(await starterOf([...other, app, rescue]), ["rescue", files.port]);
    assert.deepEqual(await starterOf([app, rescue], "--console", files.port), ["rescue", files.port]);
    assert.deepEqual(await starterOf([app, rescue], "--console", files.link), ["rescue", files.link]);       // the same port by another name
    assert.deepEqual(await starterOf([app, rescue], "--console", APP_PATH), ["app", APP_PATH]);
  },

  async "the exit codes of the command line"(files) {
    const ports = [row(APP_PATH, "1235")];
    assert.equal((await command(["start", files.good, "--dry"], ports)).code, 0);
    const missing = await command(["start", files.missing, "--dry"], ports);
    assert.ok(missing.code === 1 && missing.complained.includes("cannot be read"), missing.complained);
    const bad = await command(["start", files.bad], ports, files.startBad);
    assert.ok(bad.code === 1 && bad.complained.includes("not a loader image"), bad.complained);
    for (const argv of [["start"], ["start", "a", "b"], ["--emu", "start", files.good], ["start", files.good, "--port", ""], ["start", files.good, "--console", ""],
      ["start", files.good, "--dry=1"], ["start", files.good, "--port"]]) {
      const got = await command(argv, ports);
      assert.ok(got.code === 2 && got.complained.startsWith("usage: "), `${argv}: ${got.code} ${got.complained}`);
    }
    for (const argv of [[], ["status"], ["backup", "start"], ["--port", "/dev/x", "status"]]) assert.equal((await command(argv, ports)).code, null, String(argv));
    assert.equal((await command(["--port", "/dev/x", "start", files.good, "--dry"], ports)).code, 0);
  },

  async "a console that cannot be opened is one sentence, two consoles are not guessed"(files) {
    const closed = {list: async () => [row(APP_PATH, "1235")], open: async () => { throw new Error("Permission denied"); }}, said = [];
    assert.equal(await startCommand(["start", files.good], {binding: closed, say: (text) => said.push(text), complain: (text) => said.push(text)}), 1);
    assert.deepEqual(said, ["The console of the app cannot be opened (The serial port cannot be opened (Permission denied).".replace(/\.$/, "") +
      "): connect the scope with the app running or in rescue mode, or name the port with --console."]);
    const two = await command(["start", files.good], [row("/dev/a", "1237"), row("/dev/b", "1237")]);
    assert.ok(two.code === 1 && two.complained.startsWith("More than one serial port of the rescue"), two.complained);
  },
};

// ---------------------------------------------------------------- the file as a page loads it, and damaged copies of it
const SOURCES = ["rl_wire.js", "rl_boards.js", "rl_session.js", "adc_start.js", "rl_start.js"].map((name) => readFileSync(new URL(`../common/${name}`, import.meta.url), "utf8"));

function theFileLoadsAsAPlainScript() {
  const page = vm.createContext({});
  for (const source of SOURCES) vm.runInContext(source, page);
  assert.deepEqual([...vm.runInContext("Object.keys(RLStart)", page)], Object.keys(RLStartFile));
}

// rl_start.js with every `from` replaced (each stands in it once), as a script without module.
function damaged(...changes) {
  let source = SOURCES.at(-1);
  for (const [from, to] of changes) {
    assert.equal(source.split(from).length, 2, `once in rl_start.js: ${from}`);
    source = source.replace(from, () => to);
  }
  return new Function("RLWire", "RLSession", "RLAdcStart", "module", `${source}\nreturn RLStart;`)(RLWire, RLSession, RLAdcStart, undefined);
}

// name -> [the case that must fail, the changes]
const HDS2202_CASE = "on the HDS2202 the clock chip gets its words as the firmware sends them, and both halves of a snapshot are read";
const MUTANTS = {
  "the words to the clock chip are left out": [HDS2202_CASE, [["...(setUp ? board.CLOCK : []), ", ""]]],
  "the later half of a snapshot is never read": [HDS2202_CASE, [["2: {PICK_STEP: 8,", "2: {PICK_STEP: 16,"]]],
  "RAMLOADX is left out after a lost line": ["a line without an answer is a lost line",
    [["if (answer === null) await this.stop(`The line at offset ${off} got no answer within ${START.ANSWER_S} s: it is lost`);",
      "if (answer === null) throw new Failure(`The line at offset ${off} got no answer within ${START.ANSWER_S} s: it is lost; run start again.`);"]]],
  "the take is begun once too often": ["a rescue that keeps dropping the take gives up", [["if (attempt === START.RESTARTS)", "if (attempt === START.RESTARTS + 1)"]]],
  "the image is checked after the first line": ["a bad image is refused before the console is touched",
    [["if (fault !== null) throw", "if (fault !== null && late) throw"], ["function checked(image) {", "function checked(image, late = false) {"],
      ["for (const line of lines) await this.write(line);", "for (const line of lines) { await this.write(line); checked(concat(...lines.map((l) => l.chunk)), true); }"]]],
};

async function failuresOf(cases, ...args) {
  const failed = new Map();
  for (const [name, fn] of Object.entries(cases)) try { await fn(...args); } catch (err) { failed.set(name, err); }
  return failed;
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), "rl_start_test.")), file = (name) => join(dir, name);
  const {good, bad, toolOfBad} = ORACLE.files, {startCommand: startBad} = await import(toolOfBad);
  const files = {good, bad, startBad, missing: file("nothing"), port: file("port"), link: file("link")};
  writeFileSync(files.port, ""); symlinkSync(files.port, files.link);
  const core = casesOf(RLStartFile), all = {...core, ...COMMAND_CASES, "rl_start.js loads as a plain script of a page": theFileLoadsAsAPlainScript};
  const failed = await failuresOf(all, files);
  for (const name of Object.keys(all)) console.log(failed.has(name) ? `FAIL ${name}\n${failed.get(name).stack}` : `ok   ${name}`);
  let missed = 0;
  assert.equal((await failuresOf(casesOf(damaged()))).size, 0, "the undamaged copy passes");
  for (const [name, [caught, changes]] of Object.entries(MUTANTS)) {
    const by = [...(await failuresOf(casesOf(damaged(...changes)))).keys()];
    if (!by.includes(caught)) missed += 1;
    console.log(`${by.includes(caught) ? "ok  " : "FAIL"} damaged copy: ${name}: noticed by ${by.join("; ") || "no case"}`);
  }
  console.log(`rl_start_test.mjs: ${Object.keys(all).length - failed.size} of ${Object.keys(all).length} cases passed, ${missed} damaged copies not noticed`);
  return failed.size || missed ? 1 : 0;
}

process.exitCode = await main();
