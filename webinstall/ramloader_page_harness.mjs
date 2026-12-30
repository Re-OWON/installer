// What the cases of the page tests share: the page's own core (the files its script tags name) on the engine of the loader (ramloader-host, a unit
// of ramloader/host/engine_unit.mjs) through the fakes of ramloader_page_rig.mjs, a page connected to a unit, and the run of the cases.
// ramloader_page_test.py gives the arguments: HTML path, oracle JSON path, path of ramloader-host, a directory for its chip files. Opens no port.
import {fork} from "node:child_process";
import {readFileSync, writeSync} from "node:fs";
import {createRequire} from "node:module";
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import {makeHarness, bootBlob, RELEASE, releasePin, sha256} from "./ramloader_page_rig.mjs";
export {fileOf, sha256, RELEASE, LOADER, loaderPackageOf} from "./ramloader_page_rig.mjs";

const [htmlPath, oraclePath, program, chipDir] = process.argv.slice(2);
export const ORACLE = JSON.parse(readFileSync(oraclePath, "utf8"));
export const html = readFileSync(htmlPath, "utf8");
// The page loads the core from these files, in this order, and holds the drawing and its pin line itself; the test runs the same files.
const CORE_FILES = ["common/rl_wire.js", "common/rl_session.js", "common/rl_restore.js", "common/rl_rescue.js", "common/rl_report.js", "common/adc_start.js",
  "common/rl_start.js", "common/stock_v8_8_2.js", "stock_web_transport.js", "common/rl_stock.js", "rl_page_start.js", "rl_page_port.js", "rl_page_unit.js",
  "rl_page_words.js", "rl_page_rescue.js", "rl_page_release.js", "rl_page_state.js"];
assert.deepEqual([...html.matchAll(/<script(?: src="(.*?)")?>/g)].map((m) => m[1]), [...CORE_FILES, undefined]);
export const PAGE_PIN = /^const LOADER_PIN = '(.*)';$/m.exec(html)[1];       // the pin of the image of ramloader-host (page_for_the_program)
assert.match(html, /new RL\.Controller\(\{[^}]*\bpin: LOADER_PIN\b/, "the page gives its pin to the Controller");

// the unit with the engine of the loader, the virtual clock, the fake navigator.serial and the fake folder: ramloader_page_rig.mjs (shared with the shots)
export const {releaseBytes, releaseFile, originalUnit, unit, DirectPort, MemDir, Rig, newUnit} = makeHarness({RL, ORACLE, program, dir: chipDir});

// The sizes of the unit as its HELLO gives them: the asserts below take them from here.
await newUnit();
export const {DRIVE, SLOT_A, GAP, SLOT_B} = await (async () => {
  const port = new DirectPort(), session = new RL.Session(port.transport, port, () => {}, () => "");
  await session.connect();
  const length = (name) => session.hello.row(name).length;
  return {DRIVE: length("drive"), SLOT_A: length("fpga_a"), GAP: length("gap"), SLOT_B: length("fpga_b")};
})();

// ---------------------------------------------------------------- helpers
export const COMMAND_WORDS = /\b(HELLO|READ|CHECK|WRITE|BOOT|COMMIT|STATUS|RESET|OFF|PROOF)\b|\bCRC\b(?!-)|--|\bunfreeze\b|run the command/;
// A sentence for the user: one line, ends with a full stop, no frame name, no command line word.
export function plain(text) {
  assert.ok(typeof text === "string" && text.length > 0, "an empty sentence");
  assert.ok(!text.includes("\n") && text.endsWith("."), `not one plain sentence: ${text}`);
  assert.ok(!COMMAND_WORDS.test(text) && !text.includes("%"), `a frame name or command line word in: ${text}`);
  return text;
}

export async function raises(Kind, fn, ...words) {
  try { await fn(); } catch (err) {
    assert.ok(err instanceof Kind, `expected ${Kind.name}, got ${err && err.constructor.name}: ${err && err.message}`);
    plain(err.message);
    for (const word of words) assert.ok(err.message.includes(word), `${JSON.stringify(word)} is not in: ${err.message}`);
    return err;
  }
  assert.fail(`no ${Kind.name}`);
}

export const DATE = () => "2026-12-26T00:00:00+00:00";
export const sessionOn = async (port = new DirectPort(), progress = () => {}) => { const s = new RL.Session(port.transport, port, progress, DATE); await s.connect(); return s; };

// A session that has taken a backup of its unit into `dir` and shown it to the loader as proof (what the page does before a write).
export async function provenSession(port = new DirectPort(), dir = new MemDir(), progress = () => {}) {
  const session = await sessionOn(port, progress);
  const store = new RL.FolderStore(dir);
  const record = await session.backup(store);
  await session.prove(await RL.verifyBackup(await store.readAll(), session.hello, "the folder", record.files));
  return {session, port, dir, record};
}
export const fresh = async () => { await unit.call({op: "new"}); return new DirectPort(); };
export const crcHex = (bytes) => RL.hex8(RL.crc32(bytes));

// ---- changed copies of the page's state file
const SOURCE = readFileSync(new URL("rl_page_state.js", import.meta.url), "utf8"), requireHere = createRequire(import.meta.url);

// rl_page_state.js with `from` (it stands in it once) replaced, loaded on the same rl_wire.js, rl_session.js and rl_restore.js.
export function changedCore(from, to) {
  assert.equal(SOURCE.split(from).length, 2, `once in rl_page_state.js: ${from}`);
  const module = {exports: null};
  new Function("module", "require", SOURCE.replace(from, () => to))(module, requireHere);
  return module.exports;
}

// ---- OWON's update file
// The module of `path` with `from` replaced by `to`, and with the modules of `changed` {name in its require: module} in place of its own.
function loadWith(path, changed, [from, to] = ["", ""]) {
  const module = {exports: null}, url = new URL(path, import.meta.url), requireThere = createRequire(url);
  new Function("module", "require", readFileSync(url, "utf8").replace(from, to))(module, (name) => changed[name] || requireThere(name));
  return module.exports;
}

/* OWON's file is not in the repository: `good` is an update file in the same layout with the made-up `app` and the tag of an HDS307S, `other` differs in one byte of
   the app, `foreign` in the tag alone, `core` is the page's core with the pin of that app in place of OWON's. */
export function owonCore(app) {
  const KEY = [0x94, 0x94, 0x90, 0xA1, 0x91, 0x89, 0x91, 0x92], plain = new Uint8Array(0xC8 + 40 + app.length), fields = new DataView(plain.buffer);
  [[0x20, 0, 0xC8, 40], [0x60, 1, 0xC8 + 40, app.length]].forEach(([at, ...row]) => row.forEach((value, i) => fields.setUint32(at + 4 * i, value, true)));
  plain.set(app, 0xC8 + 40);
  const fileFor = (tag) => { plain.set(new TextEncoder().encode(`${tag}\0`), 0xA0); return plain.map((byte, i) => byte + KEY[i % 8]); };
  const foreign = fileFor("HDS242_1"), good = fileFor("HDS272SE_1"), other = good.slice();
  other[other.length - 1] ^= 1;
  const wayBack = loadWith("../common/rl_restore.js", {}, [requireHere("../common/rl_restore.js").OWON_APP_SHA256, sha256(app)]);
  const {updateFileText} = loadWith("../common/rl_stock.js", {"./rl_restore.js": wayBack});
  const core = loadWith("./rl_page_state.js", {"../common/rl_restore.js": wayBack, "./rl_page_start.js": {...requireHere("./rl_page_start.js"), updateFileText}});
  return {core, good, other, foreign};
}

// ---------------------------------------------------------------- the cases
const CASES = [];
export const test = (name, fn) => CASES.push([name, fn]);
export const same = assert.deepEqual;

// ---- the Web Serial adapter over the fake navigator.serial (DONE 1)
export async function webPort(rig) {
  const port = new RL.WebSerialPort(rig.serial, rig.clock, PAGE_PIN);
  await port.choose();
  await rig.run(port.open());
  return port;
}

export async function webSession(rig, progress = () => {}) {
  const port = await webPort(rig);
  const session = new RL.Session(port.transport, port, progress, DATE);
  await rig.run(session.connect());
  return {port, session};
}

export const UNIT64K = 65536;
export const PIECE = RL.WIRE.PIECE_BYTES;
export const bytesOf = (area, offset, length) => unit.query("bytes", {area, offset, length});

// ---- the update file and a whole update 
export const UPP_GOOD = () => releaseBytes();

// ---- the same over WebSerialPort and the Rig: streams, timers and the clock of the page's adapter
export async function webProven(rig, progress = () => {}) {
  const {port, session} = await webSession(rig, progress);
  const dir = new MemDir(), store = new RL.FolderStore(dir);
  const record = await rig.run(session.backup(store));
  const crc = await RL.verifyBackup(await store.readAll(), session.hello, "the folder", record.files);
  await rig.run(session.prove(crc));
  return {port, session, dir};
}

// ---- the Controller over the Rig (WebSerialPort, streams, virtual clock) against the engine
export const unreadable = (name) => ({name, arrayBuffer: async () => { throw new DOMException("The requested file could not be read.", "NotReadableError"); }});

export const RELEASE_PIN = releasePin(PAGE_PIN);
/* The release file is chosen and of its app and its FPGA images only `area` and those left before are still to write: the state behind an
   install that stopped when the others were written. For the cases that look at the writing of one part. */
export async function choosePart(c, area, bytes) {
  const left = {};
  for (const name of ["app", "fpga_b", "fpga_a"]) if (c.state.files[name]) left[name] = RL.sourceBytes(RELEASE, c.sources[name].blob, name).data;
  left[area] = bytes;
  const {fpga_b: restore, ...parts} = left;
  const result = await c.chooseRelease(releaseFile(restore ? {...parts, restore} : parts));
  if (!result.ok) return result;
  for (const name of RL.RELEASE_AREAS) if (!left[name]) c.dropFile(name);
  c.set({files: {...c.state.files}});
  c.judge();
  return result;
}
// The server of the page with a release, `upps` = {board: the bytes of its file}: `get` answers like fetch, `files` may be changed (null: error 404), `asked` = the addresses.
export function releaseServer(upps) {
  const rows = Object.entries(upps).map(([board, upp]) => ({name: RL.RELEASE_FILES[board], board, length: upp.length, sha256: sha256(upp)}));
  const manifest = {version: "1.2.3", app_build: "1.2.3+0123456789", files: rows}, named = rows.map(({name, board}) => [name, upps[board]]);
  const server = {asked: [], files: {...Object.fromEntries(named), "manifest.json": new TextEncoder().encode(JSON.stringify(manifest))}};
  server.get = async (url, {cache}) => {
    assert.equal(cache, "no-store", "no old copy out of the cache of the browser");
    server.asked.push(url);
    const file = server.files[url.replace("/firmware/", "")];
    return new Response(file, {status: file ? 200 : 404});
  };
  return server;
}
// The release file with these parts is chosen and the risk of its bootloader confirmed.
export async function chooseToInstall(c, parts) {
  ok(await c.chooseRelease(releaseFile(parts)));
  ok(c.setBootConfirmed(true));
}
// `core`: the page's core, or a changed copy of it that a case must notice.
export function controllerOn(rig, options = {}, core = RL) {
  const downloads = [], watch = {warnings: new Set(), commit: [], busy: new Set()};
  const c = new core.Controller({serial: rig.serial, clock: rig.clock, folderSupported: true, download: (name, data) => downloads.push([name, data]),
    date: DATE, pin: RELEASE_PIN, onChange: (s) => {
      const warning = core.leaveWarning(s);
      if (warning) watch.warnings.add(warning);
      if (s.busy) watch.busy.add(s.busy);
      if (watch.commit[watch.commit.length - 1] !== s.afterCommit) watch.commit.push(s.afterCommit);
    }, ...options});
  return Object.assign(c, {downloads, watch});
}

export const ok = (result) => { assert.equal(result.ok, true, `expected ok: ${result.text}`); return result; };
export const blockedWith = (result, ...words) => {
  assert.deepEqual([result.ok, result.blocked], [false, true]);
  plain(result.text);
  for (const word of words) assert.ok(result.text.includes(word), `${word} is not in: ${result.text}`);
};

// A page connected to a fresh unit.
export async function connectedPage(options = {}) {
  const rig = await newUnit(), c = controllerOn(rig, options);
  ok(await rig.run(c.connect()));
  return {rig, c};
}

// ... and with its backup taken into a folder, read back, shown to the loader.
export async function provenPage(options = {}) {
  const {rig, c} = await connectedPage(options), dir = new MemDir();
  ok(await rig.run(c.backupFolder(dir)));
  assert.equal(c.state.backup, "proven");
  return {rig, c, dir};
}

// What the unit was asked: the counts of every kind of request, and the bytes sent over the port.
export const asked = async (rig) => ({executed: await unit.query("executed"), sent: rig.written.length, programmed: await unit.query("programmed")});

// ... with a release file chosen that has this bootloader, and its risk confirmed: Install is the next step.
export async function bootPage(size, seed) {
  const page = await provenPage(), image = bootBlob(size, seed);
  await chooseToInstall(page.c, {boot: image});
  return {...page, image};
}

export const kindsSent = (rig) => rig.written.map((frame) => RL.KIND_NAMES[frame[4]]);


// ---- sentences that more than one file of cases compares
export const RESTARTED = "The scope restarted and runs the Re:OWON firmware. You can unplug it.";
export const NEW_IMAGE = "The scope restarts and loads the new FPGA image itself. If the screen stays dark or still shows RESTORE MODE, switch the scope off and on.";
export const SWITCHED_OFF = "The scope has switched itself off. Press the power key: the new FPGA image is loaded only at power-on.";
export const NO_ANSWER = "The link to the scope ended before its last answer. If the scope does not show its normal picture, switch it off and on.";
export const RESTORE_HINT = "If the screen still shows RESTORE MODE, switch the scope off and on.";
export const NO_FIRMWARE = "The scope has the Re:OWON bootloader but no complete firmware: the scope may be switched off (it then starts the Re:OWON bootloader, " +
  "which finds no app and waits in rescue mode).";
export const REST_LEFT = "Take a new backup into another folder, then press Install: the rest is written.";

// ---------------------------------------------------------------- run
const CASE_SECONDS = 60;            // about ten times the slowest case; a run with one case that hangs still ends within NODE_SECONDS of ramloader_page_test.py
const WORKERS = 4;                  // each is a node process and its engine, which take turns: about one processor
const say = (text) => writeSync(1, text);
const secondsSince = (t0) => ((performance.now() - t0) / 1000).toFixed(2);

/* A worker: the same test file in a process of its own, on chip files of its own. It runs the case whose index it is sent and sends the error
   or null. The unit is off before each case, so a case that does not begin with a new one fails and none depends on the case before it.
   The worker ends when it is sent null, and at once when the run that gives it the cases is gone. */
function serveCases() {
  process.on("disconnect", () => process.exit(1));
  process.on("message", async (index) => {
    if (index === null) process.exit(0);
    let error = null;
    try { await CASES[index][1](); } catch (err) { error = String(err && err.stack || err); }
    await unit.close();
    process.send({error});
  });
}

/* The cases `chosen` (indices of CASES), given to the workers one by one. The verdicts are said in the order of the files, each when all before
   it are known. A worker whose case does not end in CASE_SECONDS is killed, because its unit is still in the hands of the case; the cases
   after it get a new worker. */
class CaseRun {
  constructor(chosen) {
    this.chosen = chosen; this.verdicts = []; this.given = this.said = this.failures = this.hired = 0; this.workers = new Set();
    for (let i = 0; i < Math.min(WORKERS, chosen.length); i++) this.hire();
  }

  hire() {
    const [html, oracle, engine, chips, ...rest] = process.argv.slice(2);
    const worker = {process: fork(process.argv[1], [html, oracle, engine, `${chips}_${++this.hired}`, ...rest]), at: null, late: false};
    this.workers.add(worker);
    worker.process.on("message", ({error}) => { this.judge(worker, error); this.give(worker); });
    worker.process.on("exit", (code, signal) => this.left(worker, signal ?? `exit code ${code}`));
    this.give(worker);
  }

  // The next case for the worker (`at` in `chosen`), or null: its end.
  give(worker) {
    worker.at = this.given < this.chosen.length ? this.given++ : null;
    worker.since = performance.now();
    clearTimeout(worker.timer);
    worker.timer = setTimeout(() => { worker.late = true; worker.process.kill("SIGKILL"); }, CASE_SECONDS * 1000);
    worker.process.send(worker.at === null ? null : this.chosen[worker.at], () => {});       // to a worker that is gone: its exit is told
  }

  left(worker, how) {
    clearTimeout(worker.timer);
    this.workers.delete(worker);
    const why = worker.late ? `no end after ${CASE_SECONDS} s` : `its process ended: ${how}`;
    if (worker.at !== null) this.judge(worker, why);
    else if (how !== "exit code 0") { this.failures++; say(`FAIL a worker without a case: ${why}\n`); }
    if (this.given < this.chosen.length) this.hire();
    else if (!this.workers.size) this.end();
  }

  judge({at, since}, error) {
    const name = (i) => CASES[this.chosen[i]][0];
    this.verdicts[at] = error === null ? `ok ${secondsSince(since)} s` : `FAIL\n${error}\nFAIL ${name(at)}`;
    if (error !== null) this.failures++;
    for (; this.verdicts[this.said]; this.said++) say(`${name(this.said)} ... ${this.verdicts[this.said]}\n`);
  }

  // Stopped from outside: the cases in the hands of the workers have failed. Every case given has a verdict then, so all of them are said.
  stop() {
    for (const worker of this.workers) {
      worker.process.removeAllListeners("exit");
      worker.process.kill("SIGKILL");
      if (worker.at !== null) this.judge(worker, "stopped before its end");
    }
    this.end();
  }

  end() {
    const all = this.said === this.chosen.length && this.said > 0;
    say(`ramloader_page_test: ${this.said - this.failures} of ${this.chosen.length} cases passed (${CASES.length} in the files) in ${secondsSince(0)} s\n`);
    process.exit(all && !this.failures ? 0 : 1);
  }
}

/* Runs the cases of the test file that calls it (RL_PAGE_CASE = a part of the names), WORKERS at a time, and ends the process with 1 when one
   failed or none ran. SIGTERM ends the run early and names the cases that had not ended. */
export async function runCases() {
  await unit.close();
  if (process.send) { serveCases(); return; }
  const run = new CaseRun([...CASES.keys()].filter((index) => CASES[index][0].includes(process.env.RL_PAGE_CASE || "")));
  if (!run.chosen.length) run.end();
  process.on("SIGTERM", () => run.stop());
}
