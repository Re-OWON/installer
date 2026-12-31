// Cases of the page tests: the session writes: WRITE, BOOT with COMMIT, a cut, the stream of the pieces.
// Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import {hex, blob, appBlob, bootBlob, fpgaBlob} from "./ramloader_page_rig.mjs";
import {raises, sessionOn, provenSession, fresh, test, same, UNIT64K, PIECE, bytesOf, webProven, unit, DirectPort,
  MemDir, newUnit, originalUnit, DRIVE, ORACLE} from "./ramloader_page_harness.mjs";

// ---- writes (re-write, wrong CRC, low battery)
test("write: a re-write programs nothing, the FPGA tail stays 0xFF, a part of the drive keeps the rest, bad arguments write nothing", async () => {
  const {session} = await provenSession(await fresh());
  const gapBefore = await bytesOf("fpga_b", 0, 4096), driveBefore = await bytesOf("drive", 0, DRIVE);
  const image = fpgaBlob(70000);
  same(await session.writeArea("fpga_a", image), {area: "fpga_a", offset: 0, length: 70000, crc32: RL.crc32(image)});
  same(await unit.query("programmed"), [["fpga_a", UNIT64K], ["fpga_a", 0]]);      // the held bytes come last
  same(await unit.query("erased"), [["fpga_a", 0], ["fpga_a", UNIT64K]]);
  assert.equal(await bytesOf("fpga_a", 0, 70000), hex(image));
  assert.equal(await bytesOf("fpga_a", 70000, 2 * UNIT64K - 70000), "ff".repeat(2 * UNIT64K - 70000));
  assert.equal(await bytesOf("fpga_b", 0, 4096), gapBefore);
  same(await unit.query("unfinished"), []);
  const writes = (await unit.query("executed")).WRITE;
  await session.writeArea("fpga_a", image);
  same(await unit.query("programmed"), [["fpga_a", UNIT64K], ["fpga_a", 0]]);      // the held bytes come last
  assert.ok((await unit.query("executed")).WRITE > writes);
  const part = blob(5000, 6);
  await session.writeArea("drive", part, 4096);
  same((await unit.query("programmed")).slice(2), [["drive", 4096], ["drive", 8192]]);
  assert.equal(await bytesOf("drive", 4096, 5000), hex(part));
  assert.equal(await bytesOf("drive", 0, 4096), driveBefore.slice(0, 2 * 4096));
  assert.equal(await bytesOf("drive", 9096, DRIVE - 9096), driveBefore.slice(2 * 9096));
  await raises(RL.Failure, () => session.writeArea("drive", part, DRIVE - 10), "do not fit");
  await raises(RL.Failure, () => session.writeArea("drive", new Uint8Array(0)), "empty");
  await raises(RL.Failure, () => session.writeArea("cal", part), "read only");
  await raises(RL.Failure, () => session.writeArea("internal", part), "read only");
  await raises(RL.Failure, () => session.writeArea("fpga_b", part), "switch");
  assert.equal((await unit.query("programmed")).length, 4);
});

test("write: a damaged piece is a CRC sentence (nothing written in CHECK, area unfinished in WRITE), a second run repairs it, a wrong proof is refused", async () => {
  const {session} = await provenSession(await fresh());
  const image = fpgaBlob(150000, 9);
  await unit.fault("stream_glitch", {command: "CHECK", offset: 0, mask: 1});
  await raises(RL.Refused, () => session.writeArea("fpga_a", image), "CRC-32", "damaged");
  assert.equal((await unit.query("executed")).WRITE, undefined);
  same(await unit.query("erased"), []);
  await unit.fault("stream_glitch", {command: "WRITE", offset: 70 * PIECE, mask: 1});
  const err = await raises(RL.Refused, () => session.writeArea("fpga_a", image), "CRC-32");
  assert.equal(RL.REASONS[err.reason], "CrcMismatch");
  same(await unit.query("unfinished"), ["fpga_a"]);
  await session.connect();
  same(session.hello.unfinishedNames(), ["fpga_a"]);
  await session.prove(session.proofCrc);
  await session.writeArea("fpga_a", image);
  assert.equal(await bytesOf("fpga_a", 0, image.length), hex(image));
  same(await unit.query("unfinished"), []);
  const done = await unit.query("programmed");
  assert.ok(done.filter(([area, offset]) => area === "fpga_a" && offset === 0).length <= 2 && new Set(done.map(String)).size === 3);
  await raises(RL.Refused, () => session.prove(1234), "not the one of the stored backup");
  assert.equal((await unit.query("executed")).PROOF, 3);
  await session.writeArea("fpga_a", fpgaBlob(150000, 17));              // the proof before the wrong one still holds
  assert.equal((await unit.query("executed")).PROOF, 3);
});

test("write: low battery is refused before an erase; the loader reads it where a WRITE opens, so a drop during one stops the next", async () => {
  const {session} = await provenSession(await fresh());
  const image = fpgaBlob(150000, 10);
  await unit.call({op: "unit", set: {battery_mv: 3000}});
  await raises(RL.Refused, () => session.writeArea("fpga_a", image), "battery");
  same(await unit.query("erased"), []);
  assert.equal((await session.status()).batteryMv, 3000);
  await unit.call({op: "unit", set: {battery_mv: 4000}});
  await unit.fault("battery_drop_in_write", {offset: 70 * PIECE, mv: 3000});
  await session.writeArea("fpga_a", image);
  same(await unit.query("unfinished"), []);
  assert.equal(await bytesOf("fpga_a", 0, image.length), hex(image));
  const erased = await unit.query("erased");
  await raises(RL.Refused, () => session.writeArea("fpga_a", fpgaBlob(150000, 16)), "battery");
  same(await unit.query("erased"), erased);
});

// ---- boot (boot + COMMIT, the time for its write)
const BOOT_COUNTS = (executed, before) => ["COMMIT", "STATUS", "CRC", "RESET"].map((k) => (executed[k] || 0) - (before[k] || 0));

test("boot: COMMIT, the loader writes alone, STATUS at the deadline of the write, CRC of the boot area, RESET", async () => {
  const events = [];
  const {session, port} = await provenSession(await fresh(), new MemDir(), (e) => events.push(e));
  const image = bootBlob(5000, 13), before = await unit.query("executed"), t0 = port.now();
  await session.bootImage(image);
  assert.equal(await bytesOf("boot", 0, 5000), hex(image));
  assert.ok(port.now() - t0 >= ORACLE.boot_write_s);
  same(BOOT_COUNTS(await unit.query("executed"), before), [1, 1, 1, 0]);
  same(await session.endUpdate(RL.ENDS.RESTARTED), {end: "restarted", missing: null});
  assert.equal((await unit.query("executed")).RESET, 1);
  assert.equal(await unit.query("gone"), true);
  assert.ok(session.commitDeadline() > ORACLE.boot_write_s && ORACLE.boot_write_s > RL.replyDeadlineS());
  const sent = events.findIndex((e) => e.what === "commit-sent"), confirmed = events.findIndex((e) => e.what === "commit-confirmed");
  assert.ok(sent >= 0 && confirmed > sent && events[sent].deadlineS === session.commitDeadline());
});

test("boot: the time for the write behind COMMIT is the one of the whole area for a file of any length, longer over the original bootloader", async () => {
  for (const [start, want] of [[newUnit, 170.7], [originalUnit, 255.7]]) {
    for (const length of [12024, 22320]) {
      await start();
      const events = [], {session} = await provenSession(new DirectPort(), new MemDir(), (e) => events.push(e));
      await session.bootImage(bootBlob(length, 16));
      same(events.filter((e) => e.what === "commit-sent"), [{what: "commit-sent", deadlineS: want}], `${length} bytes`);
    }
  }
});

test("rig: the cable pulled in a WRITE (a stream error): a lost link at once, the same port object is opened again", async () => {
  const rig = await newUnit(), plug = {pulled: false};
  const {session} = await webProven(rig, (e) => {
    if (e.what === "write" && e.done >= 70 * PIECE && !plug.pulled) { plug.pulled = true; rig.serial.port.unplug(); }
  });
  const image = fpgaBlob(150000, 34), port = rig.serial.port, t0 = rig.clock.now();
  await rig.run(session.writeArea("fpga_a", image));
  assert.ok(plug.pulled && rig.serial.port === port && rig.opens === 2);
  assert.ok(rig.clock.now() - t0 < RL.DEADLINE.BASE_S + 2 * RL.TOOL.RECONNECT_PAUSE_S + 20);
  same(await unit.query("programmed"), [["fpga_a", UNIT64K], ["fpga_a", 2 * UNIT64K], ["fpga_a", 0]]);
  assert.equal(await bytesOf("fpga_a", 0, image.length), hex(image));
});

// ---- Session.stream: a BadOffset of the loader moves the stream to the offset the loader expects
const renumbered = (frame, shift) => RL.encode(frame[4], (frame[5] | frame[6] << 8) + shift, frame.subarray(RL.WIRE.HEADER_LEN, -RL.WIRE.CRC_LEN));
const OFFSET_AT = 6;                                              // in the payload of a piece: area, flags, start, offset

/* A CHECK of six pieces. `script`: {n: the number of the piece that another sender of the same stream sends before the n-th request of the page}:
   with it the loader expects another offset than the page. The loader counts the requests of both, so those of the page get higher numbers. */
async function checkedThrough(script) {
  const data = appBlob(5 * PIECE + 100, 60), port = await fresh(), events = [], offsets = [];
  const session = await sessionOn(port, (e) => events.push(e.done)), send = port.send.bind(port), receive = port.receive.bind(port);
  let others = 0;
  const otherPiece = async (frame, number) => {
    const head = frame.slice(RL.WIRE.HEADER_LEN, RL.WIRE.HEADER_LEN + RL.WIRE.CHUNK_HEADER), at = number * PIECE;
    RL.view(head).setUint32(OFFSET_AT, at, true);
    await send(renumbered(RL.encode(frame[4], frame[5] | frame[6] << 8, RL.concat(head, data.subarray(at, at + PIECE))), others));
    assert.equal((await receive(1))[4], frame[4] | RL.WIRE.REPLY_FLAG, "the loader takes the piece of the other sender");
    others++;
  };
  port.send = async (frame) => {
    offsets.push(RL.view(frame).getUint32(RL.WIRE.HEADER_LEN + OFFSET_AT, true));
    if (offsets.length in script) await otherPiece(frame, script[offsets.length]);
    await send(renumbered(frame, others));
  };
  port.receive = async (waitS) => { const reply = await receive(waitS); return reply.length ? renumbered(reply, -others) : reply; };
  return {crc: await session.stream("CHECK", "app", 0, 0, data), events, offsets, data};
}

test("stream: the loader expects an earlier offset: the page goes back to it, and in the end no byte is skipped or repeated", async () => {
  const {crc, offsets, events, data} = await checkedThrough({3: 0});
  assert.equal(crc, RL.crc32(data));                                // the loader ends a CHECK only if the CRC-32 over all it took is this one
  same(offsets, [0, PIECE, 2 * PIECE, PIECE, 2 * PIECE, 3 * PIECE, 4 * PIECE, 5 * PIECE]);
  same(events, [PIECE, 2 * PIECE, 2 * PIECE, 3 * PIECE, 4 * PIECE, 5 * PIECE, data.length]);
});

test("stream: the loader is ahead of the page: the page goes on at the loader's offset, the stream stays whole", async () => {
  const {crc, offsets, events, data} = await checkedThrough({2: 1});
  assert.equal(crc, RL.crc32(data));
  same(offsets, [0, PIECE, 2 * PIECE, 3 * PIECE, 4 * PIECE, 5 * PIECE]);
  same(events, [PIECE, 3 * PIECE, 4 * PIECE, 5 * PIECE, data.length]);
});
