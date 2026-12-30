"use strict";
/* The way back for a scope whose program is the loader itself (ramloader/README.md "Over the loader's own copy"): the app of the original firmware, out of
   OWON's update file, takes the place of the loader. HELLO opens this one write (Hello.ownCopy); any loader that opens it is used, whatever the pin says.
   Loaded after rl_restore.js, in the same two ways. The caller saves the backup first; its order: appFrom, present (not when ownCopy.mustRepeat), putBack. */
const RLRescue = ((wire, core, wayBack) => {
const {REASONS, TOOL, crc32, replyDeadlineS, Failure, LinkLost, Refused, SessionLost} = wire;
const {ORIGINAL_FLAG, SWITCH} = wayBack;

/* The app of the original firmware: its place in the area app, its length and its CRC-32. The update files of all models hold the same one, so the CRC-32
   judges the file and, after a lost reply, the flash. */
const ORIGINAL_APP = {start: 0x6800, length: 458684, crc32: 0x42DB5015};
// How long the loader may be silent in the last step, which replaces its own copy (ramloader/README.md).
const LAST_STEP_S = 180.0;
// A fault of the flash is answered with the same write so many times before the owner is told.
const FAULTS_UNTIL_TOLD = 3;

// What the flash holds when a rescue does not end well, for the two questions of an owner: may it be switched off, and what comes next.
const LEFT = Object.freeze({LOADER: "loader", NOTHING_STARTS: "nothing starts", NOT_KNOWN: "not known"});
const LEFT_TEXT = {
  [LEFT.LOADER]: "The original app is not back yet. The loader is still whole in the flash: the scope may be switched off, and it then starts the loader again.",
  [LEFT.NOTHING_STARTS]: "The original app is only partly written, and the scope would not start again: do not switch it off and do not unplug it.",
  [LEFT.NOT_KNOWN]: "Whether the original app is written is not known: do not switch the scope off and do not unplug it.",
};
const leftBy = (ownCopy) => ownCopy === null ? LEFT.NOT_KNOWN : ownCopy.mustRepeat ? LEFT.NOTHING_STARTS : LEFT.LOADER;

const STAY_ON = "The original app is being written: do not switch the scope off and do not unplug it until this step ends. The last part takes up to 3 minutes " +
  "without a sign.";
const DONE = `The original app is back in the scope, and its CRC-32 is right. The loader is no longer in the flash. ${SWITCH}`;
const NOTHING_TO_DO = "The loader does not stand in the place of the original app of this scope, so there is nothing to put back: nothing was written.";
const OTHER_APP = "The loader wants another app than the one this program knows: the two differ in version, nothing was written.";
const NOT_THE_FILE = (name) => `${name} is not OWON's update file with the app of the original firmware (the Scope.upp of Re:OWON is not it either): nothing is sent.`;

const isFlashFault = (err) => err instanceof Refused && REASONS[err.reason] === "FlashFault";
// What happened. The advice of a refusal can be to start the loader again: it is told only where the scope may be switched off.
const whyOf = (err, left) => err instanceof LinkLost || err instanceof Refused && left !== LEFT.LOADER && !isFlashFault(err) ? `${err.fact}.` : err.message;
// A rescue that the Failure `err` ended. `left`: one of LEFT; the message ends with what the caller's `howOn` says for it.
class RescueStopped extends Failure {
  constructor(err, left, howOn) { super(`${whyOf(err, left)} ${LEFT_TEXT[left]} ${howOn[left]}`); this.left = left; }
}

// Whether the whole original app is in the flash.
const holdsOriginalApp = async (session) => await session.crc("app", ORIGINAL_APP.start, ORIGINAL_APP.length) === ORIGINAL_APP.crc32;

/* The write that HELLO opened, {mustRepeat}, or null: the original app is there already, whole. A Failure: this scope has no use for a rescue. */
async function needed(session) {
  const {ownCopy} = session.hello;
  if (ownCopy === null) {
    if (await holdsOriginalApp(session)) return null;
    throw new Failure(NOTHING_TO_DO);
  }
  if (Object.entries(ORIGINAL_APP).some(([field, value]) => ownCopy[field] !== value)) throw new Failure(OTHER_APP);
  return ownCopy;
}

// The original app out of OWON's update file {name, blob}; a Failure for any other file.
function appFrom({name, blob}) {
  const app = wayBack.appSections(blob).apps.find((bytes) => bytes.length === ORIGINAL_APP.length && crc32(bytes) === ORIGINAL_APP.crc32);
  if (app === undefined) throw new Failure(NOT_THE_FILE(name));
  return app;
}

/* The battery, then the backup `files` of `where` as proof to the loader. The scope may have been switched off since the backup, while the owner looked for
   the file: the link is picked up again. */
async function present(session, files, where) {
  const proof = await core.verifyBackup(files, session.hello, where);
  await session.resumable(async () => { await wayBack.requireBattery(session); await session.prove(proof); }, "accepting the backup");
}

// Opens the port again until the loader answers a HELLO, for as long as its last step can take.
async function findAgain(session) {
  const {host, link} = session, end = host.now() + LAST_STEP_S;
  for (;;) {
    await host.sleep(TOOL.RECONNECT_PAUSE_S);
    try {
      await host.reopen();
      link.reconnect();
      return await session.sayHello(Math.max(replyDeadlineS(), end - host.now()));
    } catch (err) {
      if (!(err instanceof Failure) || host.now() >= end) throw err;
    }
  }
}

/* After a lost link or session: true when the whole app is in the flash, false when the same write can go again. The loader forgot the proof at this HELLO,
   and it takes the old one only while no page was written; without its proof only the repeat of the last step is open. */
async function writtenAfterAll(session, lost, howOn) {
  const stopped = (left) => new RescueStopped(lost, left, howOn);
  try {
    const {ownCopy} = await findAgain(session);
    if (await holdsOriginalApp(session)) return true;
    if (ownCopy === null) throw stopped(LEFT.NOT_KNOWN);
    if (!ownCopy.mustRepeat) await session.prove(session.proofCrc);
    return false;
  } catch (err) {
    if (err instanceof RescueStopped || !(err instanceof Failure)) throw err;
    throw stopped(err instanceof Refused && REASONS[err.reason] === "CrcMismatch" ? LEFT.LOADER : LEFT.NOT_KNOWN);
  }
}

// What a refusal leaves in the flash, asked of the loader.
async function leftNow(session) {
  try { return leftBy((await session.sayHello(replyDeadlineS())).ownCopy); } catch (err) {
    if (!(err instanceof Failure)) throw err;
    return LEFT.NOT_KNOWN;
  }
}

/* CHECK and WRITE of `app` (appFrom) until it is in the flash; the answer is the last sentence. A RescueStopped says what the flash holds instead.
   `howOn`: LEFT -> the sentence that says how the owner goes on. `onWrite()` is called in front of each WRITE: the place for STAY_ON.
   `onFault(text)`: the flash took the last step FAULTS_UNTIL_TOLD times not; true: the owner has read `text`, write again; false: give up. */
async function putBack(session, app, {howOn, onWrite, onFault}) {
  let faults = 0, reconnects = 0;
  for (;;) {
    try {
      session.link.acceptOwnCopy();
      await session.stream("CHECK", "app", ORIGINAL_FLAG, ORIGINAL_APP.start, app);
      onWrite();
      await session.stream("WRITE", "app", ORIGINAL_FLAG, ORIGINAL_APP.start, app, LAST_STEP_S);
      return DONE;
    } catch (err) {
      if (!(err instanceof Failure)) throw err;
      if (err instanceof LinkLost || err instanceof SessionLost) {
        if (await writtenAfterAll(session, err, howOn)) return DONE;
        reconnects += 1;
        if (reconnects <= TOOL.RECONNECTS) continue;
      } else if (isFlashFault(err)) {
        faults += 1;
        if (faults % FAULTS_UNTIL_TOLD) continue;                      // in the same session, so the proof still holds
      }
      const stopped = new RescueStopped(err, await leftNow(session), howOn);
      if (stopped.left !== LEFT.NOTHING_STARTS || !(await onFault(stopped.message))) throw stopped;
      reconnects = 0;
    }
  }
}

return {ORIGINAL_APP, LAST_STEP_S, LEFT, LEFT_TEXT, STAY_ON, DONE, RescueStopped, needed, appFrom, present, putBack};
})(typeof module === "object" ? require("./rl_wire.js") : RLWire, typeof module === "object" ? require("./rl_session.js") : RLSession,
  typeof module === "object" ? require("./rl_restore.js") : RLRestore);
if (typeof module === "object") module.exports = RLRescue;
