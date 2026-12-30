"use strict";
/* The way back to the original firmware (ramloader/README.md "Way back"): the three streams out of the backup taken before the first
   install, what is refused before the first of them, and what a stop or a fault leaves. Loaded after rl_session.js, in the same
   two ways. */
const RLRestore = ((wire, core) => {
const {REASONS, crc32, hex8, sha256Hex, view, Failure, Refused, ORIGINAL_FLAG} = wire;
const {AREA_LABEL, RAM, FPGA_HELD, UNKNOWN_FLASH, isOwnFpgaImage, unfinishedAreas, STARTS_WITHOUT, TOLD_BY_CALLER, sameChips, wholeBackup, verifyBackup, fpgaUnread, tagOf, textAt, TAG_AT, TAG_BYTES, MODEL_AT, MODEL_BYTES, hasImage, noImageText, boardRefusal} = core;

/* Offsets in internal.bin. codeBytes, codeCrcs: ramloader/src/formats.rs ORIGINAL_CODE_BYTES, ORIGINAL_CODE_CRCS; appAt: app_start.rs
   ORIGINAL_APP_BASE; recordAt: layout.rs RECORD, the 16 bytes the loader erases and does not write. */
const ORIGINAL = {codeBytes: 0x8004, codeCrcs: [0xD859BAE6, 0xDD1252DB], appAt: 0xC800, recordAt: 0x7CFF0, recordBytes: 16};
// SHA-256 of the app section of OWON's update files: the same app in the file of every model of MODELS (rl_stock.js), whatever its version.
const OWON_APP_SHA256 = "23f322cc4e8a143450fb2d9317530d2cc31cbee430ed073ee417b1fd859151c8";
/* OWON's update file (toolchain/package/upp.py): each byte is stored with KEY added; TABLE: the section table, ENTRY bytes for each of
   its two sections {u32 type, u32 offset, u32 size}. Both have the type APP_TYPE; OWON_APP_SHA256 tells which one is the app. TAG: the model tag. */
const MAKER_FILE = {KEY: [0x94, 0x94, 0x90, 0xA1, 0x91, 0x89, 0x91, 0x92], TABLE: 0x20, ENTRY: 0x40, TAG: 0xA0, HEADER: 0xC8, APP_TYPE: 1};
// Our Scope.upp puts a start code at appAt and the loader image so many bytes behind it: toolchain/package/loader_start.py START_CODE_BYTES.
const START_CODE_BYTES = 0x80;
const IMAGE_MAGIC = [0x52, 0x4C, 0x44, 0xD2];             // ramloader/src/image_header.rs MAGIC, as it stands in the flash
const BATTERY_FLOOR_MV = 3500;                            // ramloader/src/battery.rs: the floor of a write
const ORDER = ["fpga_a", "app", "boot"];                  // the loader takes the bootloader only after the app, in the same start of it

const NOT_ORIGINAL = (where, why) => `The backup in ${where} does not hold the original firmware (${why}): name the backup taken before the ` +
  "first install of this scope.";
// An original backup that was taken while the loader could not read the FPGA flash.
const NO_ORIGINAL_FPGA = (where) => `The backup in ${where} does not hold the FPGA flash, which could not be read when it was taken: nothing is written. ` +
  "Name another backup taken before the first install of this scope.";
// What helps where a file of the original backup is missing or damaged.
const OTHER_COPY = "use another copy of the backup taken before the first install, a new one does not hold the original firmware";
// The folder of the original backup cannot be used: only another folder helps.
class OriginalUnfit extends Failure {}
// OWON's update file for a scope; `version`: that of its model (updateVersion of rl_stock.js), null: the model is not known.
const owonFileText = (version) => `OWON's ${version ? `${version} ` : ""}update file`;
const NO_ORIGINAL_APP = (version) => `This backup was taken after the update by Scope.upp and holds no original firmware: name ${owonFileText(version)}.`;
const NOT_OWONS = (name, model, version) => `${name} is not ${owonFileText(version)} for ${model ? `the ${model}` : "this scope"}: nothing is written.`;
const NOT_PRESENT = (where, how) => `The backup in ${where} is not this scope's flash as it is now: ${how}.`;
// How the user of the command line tool gives a new backup; a page gives its own words for both.
const TOOL_NEW_BACKUP = "take a new backup into another folder and name it with --backup";
const toolAgain = (command) => `take a new backup into another folder and run '${command}' with it`;
// Where the end of a way back differs from the backup: the bytes at recordAt.
const RECORD_NOTE = ` ${ORIGINAL.recordBytes} bytes behind the app stay erased, the backup holds other bytes there.`;

// Whether `appArea`, the flash from ORIGINAL.appAt on, holds the start code and the loader of our Scope.upp and not an app.
const holdsLoaderPackage = (appArea) => IMAGE_MAGIC.every((byte, i) => appArea[START_CODE_BYTES + i] === byte);
// The same of internal.bin: a way back with this backup needs OWON's update file.
const needsOwonFile = (internal) => holdsLoaderPackage(internal.subarray(ORIGINAL.appAt));

/* The bytes in internal.bin that name one scope: the serial number, the model tag and the model, three fields side by side that neither an install nor a
   way back writes. The ids of the chips are the same in many scopes. */
const SCOPE_NAME = {AT: 0x7D828, END: MODEL_AT + MODEL_BYTES};
/* Why the original backup `first` is not of the scope of the present backup `second` (both internal.bin), or null. The sentence names the model tags only
   where they differ, and never the serial number. */
function otherScope(first, originalWhere, second, nowWhere) {
  const [a, b] = [first, second].map((internal) => internal.subarray(SCOPE_NAME.AT, SCOPE_NAME.END));
  if (a.length === b.length && a.every((byte, i) => byte === b[i])) return null;
  const [was, is] = [first, second].map((internal) => tagOf(internal) ?? "not readable");
  const tags = was === is ? "" : ` (model tags ${was} and ${is})`;
  return `The backups in ${originalWhere} and ${nowWhere} are of two different scopes${tags}: nothing is written.`;
}

// The model that internal.bin names, {model, tag}; each null where the field holds no name.
const identityOf = (internal) => ({model: textAt(internal, MODEL_AT, MODEL_BYTES), tag: tagOf(internal)});

/* Why neither the install nor the way back writes to the scope of this backup, or null. Behind the update by our Scope.upp no original firmware
   is left that could tell its model to *IDN?, so the model tag in the backup tells it. */
function otherModel(internal) {
  const other = needsOwonFile(internal) ? boardRefusal(internal, []) : null;
  return other && `${other} The scope holds only the loader now.`;
}

/* The app section of OWON's update file {name, blob} for the scope {model, tag, version}: identityOf and the version of owonFileText; a Failure for any other file. The files of the
   other models hold the same app, so the tag in the file tells them apart. */
async function owonApp({name, blob}, {model, tag, version}) {
  if (blob.length < MAKER_FILE.HEADER) throw new Failure(NOT_OWONS(name, model, version));
  const plain = blob.map((byte, i) => byte - MAKER_FILE.KEY[i % MAKER_FILE.KEY.length]), fields = view(plain);
  for (const at of [MAKER_FILE.TABLE, MAKER_FILE.TABLE + MAKER_FILE.ENTRY]) {
    const [type, offset, size] = [0, 4, 8].map((field) => fields.getUint32(at + field, true)), app = plain.subarray(offset, offset + size);
    if (type === MAKER_FILE.APP_TYPE && await sha256Hex(app) === OWON_APP_SHA256) {
      const fileTag = textAt(plain, MAKER_FILE.TAG, MAKER_FILE.HEADER - MAKER_FILE.TAG);
      if (fileTag === tag) return app;
      throw new Failure(`${name} is OWON's update file for a scope with the model tag ${fileTag}, and this scope has the tag ${tag}: nothing is written.`);
    }
  }
  throw new Failure(NOT_OWONS(name, model, version));
}

/* What can be judged without the scope: both backups whole, of one unit, and the first one with the original firmware in it. Where the
   loader package took the place of the original app, that app comes out of `owonFile` {name, blob}, and only out of the file for the model of the scope: it is
   the answer, for planRestore; else null. `updateVersion`: that of rl_stock.js, which is loaded after this file. */
async function checkFiles(original, originalWhere, now, nowWhere, owonFile, updateVersion) {
  const first = await wholeBackup(original, originalWhere, null, OTHER_COPY).catch((err) => { throw err instanceof Failure ? new OriginalUnfit(err.message) : err; });
  const second = await wholeBackup(now, nowWhere);
  if (!sameChips(first, second)) throw new Failure(`The backups in ${originalWhere} and ${nowWhere} are of two different scopes: nothing is written.`);
  if (!first.files["fpga.bin"]) throw new OriginalUnfit(NO_ORIGINAL_FPGA(originalWhere));
  const internal = original["internal.bin"];
  if (internal.length < ORIGINAL.recordAt + ORIGINAL.recordBytes) throw new OriginalUnfit(NOT_ORIGINAL(originalWhere, "its internal flash file is too short"));
  const foreign = otherScope(internal, originalWhere, now["internal.bin"], nowWhere);
  if (foreign) throw new OriginalUnfit(foreign);
  if (!ORIGINAL.codeCrcs.includes(crc32(internal.subarray(0, ORIGINAL.codeBytes)))) throw new OriginalUnfit(NOT_ORIGINAL(originalWhere, "its bootloader is another one"));
  if (!needsOwonFile(internal)) return null;
  const other = otherModel(internal);
  if (other) throw new Failure(other);
  const scope = identityOf(internal), version = updateVersion(scope.tag);
  if (owonFile === null) throw new Failure(NO_ORIGINAL_APP(version));
  return owonApp(owonFile, {...scope, version});
}

// The original app over its whole range, erased bytes behind it.
function appBytes(internal, app) {
  if (!needsOwonFile(internal)) return internal.subarray(ORIGINAL.appAt, ORIGINAL.recordAt);
  if (app === null) throw new Failure(NO_ORIGINAL_APP(null));
  const out = new Uint8Array(ORIGINAL.recordAt - ORIGINAL.appAt).fill(0xFF);
  out.set(app);
  return out;
}

/* The three streams [{area, start, data}] in the order of the loader, cut from the files of the original backup by the rows of HELLO.
   `app`: the answer of checkFiles. */
function streamsOf(original, hello, app = null) {
  const internal = original["internal.bin"], fpga = original["fpga.bin"];
  const appAt = hello.row("app").start - hello.row("internal").start, slotBytes = hello.row("fpga_a").length;
  const all = {
    fpga_a: {start: 0, data: fpga.subarray(0, slotBytes)},
    app: {start: ORIGINAL.appAt - appAt, data: appBytes(internal, app)},
    boot: {start: 0, data: internal.subarray(0, ORIGINAL.appAt)},
  };
  return ORDER.map((area) => ({area, ...all[area]}));
}

// The first 8 bytes of `vectors` are the stack pointer and the reset vector of an app of `length` bytes at the address `base`.
function startsApp(vectors, base, length) {
  const [stack, start] = [view(vectors).getUint32(0, true), view(vectors).getUint32(4, true)];
  return stack > RAM.start && stack <= RAM.end && start % 2 === 1 && start >= base + 8 && start < base + length;
}

/* Both backups against the unit that answers, the app of the original one against its place, the battery, then the present backup as
   proof to the loader. Nothing is written here; the answer is the plan of `restore`. `newBackup`: what to do when the present backup is
   not the unit's, without its full stop; `originalApp`: the answer of checkFiles. */
async function planRestore(session, original, originalWhere, now, nowWhere, newBackup = TOOL_NEW_BACKUP, originalApp = null) {
  const hello = session.hello;
  await verifyBackup(original, hello, originalWhere, null, OTHER_COPY);
  const proof = await verifyBackup(now, hello, nowWhere);
  const streams = streamsOf(original, hello, originalApp), app = streams.find((stream) => stream.area === "app"), base = hello.row("app").start + app.start;
  if (!startsApp(app.data, base, app.data.length)) throw new OriginalUnfit(NOT_ORIGINAL(originalWhere, `no app begins at 0x${hex8(base).toUpperCase()}`));
  const {batteryMv} = await session.status();
  if (batteryMv < BATTERY_FLOOR_MV) throw batteryStop(batteryMv);
  await session.link.requirePinnedImage();
  try { await session.prove(proof); } catch (err) {
    if (err instanceof Refused && REASONS[err.reason] === "CrcMismatch") throw new Failure(NOT_PRESENT(nowWhere, newBackup));
    throw err;
  }
  const record = original["internal.bin"].subarray(ORIGINAL.recordAt, ORIGINAL.recordAt + ORIGINAL.recordBytes);
  return {streams, note: record.some((byte) => byte !== 0xFF) ? RECORD_NOTE : ""};
}
const REASONS_BY_NAME = Object.fromEntries(Object.entries(REASONS).map(([code, name]) => [name, Number(code)]));

// The stop for the battery before the first request that writes: the sentence and the field `battery` of the loader's own refusal (Refused).
const batteryStop = (batteryMv) => Object.assign(new Failure(wire.refusalSentence(REASONS_BY_NAME.BatteryLow, 0, batteryMv)),
  {battery: wire.batteryFault(REASONS_BY_NAME.BatteryLow, batteryMv)});

const SWITCH = "Switch the scope off and on: it starts the original firmware.";

/* Sends the plan: each stream CHECK then WRITE with the original flag. `onWritten({area, length, crc32})` hears each finished stream.
   The loader restarts nothing: the unit starts the original firmware at the next power-on. */
async function restore(session, plan, onWritten = () => {}) {
  for (const {area, start, data} of plan.streams) {
    const crc = await session.resumable(async () => {
      await session.stream("CHECK", area, ORIGINAL_FLAG, start, data);
      return session.stream("WRITE", area, ORIGINAL_FLAG, start, data);
    }, `writing ${AREA_LABEL[area]}`, TOLD_BY_CALLER);                 // the state of the unit says how to go on
    onWritten({area, length: data.length, crc32: crc});
  }
  return `The original firmware is written and the loader confirmed all three parts. ${SWITCH}${plan.note}`;
}

// The FPGA flash of this scope is not read, for the clause `why` (fpgaUnread; null: it is read): the loader writes none of its parts then.
const unreadText = (why) => why && `The FPGA flash was not read: ${why}. So nothing is written to the scope. Take a backup: report.txt comes with it.`;

/* What each of the three parts holds, judged from the flash as it is and from no earlier run: {fpga_a, app, boot}, each "ours", "original"
   or "none" (erased, half written, anything else), boot also "unknown" (a bootloader the loader does not know), app also "loader" (what the
   update by our Scope.upp leaves behind the original bootloader), fpga_a also "unread" (the loader does not read that chip). The loader writes the bytes
   that are judged here last (ramloader/README.md "Way back", column "written last"), so a part that shows them is whole.
   Limit: a power cut within the one program of the held bytes of slot A leaves some of them, and the slot reads as whole here; the CHECK
   of the next run compares the slot with the file, and its WRITE then writes it again.
   `read`: layout = Session.layout(); unfinished = the area names of a STATUS; bootCodeCrc = the CRC-32 of the first ORIGINAL.codeBytes of
   the internal flash; ownApp = Session.holdsApp(); appHead = the bytes at ORIGINAL.appAt up to the end of IMAGE_MAGIC; appBase = the address of those;
   slotHead = the bytes of FPGA slot A up to FPGA_HELD.END, null: they cannot be read. */
function unitState({layout, unfinished, bootCodeCrc, ownApp, appHead, appBase, slotHead}) {
  const open = (area, held) => unfinished.includes(area) ? "none" : held;
  const boot = ORIGINAL.codeCrcs.includes(bootCodeCrc) ? "original" : layout === "ours" ? "ours" : layout === "unknown" ? "unknown" : "none";
  const behind = open("boot", boot) === "original" ? "loader" : "none";       // no other bootloader starts it
  const app = ownApp ? "ours" : holdsLoaderPackage(appHead) ? behind : startsApp(appHead, appBase, ORIGINAL.recordAt - ORIGINAL.appAt) ? "original" : "none";
  const slot = !slotHead ? "unread" : slotHead.subarray(FPGA_HELD.AT).every((byte) => byte === 0xFF) ? "none" : isOwnFpgaImage(slotHead) ? "ours" : "original";
  return {fpga_a: slotHead ? open("fpga_a", slot) : slot, app: open("app", app), boot: open("boot", boot)};
}

// "ours" or "original" when all three parts are of that firmware (a slot that is not read says nothing), "loader" for a scope whose program is our loader, else null.
function wholeFirmware(state) {
  if (state.app === "loader") return "loader";
  return ORDER.every((area) => [state.boot, "unread"].includes(state[area])) && ["ours", "original"].includes(state.boot) ? state.boot : null;
}

const UNREAD_THEN = {original: ` Then ${SWITCH[0].toLowerCase()}${SWITCH.slice(1)}`, ours: " The scope may be switched off: it then starts the Re:OWON firmware."};

/* The state of `unitState` in one text: what is in the flash, whether the scope may be switched off, what it starts then, what to run.
   `again`: the clause that says how to go on; it begins "take a new backup into another folder". */
function stateSentence(state, again) {
  const whole = wholeFirmware(state), labels = (held) => ORDER.filter((area) => state[area] === held).map((area) => AREA_LABEL[area]).join(" and ");
  if (state.noImage) return `${noImageText(state.noImage)} Then switch the scope off and on.`;
  if (state.boot === "unknown") return UNKNOWN_FLASH;
  if (state.unread && whole) return `${unreadText(state.unread)}${UNREAD_THEN[whole] ?? ""}`;
  if (whole === "loader") return "The loader runs from the scope's flash. Make the backup.";
  if (whole === "original") return `All three parts of the original firmware are in the flash. ${SWITCH}`;
  if (whole === "ours") {
    return "Nothing of the original firmware is in the flash; the scope may be switched off (it then starts the Re:OWON firmware). To restore, " +
      `${again.replace("a new backup into another folder", "a backup")}.`;
  }
  const holds = `With ${labels("original") || "nothing"} of the original firmware in the flash${labels("none") && `, ${labels("none")} unfinished`}`;
  const then = state.unread ? `ask for help: nothing is written, because the FPGA flash was not read (${state.unread})` : again;
  if (state.boot !== "ours") return `${holds}: do not switch the scope off, it may not start again; leave it on USB power, ${then}.`;
  const starts = state.app !== "ours" ? STARTS_WITHOUT.app
    : state.fpga_a === "none" ? STARTS_WITHOUT.fpga_a
    : "the Re:OWON firmware, with the image of the original firmware in FPGA slot A";
  return `${holds}: the scope may be switched off (it then starts ${starts}), but it is not restored yet; ${then}.`;
}

/* The name of a scope with the original firmware whose board has no image of ours, or null: the calibration data names such a board, and either all
   three parts are original or the original app stands behind a bootloader that the loader does not know. */
async function scopeWithoutImage(session, state) {
  if (wholeFirmware(state) !== "original" && !(state.boot === "unknown" && state.app === "original")) return null;
  const names = await session.read("internal", TAG_AT, MODEL_AT + MODEL_BYTES - TAG_AT), tag = textAt(names, 0, TAG_BYTES);
  return tag === null || hasImage(tag) ? null : textAt(names, MODEL_AT - TAG_AT, MODEL_BYTES) ?? tag;
}

/* The state of the unit that answers `session`, read now: {fpga_a, app, boot, unread, noImage, sentence}; unread = fpgaUnread. It sends STATUS, CRC and READ only, so it needs
   no proof and writes nothing; a link that is down throws, and then nothing is known before the loader answers again. */
async function readUnitState(session, again) {
  const hello = session.hello, appBase = hello.row("internal").start + ORIGINAL.appAt, unread = fpgaUnread(hello.chips(), hello.unreadableNames());
  const state = unitState({
    layout: session.layout(), unfinished: unfinishedAreas((await session.status()).unfinished),
    bootCodeCrc: await session.crc("internal", 0, ORIGINAL.codeBytes), ownApp: await session.holdsApp(),
    appHead: await session.read("internal", ORIGINAL.appAt, START_CODE_BYTES + IMAGE_MAGIC.length), appBase,
    slotHead: unread ? null : await session.read("fpga_a", 0, FPGA_HELD.END),
  });
  const read = {...state, unread, noImage: await scopeWithoutImage(session, state)};
  return {...read, sentence: stateSentence(read, again)};
}

/* In the place of that state when the loader does not answer; `again` as in stateSentence, or nothing where the page tells the steps. The
   loader may still run on the scope, so it is only connected again: a new start of it needs the scope off. */
const stateNotRead = (again) => `The state of the scope was not read: do not switch it off.${again ? ` Check the cable, then ${again}.` : ""}`;

// The longest the loader is busy with one piece of a restore, which may erase a unit of FPGA slot A and compare the whole stream.
const longestPieceS = (hello) => wire.replyDeadlineS(hello.row("fpga_a").length, hello.row("fpga_a").unitBytes);

return {ORIGINAL_FLAG, ORIGINAL, MODEL_AT, identityOf, noImageText, unreadText, needsOwonFile, owonFileText, otherModel, OWON_APP_SHA256, owonApp, BATTERY_FLOOR_MV, ORDER, OriginalUnfit, checkFiles, streamsOf, planRestore, restore, toolAgain, unitState,
  wholeFirmware, stateSentence, readUnitState, stateNotRead, longestPieceS};
})(typeof module === "object" ? require("./rl_wire.js") : RLWire, typeof module === "object" ? require("./rl_session.js") : RLSession);
if (typeof module === "object") module.exports = RLRestore;
