// Cases of the page tests: a scope whose program is the loader itself behind a bootloader that the loader does not know (rl_page_rescue.js). A wrong
// step here leaves an owner with a scope that starts only the loader, or nothing. Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import RLRescue from "../common/rl_rescue.js";
import RLRestore from "../common/rl_restore.js";
import {hex, LAST_STEP_PAGE, loaderForAnApp, madeUpOriginalApp, owonFiles, UNKNOWN_BOOTLOADER} from "./ramloader_page_rig.mjs";
import {MemDir, blockedWith, bytesOf, fileOf, ok, originalUnit, same, test, unit} from "./ramloader_page_harness.mjs";

const {ORIGINAL_APP, LEFT, LEFT_TEXT, STAY_ON, DONE} = RLRescue, APP_AT = RLRestore.ORIGINAL.appAt;
const BACKUP = "The scope runs the Re:OWON loader in the place of its original app; OWON's update file puts that app back. First take a backup, or use the folder of an earlier one.";
const CHOOSE = "Choose OWON's update file for the model of this scope.";
const PRESS = "Press Write the original app. Leave the scope on and the cable in until the page says that it is done.";
const SEND = "You can send us report.txt and bootloader.bin from the backup folder as an issue on GitHub (see INSTALL.md).";
const WHOLE = "The original app of this scope is whole: switch the scope off and on, and it starts. Re:OWON is not installed on a scope with this bootloader.";
const SAVE_REPORT = "A backup saves report.txt, which you can send us as an issue on GitHub (see INSTALL.md).";
const LAST_STEP = "Writing the last part of the original app. This takes up to 3 minutes, and nothing moves here until it ends: it has not stopped.";

const APP = madeUpOriginalApp(RL), {good, other} = owonFiles(APP);
const loaderInPlaceOfTheApp = () => originalUnit(loaderForAnApp(process.argv[4]), UNKNOWN_BOOTLOADER);

/* The page on `rig`, connected. After every change: the sentence of the unknown flash stands nowhere, and while the loader writes the page warns of leaving. */
async function connectedOn(rig) {
  const seen = {lines: new Set(), writing: 0};
  const c = new RL.Controller({serial: rig.serial, clock: rig.clock, folderSupported: true, download() {}, date: () => "2026-12-26T00:00:00+00:00", onChange: (s) => {
    if (!s.rescue) return;
    const texts = [JSON.stringify(s), RL.nextStep(s).text, ...Object.keys(RL.gates(s)).map((action) => RL.blockedBy(s, action))];
    assert.ok(!texts.some((text) => text?.includes(RL.UNKNOWN_FLASH)), "the sentence of a flash that nothing can be done for");
    if (s.busy !== "rescue" || s.progress?.what !== "write" || s.progress.done === s.progress.total) return;
    seen.writing++;
    assert.ok([STAY_ON, LEFT_TEXT[s.rescue.left]].includes(RL.leaveWarning(s)), RL.leaveWarning(s));        // behind a stop: what it left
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

const lastStepFault = (address) => unit.call({op: "unit", set: {page_fault: address}});
const REPEAT = ["Choose OWON's update file for the model of this scope: the write of the original app must be repeated.",
  "Press Write the original app: the write is repeated."];

/* A scope whose rescue stopped in its last step, on the page loaded again: a page of the flash takes nothing until lastStepFault("none"). The original app
   is there but for its first pages, nothing in the flash starts, and only the loader in the RAM can end the write. */
async function stoppedInTheLastStep() {
  const rig = await loaderInPlaceOfTheApp(), first = await connectedOn(rig);
  ok(await rig.run(first.backupFolder(new MemDir())));
  ok(await first.chooseRescueFile(fileOf("Scope.upp", good)));
  await lastStepFault(LAST_STEP_PAGE);
  assert.equal((await rig.run(first.rescue())).ok, false);
  const written = 12 * 2048, rest = ORIGINAL_APP.length - written;
  assert.equal(await bytesOf("internal", APP_AT + written, rest), hex(APP.subarray(written)), "the write stopped before its last step");
  return {rig, c: await reload(rig)};
}

test("rescue: the last step stopped: Connect, OWON's file, and the write goes again without a backup and to its end", async () => {
  const {rig, c} = await stoppedInTheLastStep();
  same(step(c), [REPEAT[0], "chooseRescueFile"]);
  ok(await c.chooseRescueFile(fileOf("Scope.upp", good)));
  same(step(c), [REPEAT[1], "rescue"]);
  await lastStepFault("none");
  ok(await rig.run(c.rescue()));
  assert.equal(await appInFlash(), hex(APP));
  same([...step(c), RL.leaveWarning(c.state)], [`${DONE} No report was saved with this write.`, null, null]);
});

test("rescue: while nothing in the flash starts, no sentence of the page lets the scope be switched off: at Connect, behind a refusal and behind a lost link", async () => {
  const {rig, c} = await stoppedInTheLastStep(), said = [];
  const nothingLetsGo = (warning) => {
    const {state: s} = c, texts = [JSON.stringify(s), RL.nextStep(s).text, RL.leaveHeading(s), RL.leaveWarning(s), c.unitNow(), ...Object.keys(RL.gates(s)).map((action) => RL.blockedBy(s, action))];
    for (const text of texts) assert.ok(!/may be switched off|switch (the scope|it) off and on/i.test(text ?? ""), text);
    assert.equal(RL.leaveWarning(s), warning);
    said.push(RL.nextStep(s).text);
  };
  nothingLetsGo(LEFT_TEXT[LEFT.NOTHING_STARTS]);
  for (const action of ["backupFolder", "install", "restore", "readState"]) assert.ok(RL.blockedBy(c.state, action), `${action} is not offered`);
  ok(await c.chooseRescueFile(fileOf("Scope.upp", good)));
  assert.equal((await rig.run(c.rescue())).ok, false);
  nothingLetsGo(LEFT_TEXT[LEFT.NOTHING_STARTS]);
  await unit.fault("cut_at_request_of", {kind: "CHECK"}); await unit.fault("reopen_fails", {value: true});
  assert.equal((await rig.run(c.rescue())).ok, false);
  nothingLetsGo(LEFT_TEXT[LEFT.NOT_KNOWN]);
  same(said, [...REPEAT, "Leave the scope on, wait 3 minutes, check the cable, then press Connect and choose the scope again."]);
});
