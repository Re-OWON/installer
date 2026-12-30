// The last step of a rescue (rl_rescue.js) that takes 100 s, against the engine of the loader on a virtual clock (ramloader/host/engine_unit.mjs).
// Run by reowon_rescue_test.py. Arguments: the program ramloader-host, a new directory for the chip files, the directory with the rl_rescue.js under
// test, the internal flash of a scope with the loader in the place of the app, the original app. Opens no port. Exit 0: every case passed.
import {readFileSync} from "node:fs";
import {createRequire} from "node:module";
import {join} from "node:path";
import assert from "node:assert/strict";
import {EngineUnit} from "../ramloader/host/engine_unit.mjs";

const [program, dir, common, internalPath, appPath] = process.argv.slice(2);
const load = (name) => createRequire(import.meta.url)(join(common, name));
const {KINDS, AREAS, WIRE, LinkLost, crc32} = load("rl_wire.js"), {Session} = load("rl_session.js"), Rescue = load("rl_rescue.js");
const LAST_STEP_S = 100, internal = readFileSync(internalPath), app = new Uint8Array(readFileSync(appPath));

/* The rescue with a last step of LAST_STEP_S; `pulledAfterS`: the cable is out for a moment so long after the last request. Gives how often the
   port was opened again, the time and what the rescue said. */
async function rescue(name, pulledAfterS = Infinity) {
  const unit = new EngineUnit({program, dir: join(dir, name), kinds: KINDS, areas: AREAS, bootWriteS: 0});
  unit.chips["internal.bin"] = internal;
  await unit.call({op: "new"});
  await unit.call({op: "model", set: {last_write_s: LAST_STEP_S}});
  let t = 0, pullAt = Infinity;
  const advance = async (s) => { const r = await unit.call({op: "advance", s}); t = r.t; return r.data ?? new Uint8Array(0); };
  const transport = {
    send: (bytes) => unit.call({op: "send", data: bytes}),
    async receive(ms) {
      if (t >= pullAt) { pullAt = Infinity; throw new LinkLost("The serial port was closed by the scope", "check the cable."); }
      return advance(ms / 1000);
    },
  };
  const host = {now: () => t, sleep: advance, reopen: () => unit.call({op: "reopen"}), loaderPin: () => null};
  // the last request goes out behind the reply to the piece before it
  const hear = ({what, done, total}) => { if (what === "write" && done < total && total - done <= WIRE.PIECE_BYTES) pullAt = t + pulledAfterS; };
  const session = new Session(transport, host, hear), howOn = Object.fromEntries(Object.values(Rescue.LEFT).map((left) => [left, left]));
  await session.connect();
  await session.prove(crc32(internal));
  try {
    const said = await Rescue.putBack(session, app, {howOn, onWrite() {}, onFault: () => false});
    return {said, t, reopened: unit.reopened};
  } finally { await unit.close(); }
}

const silent = await rescue("silent");
assert.deepEqual([silent.said, silent.reopened], [Rescue.DONE, 0]);
assert.ok(silent.t >= LAST_STEP_S, `${silent.t} s`);
console.log("ok   a reply after 100 s is waited for");
const pulled = await rescue("pulled", 5);
assert.deepEqual([pulled.said, pulled.reopened], [Rescue.DONE, 1]);
assert.ok(pulled.t >= LAST_STEP_S, `${pulled.t} s`);
console.log("ok   a cable that was out during those 100 s: the loader is waited for again");
