"use strict";
/* The page on a scope whose program is the loader itself behind a bootloader that the loader does not know: the calls of common/rl_rescue.js in its order, and
   what the page shows meanwhile. Loaded after rl_rescue.js, rl_page_unit.js and rl_page_words.js, before rl_page_state.js.
   state.rescue: null, or {chipId, mustRepeat (the last step stopped: no backup, nothing starts), left (what a stopped write left, a LEFT of rl_rescue.js, or
   null), file (the name of the chosen file of OWON, or null), writing (from the first write to the end), wrote (this visit began a write), done (the original app
   is whole)}. Without `wrote` the page does not know whether that app was ever replaced, so it does not say that it is back. */
const RLPageRescue = ((wire, core, unit, words) => {
const {Failure, WIRE} = wire, {LEFT, LEFT_TEXT, STAY_ON, DONE, RescueStopped, needed, appFrom, present, putBack} = core;
const {RESCUE, BACKUP_SENTENCE, LINK_LOST, CHARGE_FIRST} = words;

const patch = (c, change) => c.set({rescue: {...c.state.rescue, ...change}});
const staysOn = ({left}) => left === LEFT.NOTHING_STARTS || left === LEFT.NOT_KNOWN;

/* Behind the HELLO of a loader: true when its scope is one for this page, with the state set. A loader that this visit started from the original firmware
   (`c.asked`) says nothing of a rescue when the original app is whole: that app started it. */
async function greet(c) {
  const {hello} = c.session, {ownCopy} = hello, unknown = hello.layout() === "unknown";
  const before = c.state.rescue && c.state.rescue.chipId === hello.chipId ? c.state.rescue : null;
  if (ownCopy ? !ownCopy.mustRepeat && !unknown : !before && (!unknown || c.asked)) { c.set({rescue: null}); return false; }
  let write;
  try { write = await needed(c.session); } catch (err) {
    if (!(err instanceof Failure) || unit.isLost(err) || ownCopy || (before && before.left)) throw err;
    c.set({rescue: null});
    return false;
  }
  const mustRepeat = !!write && write.mustRepeat, wrote = !!before && before.wrote;
  c.set({link: "connected", unit: unit.describeUnit(c.session), status: c.session.reported, flash: null, fileProblem: null,
    rescue: {chipId: hello.chipId, mustRepeat, left: mustRepeat ? LEFT.NOTHING_STARTS : null, file: before ? before.file : null, writing: false, wrote, done: write === null}});
  if (write === null && wrote) c.set({ended: `${DONE} ${RESCUE.sendIfSaved}`});
  return true;
}

function chooseFile(c, file) {
  return c.act("chooseRescueFile", async () => {
    c.rescueApp = appFrom({name: file.name, blob: await c.readFile(file)});
    patch(c, {file: file.name});
  });
}

function write(c) {
  return c.act("rescue", async () => {
    const files = c.state.rescue.mustRepeat ? null : c.present;
    c.set({batteryLow: false});
    if (files) await present(c.session, files.files, files.where);
    try {
      await putBack(c.session, c.rescueApp, {howOn: RESCUE.howOn(LEFT), onWrite: () => patch(c, {writing: true, wrote: true}), onFault: async () => false});
    } catch (err) {
      const {writing, left: before} = c.state.rescue, left = err instanceof RescueStopped ? err.left : writing ? LEFT.NOT_KNOWN : before;
      patch(c, {writing: false, left, mustRepeat: left === LEFT.NOTHING_STARTS});
      if (left === LEFT.LOADER) c.set({backup: "stale"});
      throw err;
    }
    patch(c, {writing: false, left: null, mustRepeat: false, done: true});
    c.set({ended: `${DONE} ${files ? RESCUE.send : RESCUE.noReport}`, unit: null, backup: "stale", link: "none"});
    await c.closePort();
  });
}

// The next step, as nextStep of rl_page_state.js gives it.
function nextStep(s) {
  const {mustRepeat, left, file, wrote, done} = s.rescue, step = (id, text) => ({id, text});
  if (done) return step("done", wrote ? s.ended || DONE : `${RESCUE.whole} ${s.backup === "none" ? RESCUE.saveReport : RESCUE.send}`);
  if (s.link !== "connected") return step("connect", staysOn(s.rescue) ? RESCUE.connectAgain : LINK_LOST);
  if (!mustRepeat && s.backup === "saved") return step("loadFiles", BACKUP_SENTENCE.saved);
  if (!mustRepeat && s.backup !== "proven") return step("backup", left === LEFT.LOADER ? RESCUE.newBackup : RESCUE.backup);
  if (!file) return step("rescueFile", mustRepeat ? RESCUE.chooseToRepeat : RESCUE.choose);
  return step("rescueWrite", `${s.batteryLow ? `${CHARGE_FIRST} ` : ""}${mustRepeat ? RESCUE.pressAgain : RESCUE.press}`);
}

// What leaving the page would cost, or null.
const leaveWarning = ({rescue}) => rescue.writing ? STAY_ON : staysOn(rescue) ? LEFT_TEXT[rescue.left] : null;
const unitNow = ({rescue}) => rescue.left ? RESCUE.now(LEFT)[rescue.left] : RESCUE.nothingWritten;

// The gates of the actions of this page, and the pairs that the other actions get on such a scope.
const notHere = (s) => [!s.rescue, s.rescue?.done ? RESCUE.notNeeded : RESCUE.onlyThis];
const noBackup = (s) => [!s.rescue?.mustRepeat, RESCUE.backupNotNeeded];
function gates(s, idle, online) {
  const here = [!!s.rescue && !s.rescue.done, RESCUE.notNeeded], backup = [!!s.rescue?.mustRepeat || s.backup === "proven", BACKUP_SENTENCE[s.backup]];
  return {chooseRescueFile: [idle, here], rescue: [idle, here, online, backup, [!!s.rescue?.file, RESCUE.noFile]]};
}

// The line under the bar while the loader writes. With the last piece it replaces its own copy and answers only at the end: the bar shows no number then.
function progress(p) {
  if (p.what !== "write") return null;
  return p.total - p.done <= WIRE.PIECE_BYTES ? {line: RESCUE.lastStep, value: null} : null;
}

return {greet, chooseFile, write, nextStep, leaveWarning, unitNow, notHere, noBackup, gates, progress};
})(typeof module === "object" ? require("../common/rl_wire.js") : RLWire, typeof module === "object" ? require("../common/rl_rescue.js") : RLRescue,
  typeof module === "object" ? require("./rl_page_unit.js") : RLPageUnit, typeof module === "object" ? require("./rl_page_words.js") : RLPageWords);
if (typeof module === "object") module.exports = RLPageRescue;
