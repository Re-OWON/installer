// Cases of the page tests: the user chooses files: the release file, the files of the drive and FPGA slot B, what is refused and why.
// Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import {makeImage} from "../common/rl_start_fake.mjs";
import {blob, bootBlob, fpgaBlob} from "./ramloader_page_rig.mjs";
import {plain, test, same, UPP_GOOD, fileOf, unreadable, ok, connectedPage, provenPage, asked, LOADER,
  RELEASE, releaseFile, releaseBytes, releaseServer, newUnit, controllerOn} from "./ramloader_page_harness.mjs";

const PARTS = ["app", "boot", "fpga_a", "fpga_b"];
const chosen = (c) => [c.state.release && c.state.release.name, Object.keys(c.state.files).sort(), !!c.loaderImage];

test("controller: the release file gives the loader and the four parts that Install writes; files of their own are only for the drive and FPGA slot B", async () => {
  const {rig, c} = await connectedPage(), upp = UPP_GOOD(), own = fileOf("own.bin", fpgaBlob(600, 52));
  ok(await c.chooseRelease(fileOf(RELEASE, upp)));
  assert.deepEqual(chosen(c), [RELEASE, PARTS, true]);
  same(c.state.release, {name: RELEASE, length: upp.length});
  assert.deepEqual(c.loaderImage, LOADER);
  for (const area of ["loader", "app", "boot", "fpga_a", "internal"]) {
    const refused = await c.chooseFile(area, own);
    assert.equal(refused.ok, false);
    assert.ok(plain(refused.text).startsWith("The page takes no file of its own for "), refused.text);
    assert.equal(c.state.error.text, refused.text);
  }
  assert.deepEqual(chosen(c), [RELEASE, PARTS, true]);
  ok(await c.chooseFile("drive", own)); ok(await c.chooseFile("fpga_b", own));
  assert.deepEqual(Object.keys(c.state.files).sort(), ["app", "boot", "drive", "fpga_a", "fpga_b"]);
  assert.equal(c.state.files.fpga_b.name, "own.bin");
  ok(await c.chooseRelease(fileOf(RELEASE, upp)));
  assert.equal(c.state.files.fpga_b.name, "own.bin", "the single file stays when the release file is chosen behind it");
  ok(c.removeFile("fpga_b"));
  assert.deepEqual([c.state.files.fpga_b.name, c.buildPlan().find((p) => p.area === "fpga_b").data], [RELEASE, RL.parseUpdateFile(upp).restore]);
  ok(await c.chooseFile("fpga_b", own)); ok(c.removeRelease());
  assert.deepEqual(chosen(c), [null, ["drive", "fpga_b"], false]);
  ok(c.removeFile("fpga_b"));
  assert.deepEqual(chosen(c), [null, ["drive"], false]);
  assert.equal(rig.opens, 1);
});

test("controller: a file for the drive or FPGA slot B that cannot be read or is a release file is refused with one sentence and nothing chosen", async () => {
  const {rig, c} = await connectedPage(), sent = await asked(rig);
  for (const [area, words] of [["drive", "its own for the drive must be the image itself"], ["fpga_b", "its own for FPGA slot B must be the image itself"]]) {
    let r = await c.chooseFile(area, unreadable("gone.bin"));
    assert.ok(!r.ok && plain(r.text).includes("gone.bin cannot be read") && r.text.includes("could not be read"), r.text);
    r = await c.chooseFile(area, releaseFile());
    assert.ok(!r.ok && plain(r.text).includes(words), r.text);
    const damaged = Uint8Array.from(UPP_GOOD()); damaged[damaged.length - 1] ^= 1;
    r = await c.chooseFile(area, fileOf("bad.upp", damaged));
    assert.ok(!r.ok && plain(r.text).includes("no good update file"), r.text);
  }
  assert.deepEqual([c.state.files, c.state.busy], [{}, null]);
  assert.deepEqual(await asked(rig), sent);
});

test("controller: every choice of the release file, the drive and FPGA slot B: a plan with a bootloader has the app too", async () => {
  const {c} = await provenPage(), own = {drive: fileOf("d.bin", blob(100, 54)), fpga_b: fileOf("b.bin", fpgaBlob(20000, 58))};
  ok(c.setUnfreeze(true));
  for (const release of [false, true]) for (const single of [[], ["drive"], ["fpga_b"], ["drive", "fpga_b"]]) {
    if (release) ok(await c.chooseRelease(releaseFile()));
    for (const area of single) ok(await c.chooseFile(area, own[area]));
    assert.equal(c.state.fileProblem, null);
    assert.deepEqual(c.buildPlan().map((p) => p.area).sort(), [...new Set([...(release ? PARTS : []), ...single])].sort());
    ok(c.removeRelease());
    assert.deepEqual(c.buildPlan().map((p) => p.area).sort(), [...single].sort(), "the bootloader goes with the app");
    for (const area of single) ok(c.removeFile(area));
  }
});

test("controller: the release from the web is taken like a chosen file, with its version; a file chosen after it takes its place", async () => {
  const {c} = await connectedPage(), upp = UPP_GOOD();
  ok(await c.loadRelease(releaseServer(upp).get));
  assert.deepEqual(chosen(c), [RELEASE, PARTS, true]);
  same(c.state.release, {name: RELEASE, length: upp.length, version: "1.2.3+0123456789"});
  const loaded = c.buildPlan(), other = releaseBytes({boot: bootBlob(7000, 61)});
  ok(c.removeRelease()); ok(await c.chooseRelease(fileOf(RELEASE, upp)));
  assert.deepEqual(c.buildPlan(), loaded);
  ok(c.removeRelease()); ok(await c.chooseRelease(fileOf("other.upp", other)));
  same(c.state.release, {name: "other.upp", length: other.length});
  assert.deepEqual(c.buildPlan().find((p) => p.area === "boot").data, RL.parseUpdateFile(other).bootloader);
});

test("controller: a release that does not come from the web, or is not the one of its manifest or of this page, is not used and one can be chosen", async () => {
  const c = controllerOn(await newUnit()), upp = UPP_GOOD(), changed = Uint8Array.from(upp);
  changed[changed.length - 1] ^= 1;
  const serve = (files, of = upp) => { const server = releaseServer(of); Object.assign(server.files, files); return server.get; };
  const LOAD = "could not be loaded from the web", DAMAGED = "is damaged or not complete";
  for (const [get, words] of [[async () => { throw new TypeError("Failed to fetch"); }, LOAD], [serve({"manifest.json": null}), LOAD], [serve({[RELEASE]: null}), LOAD],
    [serve({[RELEASE]: changed}), DAMAGED], [serve({[RELEASE]: upp.subarray(0, 5000)}), DAMAGED], [serve({"manifest.json": new TextEncoder().encode("<html>")}), DAMAGED],
    [serve({}, releaseBytes({loader: makeImage(332)})), RL.WRONG_LOADER_FILE]]) {
    await c.loadRelease(get);
    assert.ok(plain(c.state.message).includes(words) && c.state.message.endsWith(" Choose the file REOWON.UPP yourself in step 1."), c.state.message);
    assert.deepEqual([chosen(c), c.state.busy, c.state.error], [[null, [], false], null, null]);
  }
  ok(await c.chooseRelease(fileOf(RELEASE, upp)));
  assert.deepEqual(chosen(c), [RELEASE, PARTS, true]);
});
