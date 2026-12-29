// Cases of the page tests: the loader image is not the pinned one: nothing is written.
// Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import {unhex, blob, bootBlob} from "./ramloader_page_rig.mjs";
import {PAGE_PIN, plain, raises, DATE, sessionOn, provenSession, fresh, test, same, fileOf, ok, asked, kindsSent, unit, MemDir, newUnit,
  ORACLE, releaseFile} from "./ramloader_page_harness.mjs";

// ---- the pin of the loader image (the tool: ramloader_pin_test.py)
const pinWith = (fields) => JSON.stringify({...JSON.parse(ORACLE.image.pin), ...fields});
const PINNED = ORACLE.image.numbers;
const REFUSED_PINS = {
  "no pin": [null, "No loader image is pinned"], "wrong header CRC": [pinWith({header_crc: "00000001"}), "not the pinned one"],
  "wrong read-only CRC": [pinWith({read_only_crc: "00000001"}), "not the pinned one"], "wrong size": [pinWith({image_length: PINNED.image_length + 4}), "not the pinned one"],
  "wrong read-only size": [pinWith({read_only_length: PINNED.read_only_length - 4}), "not the pinned one"], "damaged pin": [ORACLE.image.damaged.cut, "damaged"],
};
const ONE_PIECE = (() => {
  const data = bootBlob(512, 81), crc = RL.crc32(data), piece = (area) => {
    const out = new Uint8Array(18 + data.length), v = new DataView(out.buffer);
    out[0] = area; v.setUint32(10, data.length, true); v.setUint32(14, crc, true); out.set(data, 18);
    return out;
  };
  const commit = new Uint8Array(8);
  new DataView(commit.buffer).setUint32(0, data.length, true); new DataView(commit.buffer).setUint32(4, crc, true);
  return {WRITE: piece(RL.AREAS.drive), BOOT: piece(RL.AREAS.boot), COMMIT: commit};
})();
// A session over a WebSerialPort with the pin line `pin` on a fresh unit: what the page does with a scope.
async function pinSession(pin = PAGE_PIN) {
  const rig = await newUnit(), port = new RL.WebSerialPort(rig.serial, rig.clock, pin);
  await port.choose();
  await rig.run(port.open());
  const session = new RL.Session(port.transport, port, () => {}, DATE);
  await rig.run(session.connect());
  return {rig, session};
}

async function refusedRequests({rig, session}, kinds, word) {
  for (const kind of kinds) {
    await raises(RL.NotPinned, () => rig.run(session.ask(kind, ONE_PIECE[kind])), word, "nothing is written");
    const sent = kindsSent(rig);
    assert.ok(!sent.some((name) => RL.WRITE_KINDS.includes(name)), `${kind}: ${sent}`);
  }
}

test("pin: the same damaged lines as in the tool are refused, the right line names the image", () => {
  same(RL.parsePin(ORACLE.image.pin), ORACLE.image.numbers);
  for (const [name, text] of Object.entries(ORACLE.image.damaged)) {
    let error = null;
    try { RL.parsePin(text); } catch (err) { error = err; }
    assert.ok(error instanceof RL.NotPinned && plain(error.message).includes("damaged"), name);
  }
});

test("pin: no writing request leaves the page without the right pin; each leaves with it", async () => {
  for (const [name, [text, word]] of Object.entries(REFUSED_PINS)) {
    const page = await pinSession(text);
    await refusedRequests(page, RL.WRITE_KINDS, word);
    assert.equal(kindsSent(page.rig).includes("IMAGE"), !["no pin", "damaged pin"].includes(name), name);
  }
  for (const kind of RL.WRITE_KINDS) {
    const {rig, session} = await pinSession();
    try { await rig.run(session.ask(kind, ONE_PIECE[kind])); } catch (err) {        // the loader answers: no CHECK, no bootloader before
      assert.ok(err instanceof RL.Refused && ["NotChecked", "WrongPhase"].includes(RL.REASONS[err.reason]), `${kind}: ${err.message}`);
    }
    same(kindsSent(rig), ["HELLO", "IMAGE", kind]);
  }
});

test("pin: the cases above see a removed check", async () => {
  for (const kind of RL.WRITE_KINDS) {
    const page = await pinSession(null);
    page.session.link.requirePinnedImage = async () => {};
    await assert.rejects(refusedRequests(page, [kind], "No loader image is pinned"));
    same(kindsSent(page.rig), ["HELLO", kind]);
  }
});

test("pin: a loader that does not name its image is read, not written", async () => {
  const page = await pinSession(), {rig, session} = page;
  await unit.call({op: "model", set: {no_image_kind: true}});
  await refusedRequests(page, RL.WRITE_KINDS, "does not name its image");
  assert.equal((await rig.run(session.read("app", 0, 16))).length, 16);
  assert.equal(await rig.run(session.crc("app", 0, 16)), RL.crc32(unhex(await unit.query("bytes", {area: "app", offset: 0, length: 16}))));
  assert.equal((await rig.run(session.status())).phase, 0);
});

test("pin: a page without a pin connects and backs up, and stops a write and the release file with one sentence", async () => {
  const rig = await newUnit();
  const c = new RL.Controller({serial: rig.serial, clock: rig.clock, folderSupported: true, download() {}, date: DATE, pin: null});
  ok(await rig.run(c.connect()));
  ok(await rig.run(c.backupFolder(new MemDir())));
  await c.chooseFile("drive", fileOf("drive.bin", blob(5000, 82)));
  for (const step of [() => rig.run(c.install()), () => c.chooseRelease(releaseFile())]) {
    const result = await step();
    same([result.ok, !!result.blocked], [false, false]);
    assert.ok(plain(c.state.error.text).includes("No loader image is pinned"), c.state.error.text);
  }
  same([c.state.release, Object.keys(c.state.files)], [null, ["drive"]]);
  assert.ok(!kindsSent(rig).some((name) => ["CHECK", ...RL.WRITE_KINDS].includes(name)));
});

test("pin: a new session asks again, one session asks once", async () => {
  const session = await sessionOn(await fresh());
  await session.link.requirePinnedImage();
  await session.link.requirePinnedImage();
  assert.equal((await unit.query("executed")).IMAGE, 1);
  await unit.call({op: "model", set: {image: [22504, 1, 22400, 1]}});
  await session.reconnect();
  for (const kind of RL.WRITE_KINDS) await raises(RL.NotPinned, () => session.ask(kind, ONE_PIECE[kind]), "not the pinned one");
});

test("a loader whose code changed refuses the bootloader", async () => {
  const {session} = await provenSession(await fresh()), before = await unit.query("bytes", {area: "boot", offset: 0, length: 0x6000});
  await session.link.requirePinnedImage();                             // the code changes after the page asked for the image
  await unit.call({op: "model", set: {image_changed: true}});
  const err = await raises(RL.Refused, () => session.bootImage(bootBlob(5000, 84)), "has changed since its start", ORACLE.image.changed_crc);
  assert.equal(RL.REASONS[err.reason], "ImageChanged");
  assert.equal(await unit.query("bytes", {area: "boot", offset: 0, length: 0x6000}), before);
  await session.reconnect();                                            // the image the loader names now is another one
  await raises(RL.NotPinned, () => session.bootImage(bootBlob(5000, 84)), "not the pinned one", ORACLE.image.changed_crc);
});
