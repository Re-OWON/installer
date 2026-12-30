// Cases of the page tests: the user takes a backup or loads an earlier one: the files, their proof, nothing written before it.
// Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import {hex, blob, appBlob} from "./ramloader_page_rig.mjs";
import {raises, DATE, sessionOn, fresh, sha256, crcHex, test, same, bytesOf, fileOf, controllerOn, ok, blockedWith, connectedPage,
  asked, originalUnit, unit, DirectPort, MemDir, newUnit, DRIVE, SLOT_A, GAP, SLOT_B, choosePart} from "./ramloader_page_harness.mjs";

// ---- backup (DONE 1: backup ok, second backup and other unit, one wrong byte)
test("backup: five files with lengths from HELLO, CRC-32 and SHA-256 of the bytes in the unit, manifest last", async () => {
  await fresh();
  const dir = new MemDir(), session = await sessionOn();
  const record = await session.backup(new RL.FolderStore(dir));
  same([...dir.files.keys()].sort(), ["drive.bin", "fpga.bin", "internal.bin", "manifest.json", "option.bin"]);
  assert.equal(dir.log[dir.log.length - 1], "manifest.json");
  assert.equal(dir.log.length, 5);
  const manifest = JSON.parse(Buffer.from(dir.files.get("manifest.json")).toString());
  same(manifest, JSON.parse(JSON.stringify(record)));
  const INTERNAL = session.hello.row("internal").length;
  const sizes = {"internal.bin": INTERNAL, "option.bin": 48, "drive.bin": DRIVE, "fpga.bin": SLOT_A + GAP + SLOT_B};
  for (const [name, size] of Object.entries(sizes)) {
    const data = dir.files.get(name);
    assert.equal(data.length, size); assert.equal(manifest.files[name].length, size);
    assert.equal(manifest.files[name].crc32, crcHex(data)); assert.equal(manifest.files[name].sha256, sha256(data));
  }
  assert.equal(hex(dir.files.get("internal.bin")), await unit.query("bytes", {area: "internal", offset: 0, length: INTERNAL}));
  assert.equal(hex(dir.files.get("drive.bin")), await unit.query("bytes", {area: "drive", offset: 0, length: DRIVE}));
  same([manifest.chip_id, manifest.jedec_drive, manifest.jedec_fpga, manifest.date], ["0f300e04", "c84017", "c84015", DATE()]);
  same(manifest.files["fpga.bin"].parts.map((p) => p.area), ["fpga_a", "gap", "fpga_b"]);
  assert.equal(manifest.areas.drive.length, DRIVE);
  assert.equal(await RL.verifyBackup(await new RL.FolderStore(dir).readAll(), session.hello, "the folder", record.files), RL.crc32(dir.files.get("internal.bin")));
});

test("backup: a folder with a manifest is refused; another unit gives other file sizes; downloads give the same files, manifest last", async () => {
  await fresh();
  const dir = new MemDir(), session = await sessionOn();
  await session.backup(new RL.FolderStore(dir));
  await raises(RL.Failure, () => session.backup(new RL.FolderStore(dir)), "already holds a backup");
  // The engine has one area table: the unit with smaller chips is a HELLO whose rows for the last area of each chip name less. The CRC-32
  // the page compares each file with is the engine's own, over the length the page asks for.
  await fresh();
  await unit.call({op: "model", set: {area_lengths: {drive: 0x20000, fpga_b: 0x30000}}});
  const other = new MemDir(), manifest = await (await sessionOn(new DirectPort())).backup(new RL.FolderStore(other));
  const smaller = {"drive.bin": 0x20000, "fpga.bin": SLOT_A + GAP + 0x30000}, whole = {"drive.bin": DRIVE, "fpga.bin": SLOT_A + GAP + SLOT_B};
  for (const [name, length] of Object.entries(smaller)) {
    assert.ok(length < whole[name], name);
    assert.equal(dir.files.get(name).length, whole[name]);
    assert.equal(manifest.files[name].length, length);
    assert.equal(crcHex(other.files.get(name)), crcHex(dir.files.get(name).subarray(0, length)));
  }
  same([manifest.areas.drive.length, manifest.areas.fpga_b.length], [0x20000, 0x30000]);
  await fresh();
  const downloads = [], saved = await sessionOn();
  const record = await saved.backup(new RL.DownloadStore((name, data) => downloads.push([name, data])));
  same(downloads.map(([name]) => name), ["internal.bin", "option.bin", "drive.bin", "fpga.bin", "manifest.json"]);
  const chosen = await RL.readChosen(downloads.map(([name, data]) => ({name, arrayBuffer: async () => data.slice().buffer})));
  assert.equal(await RL.verifyBackup(chosen, saved.hello, "the chosen files", record.files), RL.crc32(chosen["internal.bin"]));
});

test("backup: one wrong byte in a read is found by the loader's second CRC, no manifest, and no proof from that folder", async () => {
  for (const [area, offset] of [["drive", 100], ["internal", 70000], ["opt", 3], ["fpga_b", 5]]) {
    await fresh();
    await unit.fault("read_glitch", {area, offset, mask: 0x10});
    const dir = new MemDir(), session = await sessionOn();
    await raises(RL.Failure, () => session.backup(new RL.FolderStore(dir)), "not trusted", "No manifest was written");
    assert.ok(!dir.files.has("manifest.json"), area);
    await raises(RL.Failure, async () => RL.verifyBackup(await new RL.FolderStore(dir).readAll(), session.hello, "the folder"), "No finished backup");
  }
});

test("backup: a disk that keeps a wrong byte is found when the page reads the file back", async () => {
  await fresh();
  const dir = new MemDir(), session = await sessionOn();
  dir.corrupt = {name: "drive.bin", at: 7};
  await raises(RL.Failure, () => session.backup(new RL.FolderStore(dir)), "not trusted", "No manifest was written");
  assert.ok(!dir.files.has("manifest.json"));
});

test("backup: a scope with the original firmware on the loader gets report.txt in the folder and in the downloads, our own none", async () => {
  const rig = await originalUnit(), c = controllerOn(rig), dir = new MemDir(), own = new MemDir();
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.backupFolder(dir)));
  ok(await rig.run(c.backupDownload()));
  const report = new TextDecoder().decode(dir.files.get("report.txt"));
  assert.ok(report.includes("\n*IDN?: not asked in this run\n") && report.includes("CRC-32 D859BAE6 of the first 32772 bytes (known)"), report);
  assert.equal(new TextDecoder().decode(c.downloads.at(-1)[1]), report);
  const {rig: ourRig, c: ours} = await connectedPage();
  ok(await ourRig.run(ours.backupFolder(own)));
  assert.ok(!own.files.has("report.txt"));
});

test("controller: no write before a proven backup; a saved backup is proven only by the saved files chosen again", async () => {
  const {rig, c} = await connectedPage(), image = appBlob(3000, 41);
  ok(await choosePart(c, "app", image));
  const before = await asked(rig);
  blockedWith(await c.install(), "Nothing is written before a backup");
  assert.deepEqual(await asked(rig), before);
  ok(await rig.run(c.backupDownload()));
  assert.equal(c.state.backup, "saved");
  assert.deepEqual(c.downloads.map(([name]) => name), [...RL.TOOL.BACKUP_FILES.map(([name]) => name), "manifest.json"]);
  blockedWith(await c.install(), "not compared with the scope yet");
  assert.equal((await unit.query("executed")).PROOF, undefined);
  const saved = c.downloads.map(([name, data]) => fileOf(name, data)), wrong = saved.map((f) => f.name === "drive.bin" ? fileOf(f.name, blob(10)) : f);
  assert.equal((await rig.run(c.loadFiles(wrong))).ok, false);
  assert.ok(c.state.error.text.includes("damaged"), c.state.error.text);
  assert.equal(c.state.backup, "saved");
  ok(await rig.run(c.loadFiles(saved)));
  assert.equal(c.state.backup, "proven");
  assert.equal((await unit.query("executed")).PROOF, 1);
  ok(await rig.run(c.install()));
  assert.equal(await bytesOf("app", 0, 3000), hex(image));
  const none = await newUnit(), other = controllerOn(none);
  ok(await none.run(other.connect()));
  await choosePart(other, "app", image);
  blockedWith(await other.install(), "Nothing is written before a backup");
});
