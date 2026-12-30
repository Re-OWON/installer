// Cases of the page tests: card 4, the way back to the original firmware. The first install and every step after it are actions of the
// page's Controller on the engine of the loader; the chip files of the unit are compared with their start. Then changed copies of
// rl_page_state.js, which a named case must notice. Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {join} from "node:path";
import RL from "./rl_page_state.js";
import RLRestore from "../common/rl_restore.js";
import RLSession from "../common/rl_session.js";
import RLStart from "../common/rl_start.js";
import {blob, fpgaBlob, hds2102Of, hex, setOriginalImage, tagField} from "./ramloader_page_rig.mjs";
import {SLOT_A, bytesOf, unit, newUnit, originalUnit, MemDir, controllerOn, fileOf, ok, test, same, kindsSent,
  bootPage, chooseToInstall, releaseFile, RELEASE_PIN, changedCore, owonCore, loaderPackageOf} from "./ramloader_page_harness.mjs";

const {STARTERS} = RLStart;
const CHIPS = ["internal.bin", "option.bin", "drive.bin", "fpga.bin"];
const RECORD = {at: RLRestore.ORIGINAL.recordAt, end: RLRestore.ORIGINAL.recordAt + RLRestore.ORIGINAL.recordBytes};

const BUTTON = "Write the original firmware";
const AGAIN = `take a new backup into another folder, then press ${BUTTON}.`;
const NOT_FINISHED = "The way back is not finished.", KEEP_ON = "The way back is not finished: do not switch the scope off.";
const LINK_LOST = "The link to the scope is lost: check the cable and connect again.";
// A cut in the bootloader: the step, and the step once a Connect got no answer.
const LOADER_AGAIN = "Check the cable, wait a minute, then press Connect and choose the scope again. If the PC shows no port of the scope, " +
  'see "When something is cut" in INSTALL.md.';
const STILL_SILENT = "The loader still does not answer. Unplug the USB cable, plug it in again and press Connect. If that fails too, the loader has " +
  "stopped: hold the power key for two seconds to switch the scope off, switch it on, then press Connect and write the original firmware again. " +
  'If the screen then stays dark and the PC shows no port, see "When something is cut" in INSTALL.md.';
const NOT_READ = "The state of the scope was not read: do not switch it off.";
// A cut before the bootloader: the step, the row "now" and the leave warning.
const BOOT_UNCHANGED = {
  step: "The way back is not finished. The bootloader was not changed. Check the cable, then press Connect and choose the scope again; if the loader " +
    "does not answer, switch the scope off and on and start the loader again.",
  now: "The state of the scope was not read; the bootloader was not changed.",
  warning: "The page does not know what the scope holds until the loader answers again. The bootloader was not changed, so the scope may be switched " +
    "off; its firmware may then not start.",
  heading: "The firmware on the scope is not complete.",
};
// The leave warning of a way back that was cut, until the state is read again, and its heading.
const HALF_WRITTEN = "The page does not know what the scope holds until the loader answers again. The bootloader may be half written, and a scope that is " +
  "switched off now may then not start. Keep it on USB power and leave this page open.";
const STAY_ON = "Do not switch the scope off.";
const NEXT = {
  app: "The scope runs the Re:OWON firmware. Choose the release file for your model, then press Start the loader.",
  rescue: "The scope is in rescue mode. Choose the release file for your model, then press Start the loader.",
  started: "The loader runs. Press Connect once more and choose the scope again: it is a new port now.",
  backup: `Take a new backup into another folder, then press ${BUTTON}: the rest is written.`,
  confirm: `Confirm the risk of writing the bootloader, then press ${BUTTON}.`,
  press: `Press ${BUTTON}: the rest is written.`,
};
const WRITTEN = "The original firmware is written and the loader confirmed all three parts. Switch the scope off and on: it starts " +
  "the original firmware.";
const ORIGINAL_FIRMWARE = "This scope has the original firmware. The first install writes the bootloader and the firmware together.";
const TOO_LOW = "The battery is too low to write flash: leave the scope on the charger, then start the step again.";
const CHARGE = "The battery was too low to write flash: leave the scope connected until it is charged.";
const NOTHING_WRITTEN = "Nothing was written to the flash.";

const chips = () => Object.fromEntries(CHIPS.map((name) => [name, readFileSync(join(unit.dir, name))]));
const folder = (name) => Object.assign(new MemDir(), {name});
const writes = (rig) => kindsSent(rig).filter((kind) => kind === "WRITE").length;

// The chip files equal `start`, but for the 16 bytes of the record, which stay erased.
function equalsStart(start) {
  const now = chips(), record = now["internal.bin"].subarray(RECORD.at, RECORD.end);
  assert.ok(record.every((byte) => byte === 0xFF), "the record is erased");
  start["internal.bin"].copy(now["internal.bin"], RECORD.at, RECORD.at, RECORD.end);
  for (const name of CHIPS) assert.ok(now[name].equals(start[name]), `${name} differs from the start`);
}

// The page on `rig`, with the pin of the loader of releaseFile(). `seen`: every banner and leave warning it showed; `atProgress(progress)`
// runs at each change while it is set.
function pageOn(rig, core) {
  const seen = {banners: new Set(), warnings: new Set()};
  const c = controllerOn(rig, {pin: RELEASE_PIN, onChange: (s) => {
    const warning = core.leaveWarning(s);
    if (warning) seen.warnings.add(warning);
    seen.banners.add(core.nextStep(s).text);
    if (c.atProgress) c.atProgress(s.progress);
  }}, core);
  return Object.assign(c, {core, seen, atProgress: null});
}
const banner = (c) => c.core.nextStep(c.state).text;

// The scope was switched off and on and runs `starter`: Connect, the release file, Start the loader; with `known` false the browser does
// not list the loader's port, so a second Connect follows. The banners on the way.
async function loaderAgain(rig, c, starter, known = true) {
  await unit.call({op: "restart"});
  rig.serial.replug(); rig.startsFrom(starter); rig.serial.known = known;
  ok(await rig.run(c.connect()));
  const banners = [banner(c)];
  if (!c.state.release) ok(await c.chooseRelease(releaseFile()));
  ok(await rig.run(c.startLoader()));
  if (!known) { banners.push(banner(c)); ok(await rig.run(c.connect())); }
  assert.equal(c.state.link, "connected");
  return banners;
}

// The first install by the page on a unit with the original firmware, its backup in the folder `original`; the unit restarts at the end.
async function firstInstall(core, change) {
  const rig = await originalUnit(change), start = chips(), c = pageOn(rig, core), original = folder("before-the-install");
  ok(await rig.run(c.connect()));
  assert.equal(c.state.message, change ? "The loader runs from the scope's flash. Make the backup." : ORIGINAL_FIRMWARE);
  ok(await rig.run(c.backupFolder(original)));
  await chooseToInstall(c);
  ok(await rig.run(c.install()));
  assert.equal(c.state.link, "none");
  const installed = chips();
  installed["fpga.bin"].copy(start["fpga.bin"], SLOT_A, SLOT_A);         // the way back leaves slot B and its jump record as the install wrote them
  return {rig, c, start, original, installed};
}

// One first install for the cases that begin behind it: {start, original, installed}, the chip files before and after it.
let firstInstalled = null;
const installedOnce = () => (firstInstalled ??= firstInstall(RL));

// A new visit of the page on a unit that had the first install, its loader running: connected, the original backup chosen.
async function installedPage(core = RL) {
  const {start, original, installed} = await installedOnce(), ours = unit.chips;
  unit.chips = installed;
  const rig = await newUnit().finally(() => { unit.chips = ours; }), c = pageOn(rig, core);
  ok(await rig.run(c.connect()));
  assert.equal(c.state.unit.layout, "ours");
  ok(await rig.run(c.chooseOriginalFolder(original)));
  return {rig, c, start, original, installed};
}

// ... with a new backup in `present` and the risk confirmed: the button is free.
async function readyPage(core = RL) {
  const page = await installedPage(core), present = folder("now");
  ok(await page.rig.run(page.c.backupFolder(present)));
  ok(page.c.setRestoreConfirmed(true));
  assert.equal(page.c.core.blockedBy(page.c.state, "restore"), null);
  return {...page, present};
}

// A new backup into another folder, the confirmation, the press: the banner before each.
async function backupConfirmPress(rig, c, prefix) {
  assert.equal(banner(c), `${prefix} ${NEXT.backup}`);
  ok(await rig.run(c.backupFolder(folder("after-the-cut"))));
  assert.equal(banner(c), `${prefix} ${NEXT.confirm}`);
  ok(c.setRestoreConfirmed(true));
  assert.equal(banner(c), `${prefix} ${NEXT.press}`);
  ok(await rig.run(c.restoreOriginal()));
}

function endedAt(c, start) {
  equalsStart(start);
  assert.deepEqual([banner(c), c.state.backup, c.state.restore.begun, c.core.leaveWarning(c.state), c.state.error], [WRITTEN, "stale", false, null, null]);
}

// ---- the plain way back
const CASES = {};

// ---- a cut in each stream
// The link goes down in the WRITE of `area` behind the piece at `offset`, and the port does not come back.
const cutBehind = (area, offset) => (progress) => {
  if (!progress || progress.what !== "check" || progress.area !== area || progress.done !== progress.total) return;
  unit.fault("cut_in_write", {offset});
  unit.fault("reopen_fails", {value: true});
};

const STATE = {
  fpga_a: "With nothing of the original firmware in the flash, FPGA slot A unfinished: the scope may be switched off (it then starts the Re:OWON firmware, without an image in FPGA " +
    `slot A), but it is not restored yet; ${AGAIN}`,
  app: "With FPGA slot A of the original firmware in the flash, the app unfinished: the scope may be switched off (it then starts the Re:OWON bootloader, which " +
    `finds no app and waits in rescue mode), but it is not restored yet; ${AGAIN}`,
  boot: "With FPGA slot A and the app of the original firmware in the flash, the bootloader unfinished: do not switch the scope off, it may not start " +
    `again; leave it on USB power, ${AGAIN}`,
};
const LABEL = {fpga_a: "FPGA slot A", app: "the app", boot: "the bootloader"};
// The sentence of the lost link, by the area and the offset of the cut: [bytes that were sent, bytes of the stream].
const SENT = {"fpga_a 0x12000": [75300, 786432], "app 0x3000": [14056, 460784], "boot 0x2000": [10040, 51200], "boot 0xc000": [50200, 51200]};
const lostText = (area, offset) => {
  const [at, total] = SENT[`${area} 0x${offset.toString(16)}`];
  return `The link to the loader was lost while writing ${LABEL[area]} at ${at} of ${total} bytes.`;
};

// The step, the leave warning with its heading and the error panel, as one text.
const shownOf = (c) => [banner(c), c.core.leaveHeading(c.state), c.core.leaveWarning(c.state), ...Object.values(c.state.error)].join(" ");

// A ready page whose way back was cut in `area`: the banner, the three fields of the panel, the leave warning and the row Unfinished. With the link
// down nothing is known of the scope: behind the first write of the bootloader all of them say to keep it on, before it none does. `prefix`: how the banner begins when the state was read again.
async function cutPage(area, offset, core = RL) {
  const page = await readyPage(core), {rig, c} = page, prefix = area === "boot" ? KEEP_ON : NOT_FINISHED;
  c.atProgress = cutBehind(area, offset);
  const result = await rig.run(c.restoreOriginal());
  c.atProgress = null;
  assert.equal(result.ok, false);
  const inBoot = area === "boot", lost = inBoot ? {step: `${KEEP_ON} ${LOADER_AGAIN}`, now: NOT_READ, warning: HALF_WRITTEN, heading: STAY_ON} : BOOT_UNCHANGED;
  same(c.state.error, {text: lostText(area, offset), now: lost.now, todo: lost.step});
  assert.equal(result.text, c.state.error.text);
  same([banner(c), c.core.leaveWarning(c.state), c.core.leaveHeading(c.state)], [lost.step, lost.warning, lost.heading]);
  if (!inBoot) assert.doesNotMatch(shownOf(c), /do not switch (the scope|it) off/i);
  assert.notEqual(c.core.leaveWarning(c.state), c.state.error.now);
  assert.equal(c.core.unfinishedText(c.state), "not read");
  same([c.state.restore.original, c.state.restore.confirmed, c.state.backup, c.state.link], [{name: "before-the-install"}, false, "none", "lost"]);
  same(await c.restoreOriginal(), {ok: false, blocked: true, text: LINK_LOST});
  return {...page, prefix};
}

CASES["restore: a cut in FPGA slot A behind 0x12000: the scope starts our firmware, the loader again, a new backup, the press: equal to the start"] = async (core) => {
  const {rig, c, start, prefix} = await cutPage("fpga_a", 0x12000, core);
  same(await loaderAgain(rig, c, STARTERS.app), [`${NOT_FINISHED} ${NEXT.app}`]);
  await backupConfirmPress(rig, c, prefix);
  endedAt(c, start);
};

CASES["restore: a cut in the app behind 0x3000: the scope waits in rescue mode, the loader on a new port; the backup of before the cut is refused and nothing is written; a new one ends equal to the start"] = async (core) => {
  const {rig, c, start, present, prefix} = await cutPage("app", 0x3000, core);
  same(await loaderAgain(rig, c, STARTERS.rescue, false), [`${NOT_FINISHED} ${NEXT.rescue}`, `${NOT_FINISHED} ${NEXT.started}`]);
  const half = chips(), before = writes(rig);
  const refused = await rig.run(c.loadFolder(present));
  assert.match(refused.text, /^The loader's CRC-32 of the internal flash is [0-9a-f]{8}, not the one of the stored backup: the backup is of another state of the scope, take a new one\.$/);
  same([c.state.backup, c.state.error, c.state.restore.original], ["none", {text: refused.text, now: STATE.app, todo: `${prefix} ${NEXT.backup}`}, {name: "before-the-install"}]);
  same(await c.restoreOriginal(), {ok: false, blocked: true, text: RL.BACKUP_SENTENCE.none});
  assert.equal(writes(rig), before);
  for (const name of CHIPS) assert.ok(chips()[name].equals(half[name]), `${name} was written`);
  await backupConfirmPress(rig, c, prefix);
  endedAt(c, start);
};

// The loader that was cut in the bootloader still runs: Connect on it, without a restart of the scope.
const BOOT_CUT = "restore: a cut in the bootloader behind 0x2000: Connect on the loader that still runs, a new backup, the press: equal to the start";
CASES[BOOT_CUT] = async (core) => {
  const {rig, c, start, prefix} = await cutPage("boot", 0x2000, core);
  await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false});
  const connected = await rig.run(c.connect());
  ok(connected);
  assert.equal(c.state.message, STATE.boot, "nothing says that this scope has the original firmware");
  assert.equal(c.core.leaveWarning(c.state), STATE.boot);
  await backupConfirmPress(rig, c, prefix);
  endedAt(c, start);
};

const SILENT = "restore: a cut in the bootloader, then a Connect without an answer names the last way; a cancelled choice and a refusal do not";
CASES[SILENT] = async (core) => {
  const {rig, c} = await cutPage("boot", 0x2000, core), step = () => { assert.equal(c.state.error.todo, banner(c)); return banner(c); };
  const connect = async () => assert.equal((await rig.run(c.connect())).ok, false);
  await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false});
  rig.serial.offered = false;
  await connect();
  same([step(), c.state.connectFailed], [`${KEEP_ON} ${LOADER_AGAIN}`, false], "no port was chosen");
  rig.serial.offered = true;
  const right = RL.Session.prototype.sayHello, badPayload = Number(Object.keys(RL.REASONS).find((key) => RL.REASONS[key] === "BadPayload"));
  RL.Session.prototype.sayHello = () => Promise.reject(new RL.Refused(badPayload, RL.KINDS.HELLO, 0));
  try { await connect(); } finally { RL.Session.prototype.sayHello = right; }
  same([step(), c.state.connectFailed], [`${KEEP_ON} ${LOADER_AGAIN}`, false], "the loader refused");
  await unit.fault("cut_at_request_of", {kind: "HELLO"});
  await connect();
  for (const offered of [true, false]) {                           // a choice that is cancelled now changes nothing
    if (!offered) { rig.serial.offered = false; await connect(); rig.serial.offered = true; }
    same([step(), c.state.link, c.state.connectFailed], [STILL_SILENT, "lost", true]);
    same([c.core.leaveHeading(c.state), c.state.error.now], ["The loader does not answer.", "The loader may have stopped; the bootloader may be half written."]);
    assert.equal(c.core.leaveWarning(c.state), "A scope that is switched off with a half-written bootloader may not start again. " +
      "Switch it off only when the second Connect fails too.");
    assert.doesNotMatch(shownOf(c), /do not switch (the scope|it) off|install again/i);
  }
  await unit.fault("no_kind_faults");
  ok(await rig.run(c.connect()));
  same([c.state.message, c.state.connectFailed, banner(c)], [STATE.boot, false, `${KEEP_ON} ${NEXT.backup}`]);
};

const SILENT_EARLY = "restore: a cut in FPGA slot A, then a Connect without an answer: the bootloader was not changed, the step stays";
CASES[SILENT_EARLY] = async (core) => {
  const {rig, c} = await cutPage("fpga_a", 0x12000, core);
  await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false}); await unit.fault("cut_at_request_of", {kind: "HELLO"});
  assert.equal((await rig.run(c.connect())).ok, false);
  same([banner(c), c.state.error.todo, c.state.connectFailed], [BOOT_UNCHANGED.step, BOOT_UNCHANGED.step, false]);
};

// The second way back begins with FPGA slot A again, over the bootloader that the first one left half written.
const CUT_TWICE = "restore: a cut in the bootloader, then a second way back that is cut in FPGA slot A: the scope stays on";
CASES[CUT_TWICE] = async (core) => {
  const {rig, c} = await cutPage("boot", 0x2000, core);
  await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false});
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.backupFolder(folder("after-the-cut"))));
  ok(c.setRestoreConfirmed(true));
  let cut = false;
  c.atProgress = (progress) => {
    if (cut || !progress || progress.what !== "check" || progress.area !== "fpga_a") return;
    cut = true;
    unit.fault("cut_at_request_of", {kind: "CHECK"}); unit.fault("reopen_fails", {value: true});
  };
  assert.equal((await rig.run(c.restoreOriginal())).ok, false);
  c.atProgress = null;
  same([c.state.link, banner(c), c.core.leaveHeading(c.state), c.core.leaveWarning(c.state)], ["lost", `${KEEP_ON} ${LOADER_AGAIN}`, STAY_ON, HALF_WRITTEN]);
};

CASES["restore: a piece of the original bootloader has the time of three pages, a piece of the app that of one"] = async () => {
  const {rig, c, start} = await readyPage(), {link} = c.session, ask = link.ask, times = {boot: [], app: []};
  link.ask = function (kind, payload, deadlineS) {
    const area = Object.keys(times).find((name) => RL.AREAS[name] === payload[0]);
    if (kind === "WRITE" && area) times[area].push(deadlineS);
    return ask.call(this, kind, payload, deadlineS);
  };
  ok(await rig.run(c.restoreOriginal()));
  endedAt(c, start);
  assert.ok(times.boot.length > 1 && times.boot.every((s) => s >= 37.26), `${Math.min(...times.boot)}`);
  assert.equal(times.app[0], 14.25);
};

// The battery falls behind the CHECK of `area`: the loader refuses the first piece of its WRITE.
const batteryFallsBefore = (area) => (progress) => {
  if (progress && progress.what === "check" && progress.area === area && progress.done === progress.total) unit.call({op: "unit", set: {battery_mv: 3000}});
};
async function batteryRefusal(area, core, backup = "stale") {
  const page = await readyPage(core), {rig, c} = page;
  c.atProgress = batteryFallsBefore(area);
  const {text} = await rig.run(c.restoreOriginal());
  c.atProgress = null;
  assert.equal(text, TOO_LOW);
  same([c.state.link, c.state.backup, c.state.batteryLow, c.state.error.todo], ["connected", backup, true, banner(c)]);
  return page;
}
// Charged, a new backup, the press: the sentence of the battery goes at the press.
async function chargedAgain({rig, c, start}) {
  await unit.call({op: "unit", set: {battery_mv: 4000}});
  ok(await rig.run(c.backupFolder(folder("charged"))));
  ok(c.setRestoreConfirmed(true));
  const again = c.restoreOriginal();
  assert.equal(c.state.batteryLow, false, "gone at the press, not at the end");
  ok(await rig.run(again));
  endedAt(c, start);
}

const LOW_BEGUN = "restore: the loader refuses the app for a low battery: the next step is to charge the connected scope, then a new backup";
CASES[LOW_BEGUN] = async (core) => {
  const page = await batteryRefusal("app", core), {c} = page;
  same([c.state.restore.begun, banner(c)], [true, `${NOT_FINISHED} ${CHARGE} ${NEXT.backup}`]);
  await chargedAgain(page);
};

const LOW_FIRST = "restore: the loader refuses the first write of the way back for a low battery: the next step names the button of the way back, not Install";
CASES[LOW_FIRST] = async (core) => {
  const page = await batteryRefusal("fpga_a", core, "none"), {c} = page;
  same([c.state.restore.begun, c.state.error.now], [false, NOTHING_WRITTEN]);
  assert.equal(banner(c), `${CHARGE} Take a new backup into another folder, then press ${BUTTON}.`);
  await chargedAgain(page);
};

CASES["restore: a refusal before the first write, not for a low battery: the page does not say that the scope was written, and takes the same backup again"] = async (core) => {
  const {rig, c, start, present} = await readyPage(core);
  c.atProgress = (progress) => { if (progress && progress.what === "check" && progress.done === progress.total) unit.call({op: "unit", set: {battery_mv: 0}}); };
  assert.equal((await rig.run(c.restoreOriginal())).ok, false);
  c.atProgress = null;
  same([c.state.link, c.state.error.now, c.state.error.todo], ["connected", NOTHING_WRITTEN, banner(c)]);
  assert.ok(!banner(c).includes("was written after"), banner(c));
  await unit.call({op: "unit", set: {battery_mv: 4000}});
  ok(await rig.run(c.loadFolder(present)));
  ok(c.setRestoreConfirmed(true));
  ok(await rig.run(c.restoreOriginal()));
  endedAt(c, start);
};

CASES["restore: a damaged folder of the original backup: the text and the next step ask for another folder, never for a new backup"] = async (core) => {
  const {rig, c, original} = await readyPage(core), files = await new RL.FolderStore(original).readAll();
  const damaged = Object.entries(files).map(([name, data]) => fileOf(name, name === "internal.bin" ? data.with(0x20000, data[0x20000] ^ 1) : data));
  ok(await rig.run(c.chooseOriginalFiles(damaged)));
  ok(c.setRestoreConfirmed(true));
  const {text} = await rig.run(c.restoreOriginal());
  assert.ok(text.includes("damaged") && text.includes("another copy") && !text.toLowerCase().includes("take a new backup"), text);
  same([RL.nextStep(c.state).id, RL.nextControl(c.state), c.state.error.todo, writes(rig)], ["chooseOriginal", "chooseOriginal", banner(c), 0]);
  ok(await rig.run(c.chooseOriginalFolder(original)));
  assert.equal(RL.nextStep(c.state).id, "restoreConfirm");
};

// ---- the reasons beside the button, the first that fails: the page sends nothing
async function refusedBy(rig, c, sentence) {
  const sent = rig.written.length;
  same(await rig.run(c.restoreOriginal()), {ok: false, blocked: true, text: sentence});       // the clock runs: a page that is not refused sends
  same([writes(rig), rig.written.length], [0, sent]);
}
const NO_BACKUP = "restore gate: without a backup of the scope as it is now the button answers with the sentence of the backup";
const GATES = {
  "restore gate: another step is still running": async () => {
    const {rig, c} = await readyPage(), running = c.readState();
    await refusedBy(rig, c, "Another step is still running: wait until it has finished.");
    ok(await rig.run(running));
  },
  "restore gate: the page is not connected": async () => {
    const rig = await newUnit();
    await refusedBy(rig, pageOn(rig, RL), "The scope is not connected: connect first.");
  },
  "restore gate: the link is lost": async () => {
    const {rig, c} = await readyPage();
    await unit.fault("cut_at_request_of", {kind: "STATUS"}); await unit.fault("reopen_fails", {value: true});
    assert.equal((await rig.run(c.readState())).ok, false);
    await refusedBy(rig, c, LINK_LOST);
  },
  "restore gate: our firmware or the rescue is on the port, then the loader on a port that is not chosen yet": async () => {
    for (const starter of Object.values(STARTERS)) {
      const rig = await newUnit(), c = pageOn(rig, RL);
      rig.startsFrom(starter);
      ok(await rig.run(c.connect()));
      await refusedBy(rig, c, "The loader does not run on the scope yet: start it first.");
      ok(await c.chooseRelease(releaseFile()));
      ok(await rig.run(c.startLoader()));
      await refusedBy(rig, c, NEXT.started);
    }
  },
  "restore gate: a flash that the loader does not know": async () => {
    const rig = await originalUnit((internal) => { internal[0x4000] ^= 1; }), c = pageOn(rig, RL);
    ok(await rig.run(c.connect()));
    await refusedBy(rig, c, RL.UNKNOWN_FLASH);
  },
  "restore gate: a bootloader that an install left unfinished": async () => {
    const {rig, c} = await bootPage(5000, 43);
    await unit.call({op: "model", set: {commit_fault: true}});
    assert.equal((await rig.run(c.install())).ok, false);
    same([c.state.link, c.state.afterCommit], ["connected", true]);
    await refusedBy(rig, c, "The bootloader on the scope is not finished: write the bootloader again first, and do not switch the scope off.");
  },
  "restore gate: no original backup is chosen, also after Remove": async () => {
    const {rig, c} = await readyPage();
    ok(c.removeOriginal());
    same(c.state.restore, {original: null, confirmed: false, begun: false, bootBegun: false});
    await refusedBy(rig, c, "Choose the folder of the original backup first.");
  },
  "restore gate: a file of step 3 is chosen": async () => {
    const {rig, c} = await readyPage();
    ok(await c.chooseFile("drive", fileOf("drive.bin", blob(5000, 93))));
    await refusedBy(rig, c, "Remove the files chosen in step 3 first: this step writes only the backup.");
  },
  "restore gate: the release file that started the loader does not close the way back; a file for the drive or FPGA slot B does": async () => {
    const {rig, c} = await readyPage();
    ok(await c.chooseRelease(releaseFile()));
    assert.equal(RL.blockedBy(c.state, "restore"), null);
    for (const area of ["drive", "fpga_b"]) {
      ok(await c.chooseFile(area, fileOf("own.bin", fpgaBlob(5000, 93))));
      await refusedBy(rig, c, "Remove the files chosen in step 3 first: this step writes only the backup.");
      ok(c.removeFile(area));
      assert.equal(RL.blockedBy(c.state, "restore"), null);
    }
  },
  [NO_BACKUP]: async (core) => {
    const {rig, c} = await installedPage(core);
    ok(c.setRestoreConfirmed(true));
    await refusedBy(rig, c, RL.BACKUP_SENTENCE.none);
  },
  "restore gate: the new backup is downloaded and not compared with the unit yet": async () => {
    const {rig, c} = await installedPage();
    ok(await rig.run(c.backupDownload()));
    ok(c.setRestoreConfirmed(true));
    await refusedBy(rig, c, RL.BACKUP_SENTENCE.saved);
  },
  "restore gate: the risk is not confirmed": async () => {
    const {rig, c} = await readyPage();
    ok(c.setRestoreConfirmed(false));
    await refusedBy(rig, c, "Confirm first that you know the risk of writing the bootloader.");
  },
};
Object.assign(CASES, GATES);

// ---- the release file beside the way back
CASES["restore: an original backup chosen in step 4 makes the way back the next step, with the release file still chosen"] = async () => {
  const {rig, c, original} = await installedPage(), next = () => [RL.nextStep(c.state).id, RL.nextControl(c.state)];
  ok(c.removeOriginal());
  ok(await rig.run(c.backupFolder(folder("now"))));
  ok(await c.chooseRelease(releaseFile()));
  same(next(), ["confirmBoot", "confirm"]);
  ok(await rig.run(c.chooseOriginalFolder(original)));
  same([next(), banner(c)], [["restoreConfirm", "restoreConfirm"], NEXT.confirm]);
  ok(c.setRestoreConfirmed(true));
  same([next(), banner(c)], [["restore", "restore"], `Press ${BUTTON}.`]);
  ok(await c.chooseFile("drive", fileOf("drive.bin", blob(5000, 93))));
  same(next(), ["confirmBoot", "confirm"]);
  ok(c.removeFile("drive"));
  same(next(), ["restore", "restore"]);
};

CASES["restore: the release file is dropped behind the way back"] = async () => {
  const {rig, c, start} = await readyPage();
  ok(await c.chooseRelease(releaseFile()));
  ok(await rig.run(c.restoreOriginal()));
  endedAt(c, start);
  assert.deepEqual([c.state.release, c.state.files, c.loaderImage], [null, {}, null]);
};

/* The fault: our FPGA image on a scope with another board, which drives pins of that board from the next power-on. The release file holds
   the product image and the restore image; the last press is with a restore image of the user's own and no release file. */
const OTHER_BOARD = "install: a scope with the model tag of another board, or with none, gets no image; the tag of an HDS307S passes";
CASES[OTHER_BOARD] = async (core) => {
  const other = (tag) => `There is no Re:OWON image for the board of the ${tag}: nothing was written. You can send us report.txt: see INSTALL.md.`;
  const none = "This scope does not name its model tag, so its board is not known: nothing was written.";
  for (const [tag, stop] of [["HDS272SE_1", null], ["HDS2102_1", other("HDS2102_1")], ["HDS2102S_1", other("HDS2102S_1")], ["", none]]) {
    const rig = await originalUnit((internal) => internal.set(tagField(tag), RLSession.TAG_AT)), start = chips(), c = pageOn(rig, core), now = folder("now");
    ok(await rig.run(c.connect()));
    ok(await rig.run(c.backupFolder(now)));
    await chooseToInstall(c);
    if (!stop) { same([c.state.gate.reasons, core.nextStep(c.state).id === "refused"], [[], false]); continue; }
    const refused = async () => {
      const sent = rig.written.length;
      same([core.blockedBy(c.state, "install"), banner(c)], [stop, stop]);
      same(core.nextStep(c.state).id, "refused");
      same(await rig.run(c.install()), {ok: false, blocked: true, text: stop});
      same([writes(rig), rig.written.length], [0, sent]);
    };
    await refused();
    ok(c.removeRelease());
    ok(await c.chooseFile("fpga_b", fileOf("restore.bin", fpgaBlob(20000, 31))));
    ok(c.setUnfreeze(true));
    await refused();
    ok(c.removeFile("fpga_b"));
    ok(await rig.run(c.chooseOriginalFolder(now)));               // the way back writes the scope's own files: it stays open
    ok(c.setRestoreConfirmed(true));
    same([core.blockedBy(c.state, "restore"), core.blockedBy(c.state, "install")], [null, stop]);
    same(chips(), start);
  }
};

for (const [name, fn] of Object.entries(CASES)) test(name, () => fn(RL));

// The page behind the backup of a scope that `change` makes of originalUnit, with the release file for `board`.
async function pageWith(change, board) {
  const rig = await originalUnit(change), c = pageOn(rig, RL);
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.backupFolder(folder("now"))));
  if (board) await chooseBoard(c, board);
  return {rig, c};
}
async function chooseBoard(c, board) {
  ok(await c.chooseRelease(releaseFile({board})));
  ok(c.setBootConfirmed(true));
}
async function refused({rig, c}, words) {
  const sent = rig.written.length, answer = await rig.run(c.install());
  same([answer.ok, answer.blocked, answer.text.includes(words)], [false, true, true], answer.text);
  same([writes(rig), rig.written.length], [0, sent]);
}

/* The fault: the page sends the release of one board, or a restore image of the user's own, to a scope with another one, or turns away a model that
   the release is for. The tag HDS2102S_LS exists with V3.0.1 on a third board. */
test("install: the release file goes only to a scope of its board, on that of the HDS2102 to all three models, and no file of the user's own goes there", async () => {
  const BOARD = "hds2102_ls";
  await refused(await pageWith(hds2102Of(RL, "HDS2102S_LS", "V3.0.1"), BOARD), "original firmware V3.0.1");
  await refused(await pageWith(hds2102Of(RL, "HDS2102S_LS"), "parallel"), "the release file is for another board");
  await refused(await pageWith(undefined, BOARD), "This scope has the model tag HDS272SE_1, and the release file is for another board");
  const good = await pageWith(hds2102Of(RL, "HDS2102S_LS"), BOARD), {c} = good;
  same(RL.blockedBy(c.state, "install"), null);
  ok(await c.chooseFile("fpga_b", fileOf("restore.bin", fpgaBlob(20000, 31))));
  ok(c.setUnfreeze(true));
  await refused(good, "A file of your own does not say");
  ok(c.removeRelease());
  await refused(good, "A file of your own does not say");
  ok(c.removeFile("fpga_b"));
  same(c.state.gate.stop, null);
  for (const tag of ["HDS2102S_LS", "HDS2102_LS", "HDS2102SE_LS"]) {
    const {rig, c: page} = await pageWith(hds2102Of(RL, tag), BOARD), image = Buffer.from(fpgaBlob(20000, 94));             // fpga_a of releaseBytes
    same(RL.questionAsked(page.state), false);
    ok(await rig.run(page.install()));
    same([page.state.link, page.state.error, chips()["fpga.bin"].subarray(0, image.length).equals(image)], ["none", null, true]);
  }
});

// The fault: an HDS2202S, HDS2202 or HDS3202S gets the image of another board or not the one of its own, or another scope gets theirs.
test("install: the models with the board hds2202_ls take the release file of that board only, and no other scope takes it", async () => {
  const other = (file) => `the release file is for another board: nothing was written. Use the release file ${file}.`, image = fpgaBlob(20000, 96);
  const scope = (tag, version, crc) => pageWith((internal, fpga) => {
    internal.set(tagField(tag), RLSession.TAG_AT);
    internal.set(tagField(version), RLSession.VERSION_AT);
    setOriginalImage(RL, fpga, crc);
  });
  for (const tag of ["HDS2202S_LS", "HDS2202_LS", "HDS2202SE_LS"]) {
    const page = await scope(tag, "V2.5.1", 0x1A8279E0), {rig, c} = page;
    same([c.state.gate.stop, c.state.gate.questions], [null, []]);
    for (const board of ["parallel", "hds2102_ls"]) {
      await chooseBoard(c, board);
      await refused(page, other("REOWON-HDS2202-HDS3202S.UPP"));
    }
    ok(await c.chooseRelease(releaseFile({board: "hds2202_ls", fpga_a: image})));
    ok(c.setBootConfirmed(true));
    ok(await rig.run(c.install()));
    same(await bytesOf("fpga_a", 0, image.length), hex(image));
  }
  for (const [tag, version, crc, file] of [["HDS2102S_LS", "V4.7.1", 0x6B9C037A, "REOWON-HDS2102-HDS310S.UPP"],
    ["HDS272SE_1", "V8.8.2", 0x62732C27, "REOWON-HDS307S-HDS272-HDS242.UPP"]]) {
    const page = await scope(tag, version, crc);
    await chooseBoard(page.c, "hds2202_ls");
    await refused(page, other(file));
    const {questions} = (await scope("HDS2202S_LS", "V2.5.1", crc)).c.state.gate;       // the original image of that scope is not one of this board
    same([questions.length, /does not know the original FPGA image/.test(questions[0]?.text)], [1, true]);
  }
});

test("connect: a loader that runs from the flash in the place of the app is not called the original firmware", async () => {
  const rig = await originalUnit(loaderPackageOf("HDS307S")), c = pageOn(rig, RL);
  ok(await rig.run(c.connect()));
  same([c.state.message, banner(c), RL.leaveWarning(c.state)],
    ["The loader runs from the scope's flash. Make the backup.", "Take a backup of the scope, or load the folder of an earlier one.", null]);
});

// The fault: the install or the way back goes onto another model, or the right one is refused, on a scope that has no firmware left to tell its model.
test("behind the update by our Scope.upp the backup tells the model: one with another board gets no install and no way back", async () => {
  const left = "The scope holds only the loader now.";
  for (const [model, tag, stop] of [["HDS307S", "HDS272SE_1", null], ["HDS2102S", "HDS2102S_1", `There is no Re:OWON image for the board of the HDS2102S: nothing was written. You can send us report.txt: see INSTALL.md. ${left}`],
    ["", "", `This scope does not name its model tag, so its board is not known: nothing was written. ${left}`]]) {
    const rig = await originalUnit((internal) => {
      loaderPackageOf(model)(internal);
      internal.set(tagField(tag), RLSession.TAG_AT);
      internal.set([0, 1], RL.DISPLAY_AT.type1);                  // an untested display: another model is not asked about it
    }), c = pageOn(rig, RL);
    ok(await rig.run(c.connect()));
    const backup = folder("now");
    ok(await rig.run(c.backupFolder(backup)));
    await chooseToInstall(c);
    if (stop) {
      same([banner(c), RL.blockedBy(c.state, "install"), RL.questionAsked(c.state)], [stop, stop, false]);
      ok(await rig.run(c.chooseOriginalFolder(backup)));
      ok(c.setRestoreConfirmed(true));
      assert.equal(banner(c), stop);
      await refusedBy(rig, c, stop);
    } else assert.equal(RL.nextStep(c.state).id, "confirmQuestion");
  }
});

// The faults: the way back stops for good because the app of OWON cannot be given, or it writes the loader or another file as the app.
test("restore: behind an install over our Scope.upp card 4 asks for OWON's update file, refuses another one and writes the app of the right one", async () => {
  const app = Uint8Array.from({length: 40000}, (_, i) => i * 7 % 251);
  app.set([0, 0x80, 0, 0x20, 1, 0xC9, 0, 8]);                     // the stack 0x20008000 and the reset vector 0x0800C901
  const {core, good, other} = owonCore(app), {rig, c, start, original} = await firstInstall(core, loaderPackageOf("HDS307S"));
  await loaderAgain(rig, c, STARTERS.app);
  ok(await rig.run(c.chooseOriginalFolder(original)));
  ok(await rig.run(c.backupFolder(folder("now"))));
  const next = () => [core.nextStep(c.state).id, core.nextControl(c.state), banner(c)];
  const asks = ["chooseOwonFile", "chooseOwonFile", "Choose OWON's V8.8.2 update file in step 4."];
  same(next(), asks);
  ok(c.setRestoreConfirmed(true));
  assert.equal(core.blockedBy(c.state, "restore"), "Choose OWON's V8.8.2 update file first.");
  const refused = await c.chooseOwonFile(fileOf("other.upp", other));
  same([refused.ok, refused.text, next()], [false, "other.upp is not OWON's V8.8.2 update file for the HDS307S: nothing is written.", asks]);
  ok(await c.chooseOwonFile(fileOf("Scope.upp", good)));
  same([next()[0], c.state.restore.original], ["restore", {name: "before-the-install", needsOwonFile: true, owonVersion: "V8.8.2", owonFile: "Scope.upp"}]);
  ok(await rig.run(c.restoreOriginal()));
  start["internal.bin"].fill(0xFF, RLRestore.ORIGINAL.appAt, RECORD.at).set(app, RLRestore.ORIGINAL.appAt);
  endedAt(c, start);
});

// The fault: the owner of an HDS2102S is sent to look for V8.8.2, which OWON does not have for his model.
test("restore: on another model card 4 names the version of the update file of that model", async () => {
  const rig = await originalUnit((internal, fpga) => { loaderPackageOf("HDS2102S")(internal); hds2102Of(RL, "HDS2102S_LS")(internal, fpga); });
  const c = pageOn(rig, RL), backup = folder("now");
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.backupFolder(backup)));
  ok(await rig.run(c.chooseOriginalFolder(backup)));
  ok(c.setRestoreConfirmed(true));
  same([banner(c), RL.blockedBy(c.state, "restore")], ["Choose OWON's V4.7.1 update file in step 4.", "Choose OWON's V4.7.1 update file first."]);
  assert.equal((await c.chooseOwonFile(fileOf("other.upp", new Uint8Array(300)))).text, "other.upp is not OWON's V4.7.1 update file for the HDS2102S: nothing is written.");
});

// ---- changed copies of the page's state file: the named case fails on each
const CHANGED = [
  {what: "the button Install does not ask for the board of the scope", noticedBy: OTHER_BOARD, how: (err) => Array.isArray(err.actual) && err.actual[0] !== err.actual[1],
    from: "[!s.gate?.stop, s.gate?.stop],\n", to: "\n"},
  {what: "the button does not ask for a backup", noticedBy: NO_BACKUP, how: (err) => err.actual.ok === false && !err.actual.blocked,
    from: '[s.backup === "proven", BACKUP_SENTENCE[s.backup]], [!s.gate?.noWayBack, s.gate?.noWayBack],\n      [!owonFileMissing(s), NO_OWON_FILE(owonFileText(s.restore.original?.owonVersion))]', to: "[!owonFileMissing(s), NO_OWON_FILE(owonFileText(s.restore.original?.owonVersion))]"},
  {what: "the layout alone says that the scope has the original firmware", noticedBy: BOOT_CUT, how: (err) => err.actual === ORIGINAL_FIRMWARE,
    from: 'if (wholeFirmware(this.state.flash) === "original") return ORIGINAL_FIRMWARE;',
    to: 'if (this.session.layout() === "original") return ORIGINAL_FIRMWARE;'},
  {what: "a Connect without an answer counts only behind a confirmed bootloader", noticedBy: SILENT, how: (err) => err.actual[0] === `${KEEP_ON} ${LOADER_AGAIN}`,
    from: "(this.state.afterCommit || wayBackInBoot(this.state)) && isNoAnswer(err)", to: "this.state.afterCommit && isNoAnswer(err)"},
  {what: "a bootloader that was read as half written is forgotten", noticedBy: CUT_TWICE, how: (err) => err.actual[1] === BOOT_UNCHANGED.step,
    from: 'bootBegun: this.state.flash.boot !== "ours"', to: "bootBegun: false"},
];
// `how(err)`: the assert that fails is the one of the changed behaviour.
for (const {what, noticedBy, how, from, to} of CHANGED) {
  test(`restore, a changed page: ${what}: the case "${noticedBy}" fails`, async () => {
    await assert.rejects(CASES[noticedBy](changedCore(from, to)), (err) => err instanceof assert.AssertionError && how(err));
  });
}
