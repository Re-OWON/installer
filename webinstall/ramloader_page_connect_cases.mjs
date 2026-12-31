// Cases of the page tests: the user connects the scope: the frames, the port, a bad link, Connect.
// Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import {unhex, hex, fpgaBlob} from "./ramloader_page_rig.mjs";
import {plain, raises, DATE, sessionOn, fresh, test, same, webPort, webSession, PIECE, bytesOf, controllerOn, unreadable, ok, bootPage,
  blockedWith, unit, MemDir, newUnit, DRIVE, ORACLE} from "./ramloader_page_harness.mjs";

// ---- wire: the example frames of ramloader/README.md, the times, the update file of a release
test("documented frames: HELLO and READ byte for byte, and read back by the FrameReader", () => {
  const hello = unhex("D5A5524C01" + "0201" + "0100" + "01" + "6FBDCC1F");
  same(RL.encode(RL.KINDS.HELLO, 0x0102, Uint8Array.of(1)), hello);
  const read = unhex("D5A5524C0307000900070010000000040000" + "8E0A3B67");
  const payload = new Uint8Array(9);
  new DataView(payload.buffer).setUint8(0, RL.AREAS.drive);
  new DataView(payload.buffer).setUint32(1, 0x1000, true);
  new DataView(payload.buffer).setUint32(5, 0x400, true);
  same(RL.encode(RL.KINDS.READ, 7, payload), read);
  const frames = new RL.FrameReader().feed(Uint8Array.from([...hello, ...read]));
  same(frames.map((f) => [f.kind, f.seq, hex(f.payload)]), [[1, 0x0102, "01"], [3, 7, hex(read.slice(9, 18))]]);
});

test("FrameReader: noise, a split of any kind, a flipped bit, a false header, an idle gap", () => {
  const good = [RL.encode(2, 3, Uint8Array.of(0x61, 0x62, 0x63)), RL.encode(8, 4)];
  const noise = Uint8Array.from([...Buffer.from("AT+CSQ\r\n"), ...good[0], 0xD5, 0xA5, 0x52, ...good[1], 0, 0, 0, 0, 0]);
  const want = [[2, 3, "616263"], [8, 4, ""]];
  const view = (frames) => frames.map((f) => [f.kind, f.seq, hex(f.payload)]);
  same(view(new RL.FrameReader().feed(noise)), want);
  const reader = new RL.FrameReader(), got = [];
  for (const byte of noise) got.push(...reader.feed(Uint8Array.of(byte)));
  same(view(got), want);
  const damaged = Uint8Array.from([...good[0], ...good[1]]);
  damaged[10] ^= 4;
  same(view(new RL.FrameReader().feed(damaged)), [want[1]]);
  const header = (length) => Uint8Array.from([...RL.SYNC, 1, 0, 0, length & 255, length >> 8]);
  const idle = new RL.FrameReader();
  same(idle.feed(Uint8Array.from([...header(1000), ...good[1]])), []);
  same(view(idle.idle()), [want[1]]);
  same(view(new RL.FrameReader().feed(Uint8Array.from([...header(1025), ...good[1]]))), [want[1]]);
});

test("deadlines: a longer range, a bigger write unit and more units give the loader more time; the resends start at 0.5 s and end 4 s apart", () => {
  for (const [args, want] of [[[], 3], [[524288], 8.24288], [[80000, 65536], 53.8], [[8388608, 4096], 99.38608], [[0, 2048], 14.25], [[0, 2048, 3], 36.75]]) {
    assert.ok(Math.abs(RL.replyDeadlineS(...args) - want) < 1e-9, `reply ${args}: ${RL.replyDeadlineS(...args)} s`);
  }
  const times = RL.resendTimes();
  same([0.5, 1.5, 3.5, 7.5, 11.5, 15.5].map(() => times.next().value), [0.5, 1.5, 3.5, 7.5, 11.5, 15.5]);
});

test("every reason of a refusal has a sentence and every area has a name for the user", () => {
  same(Object.keys(RL.SENTENCES).sort(), Object.values(RL.REASONS).sort());
  same(Object.keys(RL.AREA_LABEL).sort(), Object.keys(RL.AREAS).sort());
});

test("the requests that change the flash need the pinned image, and a backup is these files: a folder of an earlier version has them too", () => {
  same(RL.WRITE_KINDS, ["WRITE", "BOOT", "COMMIT"]);
  same(RL.TOOL.BACKUP_FILES, [["internal.bin", ["internal"]], ["option.bin", ["opt"]], ["drive.bin", ["drive"]], ["fpga.bin", ["fpga_a", "gap", "fpga_b"]]]);
});

test("a REOWON.UPP built by update_file.py gives the areas and CRC-32 of its parse", () => {
  same({magic: RL.TOOL.PACKAGE_MAGIC, fields: RL.UPP.FIELDS, header: RL.UPP.HEADER, version: RL.UPP.VERSION}, ORACLE.upp);
  assert.ok(ORACLE.upp_cases.length >= 10);
  for (const c of ORACLE.upp_cases) {
    const blobBytes = unhex(c.hex);
    if (c.error !== undefined) {
      assert.throws(() => RL.parseUpdateFile(blobBytes), (err) => err.message === c.error, c.name);
      continue;
    }
    const parsed = RL.parseUpdateFile(blobBytes);
    const measure = (part) => ({length: part.length, crc: RL.crc32(part)});
    same([parsed.commit, parsed.loadAddress, parsed.fpga.imageId, parsed.fpga.mapRev], [c.commit, c.load_address, c.image_id, c.map_rev], c.name);
    same([parsed.loader, parsed.bootloader, parsed.app, parsed.fpga.image, parsed.restore].map(measure), c.parts, c.name);
    // the area bytes the page takes out of the file: app -> app, FPGA image -> slot A, restore image -> slot B, nothing for the others
    const app = RL.sourceBytes("REOWON.UPP", blobBytes, "app"), fpga = RL.sourceBytes("REOWON.UPP", blobBytes, "fpga_a"), restore = RL.sourceBytes("REOWON.UPP", blobBytes, "fpga_b");
    same([measure(app.data), app.loadAddress, measure(fpga.data), fpga.loadAddress, measure(restore.data)], [c.parts[2], c.load_address, c.parts[3], null, c.parts[4]], c.name);
    for (const area of ["boot", "drive"]) assert.throws(() => RL.sourceBytes("REOWON.UPP", blobBytes, area), RL.Failure, `${c.name} ${area}`);
  }
  const plain_file = Uint8Array.of(1, 2, 3);
  same(RL.sourceBytes("x.bin", plain_file, "drive"), {data: plain_file, loadAddress: null});
});

test("port: no port chosen gives the sentence for a loader that is not running; other refusals and no Web Serial have their own", async () => {
  const rig = await newUnit();
  rig.serial.offered = false;
  await raises(RL.Failure, () => new RL.WebSerialPort(rig.serial, rig.clock).choose(), "No port was chosen");
  same(rig.serial.requests, [{filters: [0x1236, 0x1235, 0x1237, 0x1234].map((usbProductId) => ({usbVendorId: 0x5345, usbProductId}))}]);
  const blocked = {requestPort: async () => { throw new DOMException("Access denied.", "SecurityError"); }};
  await raises(RL.Failure, () => new RL.WebSerialPort(blocked, rig.clock).choose(), "did not offer", "Access denied");
  await raises(RL.Failure, () => new RL.WebSerialPort(undefined, rig.clock).choose(), "cannot use a serial port");
});

test("port: a normal request over the streams, the open options and the clock are those of the tool", async () => {
  const rig = await newUnit();
  const {session} = await webSession(rig);
  assert.equal(rig.opens, 1);
  assert.equal(session.hello.row("drive").length, DRIVE);
  const t0 = rig.clock.now();
  await rig.run(session.host.sleep(2.0));
  assert.ok(Math.abs(rig.clock.now() - t0 - 2.0) < 1e-6);
  assert.equal((await rig.run(session.status())).phase, 0);
});

test("port: a receive that timed out leaves its read pending and the bytes of that read reach the next receive", async () => {
  const rig = await newUnit();
  const port = await webPort(rig);
  same(await rig.run(port.transport.receive(200)), new Uint8Array(0));
  same(await rig.run(port.transport.receive(200)), new Uint8Array(0));
  rig.serial.port.deliver(Uint8Array.of(1, 2, 3));
  same([...await rig.run(port.transport.receive(200))], [1, 2, 3]);
  const waiting = port.transport.receive(5000);
  rig.serial.port.deliver(Uint8Array.of(9));
  same([...await rig.run(waiting)], [9]);
});

test("port: a cut that is silent ends in the sentence of the deadline; a stream error is a lost link at once", async () => {
  const rig = await newUnit();
  const {session} = await webSession(rig);
  await unit.fault("cut_at", {value: await unit.query("sent")});
  const t0 = rig.clock.now();
  const lost = await raises(RL.LinkLost, () => rig.run(session.status()), "does not answer");
  assert.equal(lost.message, `${lost.fact}: check the cable and the scope, then start again.`);
  assert.ok(!/start again|check the cable/.test(lost.fact), lost.fact);
  assert.ok(rig.clock.now() - t0 >= RL.DEADLINE.BASE_S - 1e-6);
  assert.equal(session.link.resent, 2);                  // at 0.5 s and 1.5 s; the next would be at 3.5 s
  const rig2 = await newUnit();
  const second = await webSession(rig2);
  const waiting = second.port.transport.receive(5000);
  rig2.serial.port.unplug();
  await raises(RL.LinkLost, () => rig2.run(waiting), "closed by the browser");
  await raises(RL.LinkLost, () => rig2.run(second.session.status()), "refused the data");
  assert.ok(rig2.clock.now() < 1);
});

test("port: reopening finds the unit by getPorts() and takes the new port object after a plug", async () => {
  const rig = await newUnit();
  const {port, session} = await webSession(rig);
  const old = rig.serial.port;
  assert.equal(port.port, old);
  rig.serial.replug();
  await rig.run(session.reconnect());
  assert.notEqual(rig.serial.port, old);
  assert.equal(port.port, rig.serial.port);
  assert.equal(await unit.query("reopened"), 1);
  assert.equal(rig.opens, 2);
  assert.equal((await rig.run(session.status())).phase, 0);
  assert.equal(old.isOpen, false);
});

test("port: a reopening that fails, and a unit that is not listed any more, are a lost link", async () => {
  const rig = await newUnit();
  const {port} = await webSession(rig);
  await unit.fault("reopen_fails", {value: true});
  await raises(RL.LinkLost, () => rig.run(port.reopen()), "cannot be opened");
  assert.equal(rig.serial.port.isOpen, false);
  await unit.fault("reopen_fails", {value: false});
  rig.serial.known = false;
  await raises(RL.LinkLost, () => rig.run(port.reopen()), "not found");
  rig.serial.known = true;
  await rig.run(port.reopen());
  assert.equal(await unit.query("reopened"), 1);
});

// ---- link faults: silence, deadlines
// A transport that is nothing but {send, receive(ms)} over the unit, no Web Serial class: receive waits the WHOLE ms (the contract of the
// tools: what arrived within ms), so every early return of the session is the page's own. The clock is the unit's (advance).
function plainTransport() {
  const state = {t: 0, sent: 0, receives: [], reopened: 0};
  const advance = async (seconds) => { const r = await unit.call({op: "advance", s: seconds}); state.t = r.t; return r.data ?? []; };
  const transport = {
    async send(bytes) { state.sent++; await unit.call({op: "send", data: bytes}); },
    async receive(ms) {
      state.receives.push(ms);
      const end = state.t + ms / 1000, chunks = [];
      while (state.t < end - 1e-9) chunks.push(...await advance(end - state.t));
      return Uint8Array.from(chunks);
    },
  };
  const host = {
    now: () => state.t, sleep: (seconds) => transport.receive(seconds * 1000), loaderPin: () => RL.parsePin(ORACLE.image.pin),
    reopen: async () => { await unit.call({op: "reopen"}); state.reopened++; },
  };
  return {state, transport, host};
}

test("transport: the session runs over a plain {send, receive(ms)} object that waits its whole ms, replies are seen within one slice", async () => {
  await fresh();
  const {state, transport, host} = plainTransport();
  same(Object.keys(transport).sort(), ["receive", "send"]);
  const session = new RL.Session(transport, host, () => {}, DATE);
  await session.connect();
  assert.equal(session.hello.row("drive").length, DRIVE);
  assert.equal((await session.status()).phase, 0);
  // the cost of the whole-ms wait: at most one slice more per request than the early return of the direct port
  const requests = 20, t0 = state.t, sent0 = state.sent;
  for (let i = 0; i < requests; i++) await session.status();
  const slow = (state.t - t0) / (state.sent - sent0);
  const port = await fresh();
  const early = await sessionOn(port);
  const p0 = port.t;
  for (let i = 0; i < requests; i++) await early.status();
  const fast = (port.t - p0) / requests;
  assert.ok(slow - fast <= RL.RECEIVE_SLICE_S + 1e-9, `per request ${slow} s against ${fast} s`);
  assert.ok(state.receives.every((ms) => ms <= RL.RECEIVE_SLICE_S * 1000 + 1e-9), "no receive of the session is longer than a slice");
  // the backup and a write over it: framing, proof and pin are the page's, the transport only moves bytes
  await unit.call({op: "new"});
  const second = plainTransport();
  const proven = new RL.Session(second.transport, second.host, () => {}, DATE);
  await proven.connect();
  const store = new RL.FolderStore(new MemDir());
  const record = await proven.backup(store);
  await proven.prove(await RL.verifyBackup(await store.readAll(), proven.hello, "the folder", record.files));
  const image = fpgaBlob(3 * PIECE, 70);
  same(await proven.writeArea("fpga_a", image), {area: "fpga_a", offset: 0, length: image.length, crc32: RL.crc32(image)});
  assert.equal(await bytesOf("fpga_a", 0, image.length), hex(image));
});

test("link: a dead loader gives one sentence naming what was done, after the base deadline", async () => {
  const port = await fresh();
  await unit.fault("request_lost", {at: "all"});
  await raises(RL.LinkLost, () => new RL.Session(port.transport, port, () => {}, DATE).connect(), "connecting", "cable");
  assert.ok(port.now() >= RL.DEADLINE.BASE_S - 1e-6 && port.now() < RL.DEADLINE.BASE_S + 1);
});

// ---- Connect
test("controller: connecting reads the state of the unit; no port offered is one sentence and the state stays as it was", async () => {
  const rig = await newUnit(), c = controllerOn(rig);
  assert.equal(c.state.link, "none");
  rig.serial.offered = false;
  const failed = await rig.run(c.connect());
  assert.equal(failed.ok, false);
  assert.ok(failed.text.includes("No port was chosen"));
  assert.deepEqual([c.state.link, c.state.busy, c.state.backup], ["none", null, "none"]);
  same(Object.keys(c.state.error), ["text", "now", "todo"]);
  assert.equal(c.state.error.todo, RL.nextStep(c.state).text);
  assert.equal(c.state.error.now, "The page is not connected to the scope and no step is running.");
  rig.serial.offered = true;
  ok(await rig.run(c.connect()));
  assert.equal((await rig.run(c.chooseFile("app", unreadable("gone.bin")))).ok, false);
  assert.equal(c.state.error.now, "The scope is still connected and no step is running.");
  ok(await rig.run(c.readState()));
  assert.equal(c.state.link, "connected");
  assert.equal(c.state.error, null);
  assert.equal(c.state.unit.chipId, RL.hex8(c.session.hello.chipId));
  assert.ok(c.state.unit.areas.some((a) => a.name === "app" && a.label === "the app"));
  assert.equal(c.state.status.phase, (await unit.query("executed")).STATUS ? c.state.status.phase : -1);
  blockedWith(await rig.run(c.connect()), "connected already");
  const noSerial = new RL.Controller({serial: undefined, clock: rig.clock, folderSupported: false, download() {}});
  assert.deepEqual(noSerial.state.serialSupported, false);
  blockedWith(await noSerial.connect(), "cannot use a serial port");
});

// ---- a Connect after the link was lost behind the confirmation of the bootloader
const AFTER_THE_CUT = "The link was lost while the bootloader was being written. Do not switch the scope off. Check the cable, give the scope five minutes, " +
  'then press Connect: the page then checks the bootloader. If the PC shows no port of the scope, see "When something is cut" in INSTALL.md.';
const STILL_SILENT = "The loader still does not answer. Unplug the USB cable, plug it in again and press Connect. If that fails too, the loader has " +
  "stopped: hold the power key for two seconds to switch the scope off, switch it on, then press Connect and install again. If the screen then " +
  'stays dark and the PC shows no port, see "When something is cut" in INSTALL.md.';

// The step the page names; the panels tell to keep the scope on exactly where that step does.
function stepAfterTheCut(c) {
  const step = RL.nextStep(c.state), {text, now, todo} = c.state.error;
  assert.deepEqual([step.id, todo, c.state.link, c.state.afterCommit], ["connect", step.text, "lost", true]);
  const panel = [step.text, RL.leaveHeading(c.state), RL.leaveWarning(c.state), text, now].join(" ");
  assert.equal(panel.includes("Do not switch the scope off"), step.text === AFTER_THE_CUT, panel);
  assert.equal(panel.includes("hold the power key"), step.text === STILL_SILENT, panel);
  return step.text;
}

// Presses Connect while `method` of the session answers with a refusal.
async function refusedAt(method, rig, c) {
  const right = RL.Session.prototype[method], badPayload = Number(Object.keys(RL.REASONS).find((key) => RL.REASONS[key] === "BadPayload"));
  RL.Session.prototype[method] = () => Promise.reject(new RL.Refused(badPayload, RL.KINDS.HELLO, 0));
  try { assert.equal((await rig.run(c.connect())).ok, false); } finally { RL.Session.prototype[method] = right; }
}

test("controller boot: a Connect without an answer after the cut names the last way; a cancelled choice and a refusal do not", async () => {
  const {rig, c} = await bootPage(5000, 27);
  await unit.call({op: "model", set: {hang_after_commit: true}});
  assert.equal((await rig.run(c.install())).ok, false);
  assert.equal(stepAfterTheCut(c), AFTER_THE_CUT);
  rig.serial.offered = false;
  assert.equal((await rig.run(c.connect())).ok, false);
  assert.equal(stepAfterTheCut(c), AFTER_THE_CUT, "no port was chosen");
  rig.serial.offered = true;
  await refusedAt("sayHello", rig, c);
  assert.equal(stepAfterTheCut(c), AFTER_THE_CUT, "the loader refused");
  assert.equal((await rig.run(c.connect())).ok, false);
  assert.equal(stepAfterTheCut(c), STILL_SILENT);
  assert.equal(RL.leaveHeading(c.state), "The loader does not answer.");
  assert.equal(c.state.error.now, "The loader may have stopped; the bootloader may be half written.");
  assert.equal(RL.leaveWarning(c.state), "A scope that is switched off with a half-written bootloader may not start again. " +
    "Switch it off only when the second Connect fails too.");
  rig.serial.offered = false;
  assert.equal((await rig.run(c.connect())).ok, false);
  assert.equal(stepAfterTheCut(c), STILL_SILENT, "a cancelled choice changes nothing");
  rig.serial.offered = true;
  await unit.call({op: "restart"});
  rig.serial.replug();
  ok(await rig.run(c.connect()));
  assert.deepEqual([c.state.link, c.state.connectFailed], ["connected", false]);
});

test("controller boot: a loader that goes silent behind the HELLO of the Connect counts as no answer, one that refuses there does not", async () => {
  const {rig, c} = await bootPage(5000, 28);
  await unit.fault("reply_lost_of", {kind: "COMMIT"});
  await unit.fault("reopen_fails", {value: true});
  assert.equal((await rig.run(c.install())).ok, false);
  await unit.fault("reopen_fails", {value: false});
  await unit.fault("no_kind_faults");
  await unit.fault("reply_lost_of", {kind: "STATUS"});
  assert.equal((await rig.run(c.connect())).ok, false);
  assert.equal(stepAfterTheCut(c), STILL_SILENT);
  await unit.fault("no_kind_faults");
  await refusedAt("status", rig, c);
  assert.equal(stepAfterTheCut(c), AFTER_THE_CUT);
});

test("controller boot: in the state that names the last way the error above keeps its cause and leaves the advice to the step", async () => {
  const {rig, c} = await bootPage(5000, 29);
  await unit.fault("reply_lost_of", {kind: "COMMIT"});
  await unit.fault("reopen_fails", {value: true});
  assert.equal((await rig.run(c.install())).ok, false);
  assert.match(c.state.error.text, /Do not restart the scope or switch it off; wait five minutes, then connect to the loader again\. Cause: /);
  await unit.fault("reopen_fails", {value: false});
  await unit.fault("no_kind_faults");
  await unit.fault("reply_lost_of", {kind: "STATUS"});
  const result = await rig.run(c.connect());
  assert.equal(stepAfterTheCut(c), STILL_SILENT);
  assert.match(c.state.error.text, /^The loader did not answer after the confirmation of the bootloader: whether the bootloader is written is not known\. Cause: [^.:]+\.$/);
  assert.equal(result.text, c.state.error.text);
  await unit.fault("no_kind_faults");
  await unit.fault("reply_lost_of", {kind: "HELLO"});
  assert.equal((await rig.run(c.connect())).ok, false);
  assert.equal(stepAfterTheCut(c), STILL_SILENT);
  assert.match(c.state.error.text, /^The loader does not answer within 3 s while connecting\.$/);
});
