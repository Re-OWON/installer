// Cases of the page tests: a scope whose program is the loader itself behind a bootloader that the loader does not know (rl_page_rescue.js). A wrong
// step here leaves an owner with a scope that starts only the loader, or nothing. Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import RL from "./rl_page_state.js";
import RLRescue from "../common/rl_rescue.js";
import RLRestore from "../common/rl_restore.js";
import {blob, hex, lastWordFor} from "./ramloader_page_rig.mjs";
import {MemDir, blockedWith, bytesOf, fileOf, ok, originalUnit, owonCore, same, test, unit} from "./ramloader_page_harness.mjs";

const {ORIGINAL_APP, STAY_ON, DONE} = RLRescue, APP_AT = RLRestore.ORIGINAL.appAt, START_CODE_BYTES = 0x80;
const UNKNOWN_BOOTLOADER = 0x12345678;                               // a CRC-32 that is not in RLRestore.ORIGINAL.codeCrcs
const BACKUP = "The scope runs the Re:OWON loader in the place of its original app; OWON's update file puts that app back. First take a backup, or use the folder of an earlier one.";
const CHOOSE = "Choose OWON's update file for the model of this scope.";
const PRESS = "Press Write the original app. Leave the scope on and the cable in until the page says that it is done.";
const SEND = "You can send us report.txt and bootloader.bin from the backup folder as an issue on GitHub (see INSTALL.md).";
const WHOLE = "The original app of this scope is whole: switch the scope off and on, and it starts. Re:OWON is not installed on a scope with this bootloader.";
const SAVE_REPORT = "A backup saves report.txt, which you can send us as an issue on GitHub (see INSTALL.md).";
const LAST_STEP = "Writing the last part of the original app. This takes up to 3 minutes, and nothing moves here until it ends: it has not stopped.";

// An app with the length and the CRC-32 of the original one, its bytes made up, and OWON's update file with it; `other` is one byte off.
const APP = blob(ORIGINAL_APP.length, 7), words = new DataView(APP.buffer, APP.byteOffset);
words.setUint32(0, 0x20008000, true); words.setUint32(4, 0x0800C901, true);                // vectors that start an app at its place
words.setUint32(APP.length - 4, lastWordFor(RL, APP.subarray(0, -4), ORIGINAL_APP.crc32), true);
const {good, other} = owonCore(APP);

// What OWON's updater leaves of our update file behind an unknown bootloader.
const loaderInPlaceOfTheApp = () => originalUnit((internal) => {
  const image = Buffer.from(JSON.parse(spawnSync(process.argv[4], ["--info"], {encoding: "utf8"}).stdout).image, "hex");
  internal.fill(0xFF, APP_AT, RLRestore.ORIGINAL.recordAt);
  internal.writeUInt32LE(0x20002000, APP_AT); internal.writeUInt32LE(0x0800C809, APP_AT + 4);
  image.copy(internal, APP_AT + START_CODE_BYTES);
}, UNKNOWN_BOOTLOADER);

/* The page on `rig`, connected. After every change: the sentence of the unknown flash stands nowhere, and while the loader writes the page warns of leaving. */
async function connectedOn(rig) {
  const seen = {lines: new Set(), writing: 0};
  const c = new RL.Controller({serial: rig.serial, clock: rig.clock, folderSupported: true, download() {}, date: () => "2026-12-26T00:00:00+00:00", onChange: (s) => {
    if (!s.rescue) return;
    const texts = [JSON.stringify(s), RL.nextStep(s).text, ...Object.keys(RL.gates(s)).map((action) => RL.blockedBy(s, action))];
    assert.ok(!texts.some((text) => text?.includes(RL.UNKNOWN_FLASH)), "the sentence of a flash that nothing can be done for");
    if (s.busy !== "rescue" || s.progress?.what !== "write" || s.progress.done === s.progress.total) return;
    seen.writing++;
    assert.equal(RL.leaveWarning(s), STAY_ON);
    const said = RL.rescueProgress(s.progress);
    if (said) seen.lines.add(`${ORIGINAL_APP.length - s.progress.done}: ${said.line}`);
  }});
  ok(await rig.run(c.connect()));
  return Object.assign(c, {seen});
}
const step = (c) => [RL.nextStep(c.state).text, RL.nextControl(c.state)];
const appInFlash = () => bytesOf("internal", APP_AT, ORIGINAL_APP.length);
const reload = (rig) => { rig.serial.replug(); return connectedOn(rig); };

test("rescue: backup, OWON's file, write: the original app takes the place of the loader and the bootloader stays", async () => {
  const rig = await loaderInPlaceOfTheApp(), before = await bytesOf("internal", 0, APP_AT), c = await connectedOn(rig), dir = new MemDir();
  same(step(c), [BACKUP, "backupFolder"]);
  for (const action of ["install", "restore", "chooseRelease", "chooseFile"]) assert.ok(RL.blockedBy(c.state, action), `${action} is not offered`);
  ok(await rig.run(c.backupFolder(dir)));
  assert.ok(dir.files.has("report.txt") && hex(dir.files.get("bootloader.bin")) === before, "the files that the owner can send");
  same(step(c), [CHOOSE, "chooseRescueFile"]);
  ok(await c.chooseRescueFile(fileOf("Scope.upp", good)));
  same(step(c), [PRESS, "rescue"]);
  ok(await rig.run(c.rescue()));
  // one request at a time: the line stands from the reply before the last piece on, and that piece is the whole silent step
  same([...c.seen.lines], [`${ORIGINAL_APP.length % RL.WIRE.PIECE_BYTES}: ${LAST_STEP}`]);
  assert.ok(c.seen.writing > 400);
  same([await appInFlash(), await bytesOf("internal", 0, APP_AT)], [hex(APP), before]);
  same([...step(c), RL.leaveWarning(c.state)], [`${DONE} ${SEND}`, null, null]);
});

test("rescue: a file that does not hold the original app is refused, nothing is sent, and the right one is taken after it", async () => {
  const rig = await loaderInPlaceOfTheApp(), c = await connectedOn(rig);
  ok(await rig.run(c.backupFolder(new MemDir())));
  const sent = rig.written.length, refused = await c.chooseRescueFile(fileOf("other.upp", other));
  assert.ok(!refused.ok && refused.text.startsWith("other.upp is not OWON's update file") && refused.text.endsWith("nothing is sent."), refused.text);
  same([step(c), rig.written.length], [[CHOOSE, "chooseRescueFile"], sent]);
  blockedWith(await c.rescue(), "Choose OWON's update file first.");
  ok(await c.chooseRescueFile(fileOf("Scope.upp", good)));
  same(step(c), [PRESS, "rescue"]);
});

test("rescue: the page loaded again between the backup and the write takes the backup from its folder and goes on", async () => {
  const rig = await loaderInPlaceOfTheApp(), dir = new MemDir();
  ok(await rig.run((await connectedOn(rig)).backupFolder(dir)));
  const c = await reload(rig);
  same(step(c), [BACKUP, "backupFolder"]);
  ok(await rig.run(c.loadFolder(dir)));
  ok(await c.chooseRescueFile(fileOf("Scope.upp", good)));
  ok(await rig.run(c.rescue()));
  assert.equal(await appInFlash(), hex(APP));
});

test("rescue: behind the write a Connect of the same visit says that the app is back; a page loaded again says only that it is whole, and saves a report", async () => {
  const rig = await loaderInPlaceOfTheApp(), first = await connectedOn(rig);
  ok(await rig.run(first.backupFolder(new MemDir())));
  ok(await first.chooseRescueFile(fileOf("Scope.upp", good)));
  ok(await rig.run(first.rescue()));
  ok(await rig.run(first.connect()));
  assert.ok(step(first)[0].startsWith(DONE), step(first)[0]);
  const c = await reload(rig), dir = new MemDir();
  same(step(c), [`${WHOLE} ${SAVE_REPORT}`, null]);
  assert.ok(RL.blockedBy(c.state, "install") && !RL.blockedBy(c.state, "backupFolder"));
  ok(await rig.run(c.backupFolder(dir)));
  assert.ok(dir.files.has("report.txt"));
  same(step(c), [`${WHOLE} ${SEND}`, null]);
});

/* `run` on a unit whose HELLO says that the last step stopped: own_copy 2 in the byte 3 behind the area rows (ramloader/README.md "Over the loader's own copy";
   HELLO_TRAILER of rl_wire.js) in place of the 1 of the engine. The engine itself still holds the whole copy, so it refuses the repeat, which has no proof. */
async function withStoppedLastStep(run) {
  const reply = unit.changedReply, OWN = 3, HEAD = 9, COUNT_AT = 17, ROWS_AT = 18, ROW = 14;
  unit.changedReply = function (frame, request) {
    const out = Buffer.from(reply.call(this, frame, request)), at = HEAD + ROWS_AT + out[HEAD + COUNT_AT] * ROW + OWN;
    if (RL.KIND_NAMES[out[4] & 0x7F] !== "HELLO" || out[at] !== 1) return out;
    out[at] = 2;
    out.writeUInt32LE(RL.crc32(out.subarray(0, -4)), out.length - 4);
    return out;
  };
  try { await run(); } finally { unit.changedReply = reply; }
}

test("rescue: while nothing in the flash starts, no sentence of the page lets the scope be switched off: at Connect, behind a refusal and behind a lost link", () =>
  withStoppedLastStep(async () => {
    const rig = await loaderInPlaceOfTheApp(), c = await connectedOn(rig), said = [];
    const nothingLetsGo = (warning) => {
      const {state: s} = c, texts = [JSON.stringify(s), RL.nextStep(s).text, RL.leaveHeading(s), RL.leaveWarning(s), c.unitNow(), ...Object.keys(RL.gates(s)).map((action) => RL.blockedBy(s, action))];
      for (const text of texts) assert.ok(!/may be switched off|switch (the scope|it) off and on/i.test(text ?? ""), text);
      assert.equal(RL.leaveWarning(s), warning);
      said.push(RL.nextStep(s).text);
    };
    const {LEFT, LEFT_TEXT} = RLRescue;
    nothingLetsGo(LEFT_TEXT[LEFT.NOTHING_STARTS]);
    for (const action of ["backupFolder", "install", "restore", "readState"]) assert.ok(RL.blockedBy(c.state, action), `${action} is not offered`);
    ok(await c.chooseRescueFile(fileOf("Scope.upp", good)));
    assert.equal((await rig.run(c.rescue())).ok, false);
    nothingLetsGo(LEFT_TEXT[LEFT.NOTHING_STARTS]);
    await unit.fault("cut_at_request_of", {kind: "CHECK"}); await unit.fault("reopen_fails", {value: true});
    assert.equal((await rig.run(c.rescue())).ok, false);
    nothingLetsGo(LEFT_TEXT[LEFT.NOT_KNOWN]);
    same(said, ["Choose OWON's update file for the model of this scope: the write of the original app must be repeated.",
      "Press Write the original app: the write is repeated.", "Leave the scope on, wait 3 minutes, check the cable, then press Connect and choose the scope again."]);
  }));
