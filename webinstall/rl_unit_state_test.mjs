// The state of a unit read from its flash (rl_restore.js readUnitState) against the engine of the loader (ramloader-host through
// ramloader_page_harness.mjs): after a cut in each stream of the way back, after a second run that stops earlier than the first, on a new
// session after a cut in the bootloader stream, on a unit with our firmware alone and on one with the original firmware alone. Each
// case compares the parts and the sentence with the chip files of the unit, byte by byte against its two whole states.
// Run by rl_unit_state_test.py, which gives the arguments of the harness. Opens no port.
import {readFileSync} from "node:fs";
import {join} from "node:path";
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import RLWire from "../common/rl_wire.js";
import RLRestore from "../common/rl_restore.js";
import {test, runCases, originalUnit, unit, sessionOn, MemDir, PIECE, bytesOf} from "./ramloader_page_harness.mjs";
import {hex, appBlob, bootBlob, fpgaBlob} from "./ramloader_page_rig.mjs";

const {ORIGINAL, ORDER, readUnitState} = RLRestore;
const CHIPS = ["internal.bin", "fpga.bin"];
const FIRST = [{area: "boot", name: "boot.bin", blob: bootBlob(9000, 92)}, {area: "app", name: "app.bin", blob: appBlob(30000, 91)},
  {area: "fpga_a", name: "fpga.bin", blob: fpgaBlob(70000, 93)}];
const AGAIN = "take a new backup into another folder and run it again";

const chips = () => Object.fromEntries(CHIPS.map((name) => [name, readFileSync(join(unit.dir, name))]));

/* The ranges of the chip files that make a part whole (ramloader/host/engine_unit.mjs AREAS, ramloader/README.md "Way back"): of the
   original firmware, and of ours as the first install of FIRST leaves it (the app with its record). */
const SLOT_A = ["fpga.bin", 0, 0xC0000], RECORD = ["internal.bin", ORIGINAL.recordAt, ORIGINAL.recordAt + ORIGINAL.recordBytes];
const RANGES = {
  fpga_a: {original: [SLOT_A], ours: [SLOT_A]},
  app: {original: [["internal.bin", ORIGINAL.appAt, ORIGINAL.recordAt]], ours: [["internal.bin", 0x6000, 0x6000 + FIRST[1].blob.length], RECORD]},
  boot: {original: [["internal.bin", 0, ORIGINAL.appAt]], ours: [["internal.bin", 0, 0x6000]]},
};

/* What the chip files hold, part by part: "original" = every byte of the part as in `start` (the unit before its first install), "ours" =
   as in `installed` (after it; null on a unit that never had one), else "none". */
function held(start, installed) {
  const now = chips(), equal = (other, ranges) => other !== null && ranges.every(([name, first, end]) => now[name].subarray(first, end).equals(other[name].subarray(first, end)));
  return Object.fromEntries(ORDER.map((area) => [area, equal(start, RANGES[area].original) ? "original" : equal(installed, RANGES[area].ours) ? "ours" : "none"]));
}

// The sentence of each state the cases reach, by what the chip files hold of fpga_a, app, boot.
const OFF = (starts) => `the scope may be switched off (it then starts ${starts}), but it is not restored yet; ${AGAIN}.`;
const RESCUE = OFF("the Re:OWON bootloader, which finds no app and waits in rescue mode");
const STAY_ON = `do not switch the scope off, it may not start again; leave it on USB power, ${AGAIN}.`;
const SENTENCE = {
  "ours ours ours": "Nothing of the original firmware is in the flash; the scope may be switched off (it then starts the Re:OWON firmware). To restore, " +
    "take a backup and run it again.",
  "none ours ours": `With nothing of the original firmware in the flash, FPGA slot A unfinished: ${OFF("the Re:OWON firmware, without an image in FPGA slot A")}`,
  "original ours ours": "With FPGA slot A of the original firmware in the flash: " +
    OFF("the Re:OWON firmware, with the image of the original firmware in FPGA slot A"),
  "original none ours": `With FPGA slot A of the original firmware in the flash, the app unfinished: ${RESCUE}`,
  "original original ours": `With FPGA slot A and the app of the original firmware in the flash: ${RESCUE}`,
  "original original none": `With FPGA slot A and the app of the original firmware in the flash, the bootloader unfinished: ${STAY_ON}`,
  "original original original": "All three parts of the original firmware are in the flash. Switch the scope off and on: it starts the original firmware.",
};

// The loader of the unit started again after a power cycle, and a new Session on it.
async function loaderStart() {
  await unit.call({op: "restart"});
  return sessionOn();
}

async function backupOf(session) {
  const store = new RL.FolderStore(new MemDir());
  await session.backup(store);
  return store.readAll();
}

// A unit with the original firmware, its backup, the first install on it. {start, installed: its chips before and after, original: the backup}.
async function installedUnit() {
  await originalUnit();
  const start = chips(), session = await sessionOn(), original = await backupOf(session), plan = session.planUpdate(FIRST);
  await session.prove(await RL.verifyBackup(original, session.hello, "the folder"));
  await session.update(plan);
  for (const {area, blob} of FIRST) assert.equal(await bytesOf(area, 0, blob.length), hex(blob), `${area} after the install`);
  return {start, installed: chips(), original};
}

// The way back with a new backup of the unit as it is; `hook(step)` may set a fault. The Failure it ended with, or null.
async function restoreRun(session, original, hook = () => {}) {
  session.progress = hook;
  const now = await backupOf(session);
  try {
    await RLRestore.checkFiles(original, "ORIGINAL", now, "NOW");
    await RLRestore.restore(session, await RLRestore.planRestore(session, original, "ORIGINAL", now, "NOW"));
    return null;
  } catch (err) {
    if (!(err instanceof RLWire.Failure)) throw err;
    return err;
  }
}

/* A hook of `restoreRun` that sets one fault of the link, which then does not come back. `offset` null: the link is down at the first
   CHECK. Else in the WRITE of `area`: the piece at `offset` is the last one that arrives; with `unheard` the loader takes that piece and
   its reply is lost (the last piece of a stream: the loader has finished it, the host does not hear so). */
const cutIn = (area, offset, unheard = false) => {
  let set = false;
  return (step) => {
    const here = offset === null ? step.what === "check"
      : unheard ? step.what === "write" && step.area === area && step.done === offset
      : step.what === "check" && step.area === area && step.done === step.total;
    if (set || !here) return;
    set = true;
    if (offset === null) unit.fault("cut_at_request_of", {kind: "CHECK"});
    else if (unheard) unit.fault("reply_lost_of", {kind: "WRITE"});
    else unit.fault("cut_in_write", {offset});
    unit.fault("reopen_fails", {value: true});
  };
};

// The state read through `session` is what the chip files hold, and its sentence is the one of that content. The parts as one text.
async function readsAsHeld(session, start, installed) {
  const {sentence, noImage, unread, ...parts} = await readUnitState(session, AGAIN), real = held(start, installed), key = ORDER.map((area) => real[area]).join(" ");
  assert.deepEqual(parts, real, "the parts read from the unit against its chip files");
  assert.equal(noImage, null, "a board with an image");
  assert.ok(key in SENTENCE, `no sentence in this file for the chip content ${key}`);
  assert.equal(sentence, SENTENCE[key]);
  return key;
}

const lengthOf = (session, area) => RLRestore.streamsOf({"internal.bin": new Uint8Array(ORIGINAL.recordAt), "fpga.bin": new Uint8Array(0xC0000)},
  session.hello).find((stream) => stream.area === area).data.length;
const PIECES = {first: () => 0, middle: (length) => Math.floor(length / 2 / PIECE) * PIECE, last: (length) => Math.floor((length - 1) / PIECE) * PIECE};
/* What the chip files hold after a cut of the WRITE of each stream, by the engine. first, middle: that piece arrived, the next one did
   not; the loader erases nothing for the first piece alone. last: the loader took the last piece and its reply was lost; it writes the
   held bytes of a slot image and the vectors of an app and of the bootloader last, so only then the part is the original one. */
const AFTER_CUT = {
  fpga_a: {first: "ours ours ours", middle: "none ours ours", last: "original ours ours"},
  app: {first: "original ours ours", middle: "original none ours", last: "original original ours"},
  boot: {first: "original original ours", middle: "original original none", last: "original original original"},
};

for (const area of ORDER) {
  for (const [piece, offsetIn] of Object.entries(PIECES)) {
    test(`state: a cut in the stream of ${area} at its ${piece} piece, read at the next loader start, is what the flash holds`, async () => {
      const {start, installed, original} = await installedUnit(), first = await loaderStart();
      const cut = await restoreRun(first, original, cutIn(area, offsetIn(lengthOf(first, area)), piece === "last"));
      assert.ok(cut instanceof RLWire.Interrupted, String(cut));
      assert.equal(await readsAsHeld(await loaderStart(), start, installed), AFTER_CUT[area][piece]);
    });
  }
}

test("state: a second run that stops before its first write reads what the first run left, not nothing", async () => {
  const {start, installed, original} = await installedUnit(), first = await loaderStart();
  assert.ok(await restoreRun(first, original, cutIn("app", PIECES.middle(lengthOf(first, "app")))) instanceof RLWire.Interrupted);
  const second = await loaderStart(), left = chips();
  assert.ok(await restoreRun(second, original, cutIn(null, null)) instanceof RLWire.Interrupted);
  assert.deepEqual(chips(), left, "the second run wrote nothing");
  assert.equal(await readsAsHeld(await loaderStart(), start, installed), "original none ours");
});

test("state: a new session after a cut in the bootloader stream reads an unfinished bootloader where HELLO says original; the restore then ends whole", async () => {
  const {start, installed, original} = await installedUnit(), first = await loaderStart();
  assert.ok(await restoreRun(first, original, cutIn("boot", PIECES.middle(lengthOf(first, "boot")))) instanceof RLWire.Interrupted);
  await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false}); await unit.call({op: "reopen"});
  for (const open of [sessionOn, loaderStart]) {                         // the same run of the loader, then a new one
    const session = await open();
    assert.equal(session.hello.layout(), "original");
    assert.equal(await readsAsHeld(session, start, installed), "original original none");
    assert.equal(RLRestore.wholeFirmware(await readUnitState(session, AGAIN)), null);
  }
  const session = await loaderStart();
  assert.equal(await restoreRun(session, original), null);
  assert.equal(await readsAsHeld(session, start, installed), "original original original");
  assert.equal(RLRestore.wholeFirmware(await readUnitState(await loaderStart(), AGAIN)), "original");
});

test("state: a scope with our firmware alone", async () => {
  const {start, installed} = await installedUnit(), session = await loaderStart();
  assert.equal(await readsAsHeld(session, start, installed), "ours ours ours");
  assert.equal(RLRestore.wholeFirmware(await readUnitState(session, AGAIN)), "ours");
});

test("state: a scope with the original firmware alone", async () => {
  await originalUnit();
  const session = await sessionOn();
  assert.equal(await readsAsHeld(session, chips(), null), "original original original");
  assert.deepEqual(session.hello.unfinishedNames(), []);
});

await runCases();
