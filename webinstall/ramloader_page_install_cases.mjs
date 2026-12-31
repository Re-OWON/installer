// Cases of the page tests: the user presses Install: the bootloader, the order, a cut, the first install, the end sentences.
// Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import RL from "./rl_page_state.js";
import {hex, blob, appBlob, bootBlob, fpgaBlob} from "./ramloader_page_rig.mjs";
import {plain, test, same, PIECE, bytesOf, fileOf, controllerOn, ok, blockedWith, connectedPage, provenPage, asked, bootPage,
  RELEASE_WORDS, kindsSent, RESTARTED, NEW_IMAGE, SWITCHED_OFF, NO_ANSWER, RESTORE_HINT, NO_FIRMWARE, REST_LEFT, originalUnit, unit, MemDir, choosePart, chooseToInstall, releaseFile, releaseBytes, changedCore, RELEASE} from "./ramloader_page_harness.mjs";

test("controller: no bootloader write without its confirmation; the confirmation is used up by one try", async () => {
  const {rig, c} = await provenPage(), image = bootBlob(4000, 42);
  ok(await c.chooseRelease(releaseFile({boot: image})));
  const before = await asked(rig);
  blockedWith(await c.install(), "risk of writing the bootloader");
  assert.deepEqual(await asked(rig), before);
  ok(c.setBootConfirmed(true));
  assert.equal(c.state.bootConfirmed, true);
  ok(c.removeRelease());
  assert.equal(c.state.bootConfirmed, false);
  ok(await c.chooseRelease(releaseFile({boot: image})));
  assert.equal(c.state.bootConfirmed, false, "a new file needs a new confirmation");
  ok(c.setBootConfirmed(true));
  ok(await rig.run(c.install()));
  assert.equal(await bytesOf("boot", 0, 4000), hex(image));
  assert.equal((await unit.query("executed")).COMMIT, 1);
  assert.deepEqual([c.state.bootConfirmed, c.state.backup, c.state.link, c.state.afterCommit, c.state.files], [false, "stale", "none", false, {}]);
  assert.equal(c.state.written[0].area, "boot");
  assert.equal(c.state.ended, `Installed and read back: the bootloader, the app, FPGA slot B, FPGA slot A. ${NEW_IMAGE}`);
  same([...c.watch.warnings], ["The bootloader is being written: leaving now, or unplugging the scope, can leave it unable to start.",
    "A write is running: leaving now, or unplugging the scope, leaves an area of the flash unfinished."]);
  same(c.watch.commit, [false, true, false]);
  assert.equal(RL.nextStep(c.state).id, "done");
});

// Behind a bootloader that was confirmed in a session without the backup proof: the app and FPGA slot A are owed, a new backup and Install write them.
async function writesTheRest(rig, c) {
  assert.deepEqual([c.state.unwritten, c.state.afterCommit, c.state.backup, Object.keys(c.state.files)], ["app", false, "stale", ["app", "fpga_b", "fpga_a"]]);
  same(RL.nextStep(c.state), {id: "backup", text: REST_LEFT});
  ok(await rig.run(c.backupFolder(new MemDir())));
  ok(await rig.run(c.install()));
  assert.equal(c.state.ended, `Installed and read back: the app, FPGA slot B, FPGA slot A. ${NEW_IMAGE}`);
  assert.deepEqual([(await unit.query("executed")).COMMIT, kindsSent(rig).filter((kind) => kind === "RESET").length], [1, 1]);
  assert.deepEqual([c.state.link, c.state.files, RL.nextStep(c.state).id], ["none", {}, "done"]);
}

test("controller boot: no answer on the way back, then Connect finds the bootloader written: the CRC-32 equals the file's, the warning ends there, the app is owed", async () => {
  const {rig, c, image} = await bootPage(5000, 26);
  await unit.fault("reply_lost_of", {kind: "COMMIT"});
  await unit.fault("reopen_fails", {value: true});
  const failed = await rig.run(c.install());
  assert.equal(failed.ok, false);
  assert.ok(failed.text.includes("not known") && failed.text.includes("Do not restart the scope or switch it off"), failed.text);
  assert.deepEqual([c.state.link, c.state.afterCommit], ["lost", true]);
  assert.equal(RL.nextStep(c.state).id, "connect");
  await unit.fault("reopen_fails", {value: false});
  await unit.fault("no_kind_faults");
  ok(await rig.run(c.connect()));
  assert.equal(await bytesOf("boot", 0, 5000), hex(image));
  const executed = await unit.query("executed");
  assert.deepEqual([executed.COMMIT, (executed.RESET || 0) + (executed.OFF || 0)], [1, 0]);
  assert.deepEqual([c.state.afterCommit, c.state.link], [false, "connected"]);
  assert.equal(c.state.written[0].area, "boot");
  await writesTheRest(rig, c);
});

// The scope restarted or was switched off behind an install and the user started the loader on it again: connected, with `dir` as the backup.
async function loaderOnAgain(rig, c, dir = new MemDir()) {
  assert.equal(c.state.link, "none");
  await unit.call({op: "restart"});
  rig.serial.replug();
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.backupFolder(dir)));
}

const endKinds = (rig) => kindsSent(rig).filter((kind) => ["RESET", "OFF"].includes(kind));

test("end: slot A written, the link lost in the drive, the drive written after a new Connect: the scope restarts, as after the next install", async () => {
  const {rig, c} = await provenPage(), dir = new MemDir(), drive = () => fileOf("d.bin", blob(150000, 104));
  ok(await rig.run(c.backupFolder(dir)));
  ok(await choosePart(c, "fpga_a", fpgaBlob(70000, 103))); ok(await c.chooseFile("drive", drive()));
  await unit.fault("cut_in_write", {offset: 70 * PIECE});        // behind the end of the image for slot A
  await unit.fault("reopen_fails", {value: true});
  assert.equal((await rig.run(c.install())).ok, false);
  assert.deepEqual([c.state.link, Object.keys(c.state.files), endKinds(rig)], ["lost", ["drive"], []]);
  await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false});
  rig.serial.replug();
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.loadFolder(dir)));
  ok(await rig.run(c.install()));
  assert.deepEqual([endKinds(rig), c.state.ended], [["RESET"], `Installed and read back: the drive. ${RESTARTED}`]);
  await loaderOnAgain(rig, c);
  ok(await c.chooseFile("drive", drive()));
  ok(await rig.run(c.install()));
  assert.deepEqual([endKinds(rig), c.state.ended], [["RESET", "RESET"], `Installed and read back: the drive. ${RESTARTED}`]);
});

test("controller: a double click sends once, a blocked action sends nothing", async () => {
  const {rig, c} = await provenPage(), image = fpgaBlob(150000, 46);
  await choosePart(c, "fpga_a", image);
  const first = c.install();
  assert.equal(c.state.busy, "install", "busy is set before the first await");
  const second = c.install(), third = c.backupFolder(new MemDir()), fourth = c.chooseRelease(releaseFile());
  for (const click of [await second, await third, await fourth]) blockedWith(click, "still running");
  assert.equal(c.state.error, null);
  ok(await rig.run(first));
  assert.equal(c.state.busy, null);
  assert.equal((await unit.query("executed")).PROOF, 1);
  same(await unit.query("programmed"), [["fpga_a", 65536], ["fpga_a", 131072], ["fpga_a", 0]]);
  assert.equal(await bytesOf("fpga_a", 0, image.length), hex(image));
  assert.ok(c.watch.warnings.size === 1 && [...c.watch.warnings][0].includes("unfinished"));
  await loaderOnAgain(rig, c);
  const idle = await asked(rig);
  blockedWith(await c.install(), "No release file is chosen");
  const cold = controllerOn(rig), sentBefore = rig.written.length;
  for (const call of [() => cold.readState(), () => cold.backupFolder(new MemDir()), () => cold.backupDownload(), () => cold.install()]) {
    blockedWith(await call(), "not connected");
  }
  assert.equal(rig.written.length, sentBefore);
  assert.deepEqual(await asked(rig), idle);
});

test("controller: after the restart a new backup is asked for; the old one is no proof behind an app write, behind a drive write it is", async () => {
  const {rig, c, dir: first} = await provenPage();
  const connectAgain = async () => { await unit.call({op: "restart"}); rig.serial.replug(); ok(await rig.run(c.connect())); };
  ok(await c.chooseFile("drive", fileOf("d.bin", blob(5000, 47))));
  ok(await rig.run(c.install()));
  assert.deepEqual([c.state.backup, c.state.link], ["stale", "none"]);
  await connectAgain();
  assert.equal(RL.nextStep(c.state).id, "backup");
  ok(await rig.run(c.loadFolder(first)));
  assert.equal(c.state.backup, "proven");
  await choosePart(c, "fpga_a", fpgaBlob(70000, 48)); await choosePart(c, "app", appBlob(3000, 49));
  ok(await rig.run(c.install()));
  assert.deepEqual([c.state.backup, c.state.link], ["stale", "none"]);
  assert.deepEqual(c.state.written.map((w) => w.area), ["app", "fpga_a"]);
  assert.deepEqual(c.state.files, {});
  assert.equal(c.state.ended, `Installed and read back: the app, FPGA slot A. ${NEW_IMAGE}`);
  await connectAgain();
  assert.equal((await rig.run(c.loadFolder(first))).ok, false);
  await c.chooseFile("drive", fileOf("d.bin", blob(100, 50)));
  blockedWith(await c.install(), "The scope was written after this backup");
  assert.equal(RL.nextStep(c.state).id, "backup");
  const dir = new MemDir();
  ok(await rig.run(c.backupFolder(dir)));
  assert.equal(c.state.backup, "proven");
  ok(await rig.run(c.install()));
});

// ---- Install: the first install on the original flash, the way on after a cut behind the bootloader

const BOOT_THERE = "The bootloader of this file was in the scope already and was not written again.";

async function firstInstallPage(change) {
  const rig = await originalUnit(change), c = controllerOn(rig), app = appBlob(30000, 91), boot = bootBlob(9000, 92);
  ok(await rig.run(c.connect()));
  return {rig, c, app, boot};
}

test("install: an update with one file on a scope with our firmware leaves the bootloader, writes the app and FPGA slot A and ends with a restart", async () => {
  const {rig, c} = await provenPage(), upp = releaseBytes({app: appBlob(31000, 95), fpga_a: fpgaBlob(21000, 96)});
  await chooseToInstall(c);
  ok(await rig.run(c.install()));
  await loaderOnAgain(rig, c);
  assert.equal(c.state.unit.layout, "ours");
  const before = kindsSent(rig).length;
  ok(await c.chooseRelease(fileOf(RELEASE, upp)));
  assert.equal(RL.nextStep(c.state).id, "confirmBoot");
  ok(c.setBootConfirmed(true));
  assert.equal(RL.nextStep(c.state).id, "install");
  ok(await rig.run(c.install()));
  same(RL.nextStep(c.state), {id: "done", text: `Installed and read back: the app, FPGA slot B, FPGA slot A. ${BOOT_THERE} ${NEW_IMAGE}`});
  for (const area of ["app", "fpga_b", "fpga_a"]) {
    const {data} = RL.sourceBytes("REOWON.UPP", upp, area);
    assert.equal(await bytesOf(area, 0, data.length), hex(data), area);
  }
  const sent = kindsSent(rig).slice(before);
  assert.ok(!sent.some((kind) => ["BOOT", "COMMIT"].includes(kind)));
  assert.deepEqual([sent.at(-1), sent.includes("OFF")], ["RESET", false]);
  assert.deepEqual([c.state.link, c.state.unwritten, c.state.files, c.state.release], ["none", null, {}, null]);
});

test("install: a cut behind the bootloader keeps the warning, a new backup and Install write the rest and switch the scope off", async () => {
  const {rig, c, app, boot} = await firstInstallPage();
  ok(await rig.run(c.backupFolder(new MemDir())));
  await chooseToInstall(c, {app, boot});
  await unit.fault("cut_in_write", {offset: 2 * PIECE});
  await unit.fault("reopen_fails", {value: true});
  assert.equal((await rig.run(c.install())).ok, false);
  assert.deepEqual(endKinds(rig), []);
  assert.deepEqual([c.state.link, c.state.unwritten, Object.keys(c.state.files)], ["lost", "app", ["app", "fpga_b", "fpga_a"]]);
  assert.equal(RL.leaveWarning(c.state), NO_FIRMWARE);
  await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false});
  ok(await rig.run(c.connect()));
  assert.equal(RL.nextStep(c.state).text, REST_LEFT);
  ok(await rig.run(c.backupFolder(new MemDir())));
  ok(await rig.run(c.install()));
  assert.equal(RL.nextStep(c.state).text, `Installed and read back: the app, FPGA slot B, FPGA slot A. ${SWITCHED_OFF} ${RESTORE_HINT}`);
  assert.equal(await bytesOf("app", 0, app.length), hex(app));
  assert.equal(RL.leaveWarning(c.state), null);
  assert.equal(kindsSent(rig).at(-1), "OFF");
});

test("install: the link ends before the loader has OFF: the page does not say that the scope is off, and the next install still switches it off", async () => {
  const {rig, c, app, boot} = await firstInstallPage();
  ok(await rig.run(c.backupFolder(new MemDir())));
  await chooseToInstall(c, {app, boot});
  await unit.fault("cut_at_request_of", {kind: "OFF"});
  ok(await rig.run(c.install()));
  assert.equal(c.state.ended, `Installed and read back: the bootloader, the app, FPGA slot B, FPGA slot A. ${NO_ANSWER}`);
  assert.deepEqual([(await unit.query("executed")).OFF, await unit.query("gone"), c.state.link], [undefined, false, "none"]);
  await unit.fault("no_kind_faults");
  rig.serial.replug();
  ok(await rig.run(c.connect()));                                  // the loader still runs, and the FPGA image of the original firmware
  ok(await rig.run(c.backupFolder(new MemDir())));
  ok(await c.chooseFile("drive", fileOf("d.bin", blob(5000, 105))));
  ok(await rig.run(c.install()));
  assert.deepEqual([(await unit.query("executed")).OFF, c.state.ended], [1, `Installed and read back: the drive. ${SWITCHED_OFF}`]);
});

test("sentences: other bytes in the page of the start code, and no port chosen", async () => {
  const {rig, c, app, boot} = await firstInstallPage((internal) => { internal[0xC010] = 0x55; });
  ok(await rig.run(c.backupFolder(new MemDir())));
  await chooseToInstall(c, {app, boot});
  const programmed = await unit.query("programmed");
  assert.equal((await rig.run(c.install())).text, "The page of the flash at 0x0800c000 holds data the installer does not know, and the first install " +
    "needs that page: nothing was written, the scope keeps its original firmware.");
  same(await unit.query("programmed"), programmed);
  assert.deepEqual([c.state.link, c.state.afterCommit, c.state.unwritten], ["connected", false, null]);
  assert.ok(!RL.NOT_RUNNING.includes("not running") && plain(RL.NOT_RUNNING).startsWith("No port was chosen"));
  assert.ok(RL.refusalSentence(14, RL.KINDS.COMMIT, 0).includes("not ready"));
});

// ---- Install with the bootloader that the scope has already

// A first install of the release file with the parts `files` whose link is cut at the first WRITE at or behind offset `cutAt`, after its bootloader; then a page opened anew, connected
// and with a new backup. `since()` = the requests that this page sent, by kind (the counts of the unit begin anew at its restart).
async function pageAfterCut(files, cutAt) {
  const {rig, c: first} = await firstInstallPage();
  ok(await rig.run(first.backupFolder(new MemDir())));
  await chooseToInstall(first, files);
  await unit.fault("cut_in_write", {offset: cutAt});
  await unit.fault("reopen_fails", {value: true});
  assert.equal((await rig.run(first.install())).ok, false);
  assert.deepEqual([first.state.link, first.state.afterCommit], ["lost", false]);
  await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false});
  const sent = rig.written.length, c = controllerOn(rig);
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.backupFolder(new MemDir())));
  const since = () => {
    const kinds = kindsSent(rig).slice(sent);
    return Object.fromEntries(["BOOT", "COMMIT", "WRITE", "RESET", "OFF"].map((kind) => [kind, kinds.filter((k) => k === kind).length]));
  };
  return {rig, c, since};
}

test("install: the same files after a cut behind the bootloader write all but the bootloader and end as a first install in one run", async () => {
  const files = {boot: bootBlob(9000, 92), app: appBlob(30000, 91), fpga_a: fpgaBlob(20000, 93)};
  const {rig, c, since} = await pageAfterCut(files, 2 * PIECE);
  await chooseToInstall(c, files);
  ok(await rig.run(c.install()));
  same(RL.nextStep(c.state), {id: "done", text: `Installed and read back: the app, FPGA slot B, FPGA slot A. ${BOOT_THERE} ${SWITCHED_OFF} ${RESTORE_HINT}`});
  for (const [area, bytes] of Object.entries(files)) assert.equal(await bytesOf(area, 0, bytes.length), hex(bytes), area);
  const {BOOT, COMMIT, WRITE, RESET, OFF} = since();
  assert.deepEqual([BOOT, COMMIT, WRITE > 0, RESET, OFF], [0, 0, true, 0, 1]);
  assert.deepEqual(c.state.written.map((w) => w.area), ["app", "fpga_b", "fpga_a"]);
  assert.deepEqual([c.state.link, c.state.unwritten, c.state.afterCommit, c.state.backup, c.state.files, c.state.bootConfirmed],
    ["none", null, false, "stale", {}, false]);
});

test("install: the release file stays chosen while one of its parts is left and is dropped with the last one", async () => {
  const {rig, c} = await firstInstallPage(), kept = () => [c.state.release && c.state.release.name, Object.keys(c.state.files), !!c.loaderImage];
  ok(await rig.run(c.backupFolder(new MemDir())));
  await chooseToInstall(c, {fpga_a: fpgaBlob(70000, 97)});
  await unit.fault("cut_in_write", {offset: 20 * PIECE});                     // behind the end of the app
  await unit.fault("reopen_fails", {value: true});
  assert.equal((await rig.run(c.install())).ok, false);
  assert.deepEqual([kept(), c.state.unwritten], [[RELEASE, ["fpga_a"], true], "rest"]);
  await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false});
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.backupFolder(new MemDir())));
  assert.deepEqual(kept(), [RELEASE, ["fpga_a"], true]);
  ok(await rig.run(c.install()));
  assert.deepEqual(kept(), [null, [], false]);
});

test("install: the drive alone on a scope without an app: written, not restarted, the release file is asked for and then installed", async () => {
  const {rig, c, since} = await pageAfterCut({boot: bootBlob(9000, 92), app: appBlob(30000, 91)}, 2 * PIECE);
  ok(await c.chooseFile("drive", fileOf("drive.bin", blob(5000, 98))));
  ok(await rig.run(c.install()));
  const ended = "Installed and read back: the drive. The scope did not restart, because the app is not whole: the scope may be switched off (it then " +
    `starts the Re:OWON bootloader, which finds no app and waits in rescue mode). Next, choose ${RELEASE_WORDS.hds307s} in step 1 and press Install.`;
  same(RL.nextStep(c.state), {id: "chooseFiles", text: ended});
  assert.deepEqual([c.state.link, c.state.unwritten, c.state.error, RL.leaveWarning(c.state)], ["connected", "app", null, NO_FIRMWARE]);
  assert.deepEqual([since().RESET, since().OFF], [0, 0]);
  ok(await rig.run(c.backupFolder(new MemDir())));
  ok(await c.chooseFile("drive", fileOf("drive.bin", blob(5000, 98))));
  blockedWith(await rig.run(c.install()), `The scope has no complete firmware: choose ${RELEASE_WORDS.hds307s} in step 1.`);
  ok(c.removeFile("drive"));
  await chooseToInstall(c);
  ok(await rig.run(c.install()));
  assert.equal(RL.nextStep(c.state).text, `Installed and read back: the app, FPGA slot B, FPGA slot A. ${BOOT_THERE} ${SWITCHED_OFF} ${RESTORE_HINT}`);
  assert.deepEqual([since().RESET, since().OFF], [0, 1]);
});

// ---- the battery value beside an error

const TOO_LOW = "The battery is too low to write flash: leave the scope on the charger, then start the step again.";
const setBattery = (mv) => unit.call({op: "unit", set: {battery_mv: mv}});
const statusRequests = (rig) => kindsSent(rig).filter((kind) => kind === "STATUS").length;

// A page with a proven backup whose install is about to be refused: the battery fell after Connect.
async function pageWithLowBattery() {
  const {rig, c} = await provenPage();
  ok(await choosePart(c, "fpga_a", fpgaBlob(70000, 94)));
  assert.equal(c.state.unit.batteryMv, 4000);
  await setBattery(3000);
  return {rig, c};
}

test("battery: any failed action on an open link reads it again; an action that the gates block sends nothing", async () => {
  const {rig, c} = await connectedPage();
  await setBattery(3100);
  assert.equal((await rig.run(c.loadFolder(new MemDir()))).ok, false);
  assert.ok(c.state.error.text.includes("No finished backup"), c.state.error.text);
  assert.equal(c.state.unit.batteryMv, 3100);
  const sent = rig.written.length;
  blockedWith(await c.install(), "Take a backup first");
  assert.equal(rig.written.length, sent);
});

test("battery: a STATUS without an answer keeps the first sentence; the link is lost, Connect goes on", async () => {
  const {rig, c} = await pageWithLowBattery(), {session} = c, {endOf} = session;
  session.endOf = async (plan) => { const end = await endOf.call(session, plan); await unit.fault("reply_lost_of", {kind: "STATUS"}); return end; };   // behind the STATUS before the first write
  assert.equal((await rig.run(c.install())).text, TOO_LOW);
  assert.deepEqual([c.state.unit, c.state.error.text, c.state.link, c.state.backup, c.state.busy], [null, TOO_LOW, "lost", "none", null]);
  assert.equal(c.state.error.todo, RL.nextStep(c.state).text);
  await unit.fault("no_kind_faults");
  ok(await rig.run(c.connect()));
  assert.equal(c.state.unit.batteryMv, 3000);
});

test("battery: a lost link sends nothing more", async () => {
  const {rig, c} = await provenPage();
  ok(await choosePart(c, "fpga_a", fpgaBlob(150000, 97)));
  const before = statusRequests(rig);
  await unit.fault("cut_in_write", {offset: 70 * PIECE}); await unit.fault("reopen_fails", {value: true});
  assert.equal((await rig.run(c.install())).ok, false);
  assert.deepEqual([c.state.link, c.state.unit, statusRequests(rig)], ["lost", null, before + 1]);      // the one before the first write
});

test("battery: a bootloader that is in the scope already does not bring back the value of Connect", async () => {
  const {rig, c} = await provenPage(), shown = new Set(), told = c.onChange;
  await chooseToInstall(c);
  ok(await rig.run(c.install()));
  await loaderOnAgain(rig, c);
  await setBattery(3000);
  ok(await c.chooseFile("drive", fileOf("drive.bin", blob(5000, 98))));
  assert.equal((await rig.run(c.install())).text, TOO_LOW);
  assert.equal(c.state.unit.batteryMv, 3000);
  ok(c.removeFile("drive"));
  await chooseToInstall(c);
  c.onChange = (s) => { told(s); shown.add(s.unit.batteryMv); };
  assert.equal((await rig.run(c.install())).text, TOO_LOW);
  same([[...shown], Object.keys(c.state.files)], [[3000], ["app", "fpga_b", "fpga_a"]]);
});

// ---- the row "Unfinished" after an action

const SLOT_A = "FPGA slot A";

// A page whose install of FPGA slot A was refused in the middle of its WRITE: a piece arrived damaged.
async function pageWithHalfSlotA() {
  const {rig, c} = await provenPage();
  ok(await choosePart(c, "fpga_a", fpgaBlob(150000, 99)));
  assert.equal(RL.unfinishedText(c.state), "nothing");
  await unit.fault("stream_glitch", {command: "WRITE", offset: 70 * PIECE, mask: 1});
  assert.ok((await rig.run(c.install())).text.includes("CRC-32"));
  same(await unit.query("unfinished"), ["fpga_a"]);
  return {rig, c};
}

test("unfinished: Read state shows what the loader says now", async () => {
  const {rig, c} = await pageWithHalfSlotA();
  c.showStatus({...c.state.status, unfinished: 0});                             // the page is behind the unit
  assert.equal(RL.unfinishedText(c.state), "nothing");
  ok(await rig.run(c.readState()));
  assert.equal(RL.unfinishedText(c.state), SLOT_A);
});

// ---- the next step after a refusal for the battery

const CHARGE = "The battery was too low to write flash: leave the scope connected until it is charged.";
const BOOT_OWED = "The bootloader on the scope is not the file's, it may be half written: do not switch the scope off.";
const nextText = (c) => RL.nextStep(c.state).text;

test("battery low: the next step is to charge the connected scope, then Install; the sentence goes when Install is pressed again", async () => {
  const {rig, c} = await pageWithLowBattery();
  assert.equal((await rig.run(c.install())).text, TOO_LOW);
  same(RL.nextStep(c.state), {id: "install", text: `${CHARGE} Then press Install again.`});
  assert.equal(c.state.error.todo, nextText(c));
  assert.equal(RL.blockedBy(c.state, "install"), null);
  ok(await rig.run(c.readState()));
  assert.ok(nextText(c).startsWith(CHARGE), "another action does not end it");
  await setBattery(4000);
  await unit.fault("stream_glitch", {command: "CHECK", offset: 0, mask: 1});
  const again = c.install();
  assert.equal(c.state.batteryLow, false, "gone at the press, not at the end");
  assert.ok((await rig.run(again)).text.includes("CRC-32"));
  assert.equal(nextText(c), "Press Install: the files are written and read back.", "another refusal says nothing about the battery");
  ok(await rig.run(c.install()));
  assert.equal(RL.nextStep(c.state).id, "done");
});

test("battery low: a bootloader that is owed keeps its warning in front", async () => {
  const {rig, c, image} = await bootPage(5000, 44);
  await unit.call({op: "model", set: {commit_fault: true}});
  assert.equal((await rig.run(c.install())).ok, false);
  await unit.call({op: "model", set: {commit_fault: false}});
  await setBattery(3000);
  ok(c.setBootConfirmed(true));
  assert.equal((await rig.run(c.install())).text, TOO_LOW);
  assert.deepEqual([c.state.afterCommit, c.state.link], [true, "connected"]);
  assert.equal(nextText(c), `${BOOT_OWED} ${CHARGE} Confirm the risk of writing the bootloader, then press Install again.`);
  await setBattery(4000);
  ok(c.setBootConfirmed(true));
  ok(await rig.run(c.install()));
  assert.equal(await bytesOf("boot", 0, image.length), hex(image));
});

// The fault: the page reads another byte than the firmware and tells a wrong kind of display. The addresses are the firmware's own.
function kindsOfDisplay() {
  const constant = (file, name) => Number(new RegExp(`const ${name}: \\w+ = (0x[0-9A-F_]+);`).exec(
    readFileSync(new URL(`../firmware/mcu/scope-core/src/${file}`, import.meta.url), "utf8"))[1].replaceAll("_", ""));
  const area = constant("fe.rs", "MASTER_ADDR") - 0x08000000;
  const [type1, type2, letter, voltage] = ["TYPE_1", "TYPE_2", "LETTER", "VOLTAGE"].map((name) => area + constant("display_id.rs", name));
  const U = 0x55, Z = 0x5A;
  for (const [marks, kind] of [[{[type1]: 1}, "type 1"], [{[type2]: 1}, "type 2"], [{[letter]: U, [voltage]: 86}, "U, stored voltage value 86"],
    [{[letter]: Z}, "Z"], [{}, "unknown"], [{[type1]: 1, [letter]: U}, "type 1"]]) {
    const internal = Object.assign(new Uint8Array(area + 0x800), marks);
    assert.equal(RL.displayKind(internal).text, `Display kind of this scope: ${kind}.`);
  }
}

// The fault: an install on a scope whose display was never tried, which may leave it with a dark or wrong screen and nobody asked.
async function displayOfType2(core) {
  const rig = await originalUnit((internal) => internal.set([0, 1], RL.DISPLAY_AT.type1)), c = controllerOn(rig, {}, core);
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.backupFolder(new MemDir())));
  await chooseToInstall(c);
  assert.equal(c.state.gate.display.text, "Display kind of this scope: type 2.");
  const before = await asked(rig);
  blockedWith(await rig.run(c.install()), "This display kind has not been tested on a real scope yet");
  assert.deepEqual(await asked(rig), before);
  assert.deepEqual([core.nextStep(c.state).id, core.nextControl(c.state)], ["confirmQuestion", "questionConfirm"]);
  assert.equal(core.blockedBy(c.state, "restore"), "Choose the folder of the original backup first.", "the way back does not ask");
  ok(c.setQuestionConfirmed(true));
  ok(await rig.run(c.install()));
  assert.equal(c.state.ended, `Installed and read back: the bootloader, the app, FPGA slot B, FPGA slot A. ${SWITCHED_OFF} ${RESTORE_HINT}`);
}
test("display: an install on a display of type 2 is asked about before the first write, and goes on with a yes", async () => {
  kindsOfDisplay();
  await displayOfType2(RL);
});
test("display, a changed page: without the question its case fails", async () => {
  const silent = changedCore("[!questionAsked(s) || s.questionConfirmed, confirmFirst(s.gate?.questions ?? [])], ", "");
  await assert.rejects(displayOfType2(silent), (err) => err instanceof assert.AssertionError && err.actual[0] === true);
});

// The fault: an install on a scope whose original FPGA image nobody compared with ours, which may drive pins of another board, and nobody asked.
test("original image: one that is not known is asked about before the first write, in one go with the display", async () => {
  const rig = await originalUnit((internal, fpga) => { internal.set([0, 1], RL.DISPLAY_AT.type1); fpga[5000] ^= 1; }), c = controllerOn(rig);
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.backupFolder(new MemDir())));
  await chooseToInstall(c);
  const before = await asked(rig), [display, image] = c.state.gate.questions.map(({text}) => text);
  assert.equal(c.state.gate.questions.length, 2);
  assert.equal(display, RL.UNTESTED_DISPLAY);
  assert.match(image, /^This installer does not know the original FPGA image of this scope \(CRC-32 [0-9A-F]{8}\)/);
  blockedWith(await rig.run(c.install()), `${display}. ${image}: confirm first`);
  assert.deepEqual(await asked(rig), before);
  ok(c.setQuestionConfirmed(true));
  ok(await rig.run(c.install()));
});
