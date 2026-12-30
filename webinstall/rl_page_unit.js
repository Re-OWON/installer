"use strict";
/* What the web page reads out of a failure of the loader and out of its replies: whether the link is lost, and the unit as the page shows it.
   Loaded after rl_wire.js and rl_session.js, before rl_page_state.js. */
const RLPageUnit = ((wire, session) => {
const {AREA_NAMES, hex8, LinkLost, SessionLost, Interrupted} = wire, {AREA_LABEL, unfinishedAreas} = session;

// The failure or its cause: Session.update makes a sentence of its own for a failure after the bootloader.
const isOrCauseIs = (err, test) => [err, err && err.cause].some(test);
const isLost = (err) => isOrCauseIs(err, (e) => e instanceof LinkLost || e instanceof SessionLost || e instanceof Interrupted);
// The loader was silent; a refusal of any kind, also inside an Interrupted, is an answer.
const isNoAnswer = (err) => isOrCauseIs(err, (e) => e instanceof LinkLost || (e instanceof Interrupted && e.noAnswer));
const isBatteryLow = (err) => isOrCauseIs(err, (e) => !!e && e.battery === "low");

// What of the unit changes while it is connected, from the newest reply of the loader (HELLO or STATUS); null: it did not come.
const unitReading = (reply) => ({batteryMv: reply && reply.batteryMv, unfinished: reply && unfinishedAreas(reply.unfinished)});

function describeUnit(session) {
  const {hello} = session;
  return {version: hello.version, chipId: hex8(hello.chipId), layout: session.layout(), ...unitReading(session.reported),
    areas: Object.values(hello.areas).map((r) => ({name: AREA_NAMES[r.code], label: AREA_LABEL[AREA_NAMES[r.code]], start: r.start, length: r.length,
      unitBytes: r.unitBytes, access: session.access(AREA_NAMES[r.code])}))};
}

return {isLost, isNoAnswer, isBatteryLow, unitReading, describeUnit};
})(typeof module === "object" ? require("../common/rl_wire.js") : RLWire, typeof module === "object" ? require("../common/rl_session.js") : RLSession);
if (typeof module === "object") module.exports = RLPageUnit;
