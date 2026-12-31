// The way back (rl_restore.js) against the engine of the loader (ramloader-host through ramloader_page_harness.mjs): a unit with the original
// firmware gets its first install, `restore`, an install again; a cut in each stream; the refusals of the loader that the order rests on.
// Run by rl_restore_engine_test.py, which gives the arguments of the harness, the path of the rl_restore.js under test and, for one run by
// hand, the folder of a real backup (its internal.bin is read, nothing of it is written anywhere but the chip files of the run). Opens no port.
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {join} from "node:path";
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import RLWire from "../common/rl_wire.js";
import {test, runCases, originalUnit, unit, DirectPort, MemDir, DATE, PIECE, bytesOf} from "./ramloader_page_harness.mjs";
import {hex, appBlob, bootBlob, fpgaBlob} from "./ramloader_page_rig.mjs";

const [restorePath, realDir] = process.argv.slice(6);
const RLRestore = createRequire(import.meta.url)(restorePath);
const {Failure, Refused, REASONS} = RLWire;

const CHIPS = ["internal.bin", "option.bin", "drive.bin", "fpga.bin"];
const RECORD = {at: 0x7CFF0, end: 0x7D000};                // ramloader/README.md "Way back", stream 2: these 16 bytes stay erased
const COMMAND = "restore ORIGINAL --backup NEW_DIR";
const FIRST = [{area: "boot", name: "boot.bin", blob: bootBlob(9000, 92)}, {area: "app", name: "app.bin", blob: appBlob(30000, 91)},
  {area: "fpga_a", name: "fpga.bin", blob: fpgaBlob(70000, 93)}];

const chips = () => Object.fromEntries(CHIPS.map((name) => [name, readFileSync(join(unit.dir, name))]));

// The runs of bytes that differ, as [chip, first, end].
function differences(before, after) {
  const runs = [];
  for (const name of CHIPS) {
    const a = before[name], b = after[name];
    assert.equal(a.length, b.length, name);
    if (a.equals(b)) continue;
    for (let at = 0; at < a.length; at++) {
      if (a[at] === b[at]) continue;
      const last = runs[runs.length - 1];
      if (last && last[0] === name && last[2] === at) last[2] = at + 1; else runs.push([name, at, at + 1]);
    }
  }
  return runs;
}

/* The unit equals its start: the code and the app up to the record, the status page, the calibration, FPGA slot A and every other chip
   byte. The one difference README "Way back" names is allowed, no other: the 16 bytes of the record are erased. */
function equalsStart(start) {
  const now = chips(), other = differences(start, now).filter(([name, first, end]) => !(name === "internal.bin" && first >= RECORD.at && end <= RECORD.end));
  assert.deepEqual(other.map(([name, first, end]) => `${name} ${first.toString(16)}..${end.toString(16)}`), [], "bytes that differ from the start");
  assert.ok(now["internal.bin"].subarray(RECORD.at, RECORD.end).every((byte) => byte === 0xFF), "the record is erased");
}

// The loader of the unit started again after a power cycle, a new port and a Session on it. `progress` hears its steps.
async function loaderStart(progress = () => {}) {
  await unit.call({op: "restart"});
  return sessionOn(progress);
}

async function sessionOn(progress = () => {}) {
  const port = new DirectPort(), session = new RL.Session(port.transport, port, progress, DATE);
  await session.connect();
  return session;
}

async function backupOf(session) {
  const store = new RL.FolderStore(new MemDir());
  await session.backup(store);
  return store.readAll();
}

// The first install as `reowon.mjs install` does it (write in reowon.mjs); the loader restarts the unit at its end.
async function install(session) {
  const backup = await backupOf(session), plan = session.planUpdate(FIRST);
  await session.prove(await RL.verifyBackup(backup, session.hello, "the folder"));
  await session.update(plan);
  for (const {area, blob} of FIRST) assert.equal(await bytesOf(area, 0, blob.length), hex(blob), `${area} after the install`);
  return backup;
}

/* `restore` as reowon.mjs runs it (restoreInput, restoreRun, the catch of main). `hook(step)` may set a fault; `now`: the backup named
   with --backup, else a new one of the unit as it is; `only`: the areas of the plan that are sent. The last text, whether it ended well. */
async function restoreRun(session, original, {hook = () => {}, now = null, only = RLRestore.ORDER} = {}) {
  session.progress = hook;
  now ??= await backupOf(session);
  try {
    await RLRestore.checkFiles(original, "ORIGINAL", now, "NOW");
    const plan = await RLRestore.planRestore(session, original, "ORIGINAL", now, "NOW");
    plan.streams = plan.streams.filter((stream) => only.includes(stream.area));
    return {ok: true, now, text: await RLRestore.restore(session, plan)};
  } catch (err) {
    if (!(err instanceof Failure)) throw err;
    return {ok: false, now, text: err.message, err};
  }
}

// A unit with the original firmware, its backup, the first install on it. {start: its chips before the install, original: the backup}.
async function installedUnit(change, crc) {
  await originalUnit(change, crc);
  const start = chips(), first = await sessionOn(), original = await install(first);
  assert.equal(first.hello.layout(), "original");
  return {start, original};
}

const reasonOf = (err) => err instanceof Refused ? REASONS[err.reason] : `${err.constructor.name}: ${err.message}`;

// The link goes down in the WRITE of `area` behind the piece at `offset` and the port does not come back: the user has to start the loader again.
const cutIn = (area, offset) => (step) => {
  if (step.what !== "check" || step.area !== area || step.done !== step.total) return;
  unit.fault("cut_in_write", {offset});
  unit.fault("reopen_fails", {value: true});
};

async function roundTrip(change, crc) {
  const {start, original} = await installedUnit(change, crc);
  const session = await loaderStart();
  assert.equal(session.hello.layout(), "ours");
  const result = await restoreRun(session, original);
  assert.ok(result.ok, result.text);
  const erased = start["internal.bin"].subarray(RECORD.at, RECORD.end).every((byte) => byte === 0xFF);
  assert.equal(result.text, "The original firmware is written and the loader confirmed all three parts. Switch the scope off and on: it starts the original " +
    `firmware.${erased ? "" : " 16 bytes behind the app stay erased, the backup holds other bytes there."}`);
  equalsStart(start);
  const again = await loaderStart();
  assert.equal(again.hello.layout(), "original", "the loader sees the original firmware again");
  assert.deepEqual(again.hello.unfinishedNames(), []);
  await install(again);
  return {start, original};
}

// The chip, first byte and end of an area in the chip files (ramloader/host/engine_unit.mjs AREAS).
const PLACE = {fpga_a: ["fpga.bin", 0, 0xC0000], app: ["internal.bin", 0x6000, 0x7D000], boot: ["internal.bin", 0, RLRestore.ORIGINAL.appAt]};
const changedIn = (area, before) => differences(before, chips())
  .filter(([name, first, end]) => name === PLACE[area][0] && end > PLACE[area][1] && first < PLACE[area][2]);
const ROWS = ["boot", "app", "fpga_a"];
const rowsOf = (session, field) => ROWS.map((name) => session.hello.row(name)[field]);
const WHERE = (rows) => [rowsOf(rows, "start"), rowsOf(rows, "length")];
const AGAIN = "take a new backup into another folder and run 'restore ORIGINAL --backup NEW_DIR' with it.";
const NOT_PRESENT = "The backup in NOW is not this scope's flash as it is now: take a new backup into another folder and name it with --backup.";

// The error of a lost link gives no step to take: the state that is read says how to go on.
const ONE_FACT = /^The link to the loader was lost while writing .* bytes\.$/;
const stateOf = async (session) => (await RLRestore.readUnitState(session, RLRestore.toolAgain(COMMAND))).sentence;
const UNTOUCHED = `Nothing of the original firmware is in the flash; the scope may be switched off (it then starts the Re:OWON firmware). To restore, take a backup and run '${COMMAND}' with it.`;

/* What a cut in the WRITE of each stream leaves, by the engine. `offset`: of the last piece that arrives; `state`: what the
   next loader start reads from the unit; `layout`, `access`: HELLO of the next loader start (access of boot, app, fpga_a); `oldProof`: is the backup of before the cut
   still taken as proof (it is of the internal flash alone). */
const CUTS = [
  {area: "fpga_a", offset: 0x12000, layout: "ours", access: [1, 1, 2], oldProof: true,
    state: "With nothing of the original firmware in the flash, FPGA slot A unfinished: the scope may be switched off (it then starts the Re:OWON firmware, without an image " +
      `in FPGA slot A), but its firmware is not complete yet; ${AGAIN}`},
  {area: "app", offset: 0x3000, layout: "ours", access: [1, 1, 2], oldProof: false,
    state: "With FPGA slot A of the original firmware in the flash, the app unfinished: the scope may be switched off (it then starts the Re:OWON bootloader, which finds " +
      `no app and waits in rescue mode), but its firmware is not complete yet; ${AGAIN}`},
  {area: "boot", offset: 0x2000, layout: "original", access: [1, 0, 0], oldProof: false,
    state: "With FPGA slot A and the app of the original firmware in the flash, the bootloader unfinished: do not switch the scope off, it may not start again; " +
      `leave it on USB power, ${AGAIN}`},
  {area: "boot", offset: 0xC000, layout: "original", access: [1, 0, 0], oldProof: false,
    state: "With FPGA slot A and the app of the original firmware in the flash, the bootloader unfinished: do not switch the scope off, it may not start again; " +
      `leave it on USB power, ${AGAIN}`},
];

if (realDir) {
  test("restore, the real backup: first install, restore, install again on the internal flash of a real unit", async () => {
    const real = readFileSync(join(realDir, "internal.bin"));
    const {start} = await roundTrip((internal) => { assert.equal(real.length, internal.length); real.copy(internal); });
    const record = (internal) => hex(internal.subarray(RECORD.at, RECORD.end));
    console.log(`\n  the record of the backup: ${record(real)}; the unit began as the backup: ${start["internal.bin"].equals(real)}`);
  });
} else {
  test("restore: first install, restore, install again: the flash, the status page, the calibration and FPGA slot A equal the start", () => roundTrip());
  test("restore: a backup with other bytes in the 16 bytes of the record: they stay erased and the end says so", () => roundTrip((internal) => { internal[RECORD.at] = 0x12; }));
  test("restore: the backup of a scope with the bootloader of the LVDS boards is taken and written back", () => roundTrip(undefined, RLRestore.ORIGINAL.codeCrcs[1]));

  for (const {area, offset, state, layout, access, oldProof} of CUTS) {
    test(`restore: a cut in the stream of ${area} at ${offset}, a new loader start, a new backup and a second restore end equal to the start`, async () => {
      const {start, original} = await installedUnit(), first = await loaderStart(), installed = chips();
      const cut = await restoreRun(first, original, {hook: cutIn(area, offset)});
      assert.ok(!cut.ok && cut.err instanceof RLWire.Interrupted, cut.text);
      assert.match(cut.text, ONE_FACT);
      assert.ok(changedIn(area, installed).length > 0, "the cut stream has changed its area");
      const session = await loaderStart();
      assert.deepEqual([session.hello.layout(), session.hello.unfinishedNames(), rowsOf(session, "access")], [layout, [], access]);
      assert.deepEqual(WHERE(session), WHERE(first), "the rows are where they were");
      assert.equal(await stateOf(session), state);
      const stale = await restoreRun(session, original, {now: cut.now});      // the backup of before the cut
      assert.equal(stale.ok, oldProof, stale.text);
      if (!oldProof) {
        assert.equal(stale.text, NOT_PRESENT);
        const result = await restoreRun(session, original);
        assert.ok(result.ok, result.text);
      }
      equalsStart(start);
    });
  }

  test("restore: a cut before the first write says that nothing was written, and nothing is", async () => {
    const {start, original} = await installedUnit(), session = await loaderStart(), installed = chips();
    let set = false;
    const cut = await restoreRun(session, original, {hook: (step) => {
      if (step.what !== "check" || set) return;
      set = true;
      unit.fault("cut_at_request_of", {kind: "CHECK"});
      unit.fault("reopen_fails", {value: true});
    }});
    assert.ok(!cut.ok, cut.text);
    assert.match(cut.text, ONE_FACT);
    assert.deepEqual(differences(installed, chips()), []);
    const again = await loaderStart();
    assert.equal(await stateOf(again), UNTOUCHED);
    const result = await restoreRun(again, original, {now: cut.now});
    assert.ok(result.ok, result.text);
    equalsStart(start);
  });

  test("restore: a cut at the first piece of the first write does not say that the slot has changed", async () => {
    const {original} = await installedUnit(), session = await loaderStart(), installed = chips();
    const cut = await restoreRun(session, original, {hook: (step) => {
      if (step.what !== "check" || step.done !== step.total) return;
      unit.fault("cut_at_request_of", {kind: "WRITE"});
      unit.fault("reopen_fails", {value: true});
    }});
    assert.ok(!cut.ok, cut.text);
    assert.match(cut.text, ONE_FACT);
    assert.equal(await stateOf(await loaderStart()), UNTOUCHED);
    assert.deepEqual(differences(installed, chips()), []);
  });

  test("restore: the loader refuses the bootloader stream in a start of it that has not written the app stream", async () => {
    const {start, original} = await installedUnit(), installed = chips();
    const alone = await restoreRun(await loaderStart(), original, {only: ["boot"]});
    assert.equal(reasonOf(alone.err), "NotReady", alone.text);
    assert.deepEqual(differences(installed, chips()), [], "nothing is written");
    const cut = await restoreRun(await loaderStart(), original, {hook: cutIn("app", 0x3000)});
    assert.ok(!cut.ok, cut.text);
    const session = await loaderStart(), half = chips();
    const behindCut = await restoreRun(session, original, {only: ["boot"]});
    assert.equal(reasonOf(behindCut.err), "NotReady", behindCut.text);
    assert.deepEqual(differences(half, chips()), [], "nothing is written");
    assert.ok((await restoreRun(session, original)).ok);
    equalsStart(start);
  });
}

await runCases();
