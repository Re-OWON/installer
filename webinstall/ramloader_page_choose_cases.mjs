// Cases of the page tests: the user chooses files: the release file, the files of the drive and FPGA slot B, what is refused and why.
// Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import {makeImage} from "../common/rl_start_fake.mjs";
import {blob, appBlob, bootBlob, fpgaBlob, hds2102Of, otherBoardOf} from "./ramloader_page_rig.mjs";
import {plain, test, same, UPP_GOOD, fileOf, unreadable, ok, connectedPage, provenPage, asked, LOADER,
  NAMES, NAMES_0_1_2, RELEASE, RELEASE_WORDS, releaseFile, releaseBytes, releaseServer, newUnit, originalUnit, controllerOn, MemDir} from "./ramloader_page_harness.mjs";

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
    assert.ok(!r.ok && plain(r.text).includes("no good release file"), r.text);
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

// ---- the release from the web: a file for each board
const LS = "hds2102_ls", LS_FILE = NAMES.update(LS), WEB_VERSION = "1.2.3+0123456789";
const UPPS = {hds307s: releaseBytes(), [LS]: releaseBytes({board: LS, app: appBlob(3100, 96)})};
const hds2102 = () => originalUnit(hds2102Of(RL, "HDS2102_LS"));
// A page from the web on the scope `rig` with its backup proven. `also`: runs before the backup.
async function webPage(rig, server = releaseServer(UPPS), also = async () => {}) {
  const c = controllerOn(rig);
  ok(await c.loadRelease(server.get));
  same([c.state.message, c.state.release, c.state.files, c.loaderImage], [null, null, {}, LOADER]);
  ok(await rig.run(c.connect()));
  await also(c);
  ok(await rig.run(c.backupFolder(new MemDir())));
  return {c, server};
}
const askedFor = (server) => server.asked.map((url) => url.replace("/firmware/", ""));
const boardsOf = (c) => ["app", "fpga_a", "fpga_b"].map((area) => RL.parseUpdateFile(c.sources[area].blob).board);

// The fault: the page takes the file of another board, which the scope refuses, or it takes none and the owner has to find the right one.
test("web release: any file gives the loader, and behind the backup each scope gets the file of its board", async () => {
  for (const [scope, board, files] of [[newUnit, "hds307s", ["manifest.json", RELEASE]], [hds2102, LS, ["manifest.json", RELEASE, LS_FILE]]]) {
    const {c, server} = await webPage(await scope()), upp = UPPS[board];
    same(askedFor(server), files);
    same(c.state.release, {name: NAMES.update(board), length: upp.length, version: WEB_VERSION});
    same([chosen(c)[1], boardsOf(c), c.state.gate.stop, c.state.fileProblem], [PARTS, [board, board, board], null, null]);
    ok(c.setBootConfirmed(true));
    assert.equal(RL.blockedBy(c.state, "install"), null);
  }
});

// The fault: a manifest that says two things about a board gives the scope one of them by chance.
test("web release: a manifest with two rows of a board, a board of no scope or no row is refused", async () => {
  const {server} = await webPage(await hds2102());
  const manifest = JSON.parse(new TextDecoder().decode(server.files["manifest.json"])), [ours, other] = manifest.files;
  for (const files of [[ours, {...ours, name: LS_FILE}, other], [ours, {...ours, board: "parallel"}], [{...ours, board: "hds9999"}], [{...ours, board: undefined}], []]) {
    server.files["manifest.json"] = new TextEncoder().encode(JSON.stringify({...manifest, files}));
    const page = controllerOn(await newUnit());
    await page.loadRelease(server.get);
    assert.ok(plain(page.state.message).includes("is damaged or not complete"), JSON.stringify(files));
    same([page.state.web, chosen(page)], [null, [null, [], false]]);
  }
});

// The names of a release in the sentence for an owner with the wrong file: the models of an old name, the start of a new one.
const told = (name) => (name.startsWith("reowon-") ? [name.slice(0, name.indexOf("1.2.3"))] : name.match(/HDS\d+S?/g));
/* The fault: the page knows the files of one release only by their names, so the owner of the other one gets no file, or reads the name of a file
   that his release does not have; or the file of 0.1.2, which calls the board of the HDS307S `parallel`, is "for another board" on that scope. */
test("web release: one of 0.1.2 and one with the names of today are installed, and the sentence for a wrong file fits the names of both", async () => {
  for (const [names, word] of [[NAMES_0_1_2, "parallel"], [NAMES, "hds307s"]]) {
    const upps = {[word]: releaseBytes({board: word}), [LS]: UPPS[LS]}, server = () => releaseServer(upps, {HDS307S: [word, upps[word]]}, names);
    for (const [scope, own, other, board] of [[newUnit, word, LS, "hds307s"], [hds2102, LS, word, LS]]) {
      const {c} = await webPage(await scope(), server());
      const disk = await webPage(await scope(), undefined, async (page) => ok(await page.chooseRelease(fileOf(names.update(own), upps[own]))));
      same([c.state.web.models, c.state.release.version, disk.c.state.release.version], [["HDS307S"], WEB_VERSION, undefined]);
      for (const page of [c, disk.c]) {
        same([page.state.release.name, chosen(page)[1], page.state.gate.stop, page.state.fileProblem], [names.update(own), PARTS, null, null]);
        ok(page.setBootConfirmed(true));
        assert.equal(RL.blockedBy(page.state, "install"), null);
      }
      ok(await c.chooseRelease(fileOf(names.update(other), upps[other])));
      const {text} = RL.nextStep(c.state);
      assert.ok(text.endsWith(`the release file is for another board: nothing was written. Use ${RELEASE_WORDS[board]}.`), text);
      for (const part of told(names.update(own))) assert.ok(text.includes(part), `${names.update(own)}: ${text}`);
    }
  }
});

test("web release: a second scope with another board gets its own file in place of the first one", async () => {
  const {c, server} = await webPage(await newUnit()), rig = await hds2102();
  assert.equal(c.state.release.name, RELEASE);
  await c.closePort(); c.set({link: "lost", backup: "none"});
  Object.assign(c, {serial: rig.serial, clock: rig.clock});
  ok(await rig.run(c.connect()));
  assert.equal(c.state.board, null);
  ok(await rig.run(c.backupFolder(new MemDir())));
  same([c.state.release.name, boardsOf(c), c.state.gate.stop], [LS_FILE, [LS, LS, LS], null]);
  same(askedFor(server), ["manifest.json", RELEASE, LS_FILE]);
});

test("web release: a scope with another board gets the backup and no file; neither does a board that the release leaves out", async () => {
  const {c, server} = await webPage(await originalUnit(otherBoardOf("HDS2102S", "HDS2102S_1")));
  same([askedFor(server), c.state.release, c.state.files, c.state.backup, RL.nextStep(c.state).id], [["manifest.json", RELEASE], null, {}, "proven", "refused"]);
  assert.equal(RL.allowedActions(c.state).install, false);
  const left = await webPage(await hds2102(), releaseServer({hds307s: UPPS.hds307s}));
  same([askedFor(left.server), left.c.state.release, left.c.state.files], [["manifest.json", RELEASE], null, {}]);
  const sentence = "The newest release has no file for this scope, so nothing is installed.";
  same([RL.nextStep(left.c.state), RL.blockedBy(left.c.state, "install"), RL.nextHeading(left.c.state), RL.releaseLine(left.c.state)],
    [{id: "noFile", text: sentence}, sentence, "Stopped", sentence]);
});

test("web release: a file chosen by hand wins and is refused for another board; behind its Remove the page takes the right one", async () => {
  const own = releaseBytes({boot: bootBlob(7000, 61)});
  const first = await webPage(await newUnit(), undefined, async (c) => ok(await c.chooseRelease(fileOf("own.upp", own))));
  same(first.c.state.release, {name: "own.upp", length: own.length});
  assert.deepEqual(first.c.buildPlan().find((p) => p.area === "boot").data, RL.parseUpdateFile(own).bootloader);
  const {c, server} = await webPage(await hds2102(), undefined, async (page) => ok(await page.chooseRelease(fileOf("own.upp", own))));
  same([c.state.release.name, askedFor(server)], ["own.upp", ["manifest.json", RELEASE]]);
  assert.equal(RL.nextStep(c.state).text, "This scope has the model tag HDS2102_LS, and the release file is for another board: nothing was written. " +
    `Use ${RELEASE_WORDS[LS]}.`);
  assert.ok((await c.install()).blocked);
  ok(await c.removeRelease());
  same([c.state.release.name, boardsOf(c), c.state.gate.stop, c.state.message], [LS_FILE, [LS, LS, LS], null, null]);
  ok(c.removeRelease());
  same([chosen(c), RL.nextStep(c.state).text], [[null, [], true], `Choose ${RELEASE_WORDS[LS]} in step 1.`]);
});

test("web release: one that does not come, or is not the one of its manifest or of this page, is not used and one can be chosen", async () => {
  const c = controllerOn(await newUnit()), upp = UPPS.hds307s, changed = Uint8Array.from(upp);
  changed[changed.length - 1] ^= 1;
  const serve = (files, of = upp) => { const server = releaseServer({hds307s: of}); Object.assign(server.files, files); return server.get; };
  const LOAD = "could not be loaded from the web", DAMAGED = "is damaged or not complete";
  for (const [get, words] of [[async () => { throw new TypeError("Failed to fetch"); }, LOAD], [serve({"manifest.json": null}), LOAD], [serve({[RELEASE]: null}), LOAD],
    [serve({[RELEASE]: changed}), DAMAGED], [serve({[RELEASE]: upp.subarray(0, 5000)}), DAMAGED], [serve({"manifest.json": new TextEncoder().encode("<html>")}), DAMAGED],
    [serve({}, releaseBytes({loader: makeImage(332)})), RL.WRONG_LOADER_FILE]]) {
    await c.loadRelease(get);
    assert.ok(plain(c.state.message).includes(words) && c.state.message.endsWith(" Choose the release file for your model yourself in step 1."), c.state.message);
    assert.deepEqual([chosen(c), c.state.web, c.state.busy, c.state.error], [[null, [], false], null, null, null]);
  }
  ok(await c.chooseRelease(fileOf(RELEASE, upp)));
  assert.deepEqual(chosen(c), [RELEASE, PARTS, true]);
  const server = releaseServer(UPPS), late = await webPage(await hds2102(), server, async () => { server.files[LS_FILE] = null; });
  assert.ok(late.c.state.message.endsWith(` Choose ${RELEASE_WORDS[LS]} yourself in step 1.`), late.c.state.message);
  same([late.c.state.backup, late.c.state.release, RL.nextStep(late.c.state).id], ["proven", null, "chooseFiles"]);
});
