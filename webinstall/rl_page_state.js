"use strict";
/* What only the web page needs beside the drawing and its port: one pure function from the state of the page to the allowed actions
   (allowedActions) and the Controller. Loaded after rl_wire.js, rl_session.js, rl_restore.js, rl_start.js, rl_page_start.js and rl_page_port.js;
   RL is this file, rl_wire.js, rl_session.js, rl_page_start.js and rl_page_port.js in one object, for the drawing code and the tests. */
const RL = ((wire, session, pageStart, pagePort, wayBack) => {
const {
  AREA_NAMES, crc32, hex8, reasonOf, Failure, LinkLost, Refused, SessionLost, Interrupted,
} = wire;
const {AREA_LABEL, INSTALL_ORDER, UNKNOWN_FLASH, isoDate, Session, verifyBackup, FolderStore, DownloadStore, readChosen, releaseParts, sourceBytes,
  singleFileBytes, ENDS, NEW_IMAGE_TEXT, SWITCHED_OFF_TEXT, NO_ANSWER_TEXT, restoreModeHint, NotRestarted, switchOffClause, unfinishedAreas, UNTESTED_DISPLAY, displayKind} = session;
const {programOn, loaderFileFault, fetchRelease, startLoader, startLoaderStock, StreamStopped, stockCase, stopSentence, updateFileText} = pageStart;
const {NO_SERIAL, ignoringErrors, WebSerialPort} = pagePort;
const {OriginalUnfit, checkFiles, planRestore, restore, readUnitState, wholeFirmware, stateNotRead, longestPieceS} = wayBack;

// ---------------------------------------------------------------- what the page allows
/* The state of the page (the object of Controller, below) -> what may be done now. `gates` is the one table: per action the
   ordered [ok, sentence] pairs; the first that fails is the reason the action is blocked, as a sentence for the user. The buttons
   show allowedActions, the Controller asks blockedBy before it sends anything. */
const FILE_AREAS = INSTALL_ORDER;
const RELEASE_AREAS = ["boot", "app", "fpga_b", "fpga_a"];    // what Install writes out of the release file
const SINGLE_AREAS = ["drive", "fpga_b"];                     // what may have a file of its own; for slot B it takes the place of the release part
const BUSY = "Another step is still running: wait until it has finished.";
const NOT_CONNECTED = "The scope is not connected: connect first.";
const LINK_LOST = "The link to the scope is lost: check the cable and connect again.";
const STARTER_RUNS = {
  app: "The scope runs the Re:OWON firmware.",
  rescue: "The scope is in rescue mode.",
  original: "The scope runs the original firmware.",
};
const NO_RELEASE = "No release file is chosen: choose REOWON.UPP in step 1.";
const CHOOSE_AGAIN = "The loader runs. Press Connect once more and choose the scope again: it is a new port now.";
const START_FIRST = "The loader does not run on the scope yet: start it first.";
const NOTHING_WRITTEN = "Nothing was written to the flash.";
const START_AGAIN = "Press Connect and start the loader again.";
const SWITCH_OFF_START = "Switch the scope off and on again, then press Connect and start the loader again.";
const NO_FOLDER = "This browser cannot save into a folder: take the backup as downloads and choose the saved files again.";
const FPGA_B_SWITCH = "FPGA slot B is the frozen fallback: a file of its own is written only when its switch is on.";
const BOOT_UNFINISHED = "The bootloader on the scope is not finished: write the bootloader again first, and do not switch the scope off.";
const BOOT_UNFINISHED_NOW = "The bootloader on the scope is not the file's, it may be half written: do not switch the scope off.";
const BOOT_CUT = "A scope that is switched off now may then not start. Keep it on USB power and leave this page open: it checks the bootloader at the " +
  "next Connect.";
const WHEN_CUT = 'see "When something is cut" in INSTALL.md.';
/* The link was lost behind the confirmation of the bootloader, or while the way back wrote its bootloader, and a Connect after that got no
   answer either. `again`: what the user does once the scope answers. */
const STILL_SILENT = {
  step: (again) => "The loader still does not answer. Unplug the USB cable, plug it in again and press Connect. If that fails too, the loader has stopped: hold the power " +
    "key for two seconds to switch the scope off, switch it on, then press Connect and " +
    `${again}. If the screen then stays dark and the PC shows no port, ${WHEN_CUT}`,
  heading: "The loader does not answer.",
  warning: "A scope that is switched off with a half-written bootloader may not start again. Switch it off only when the second Connect fails too.",
  now: "The loader may have stopped; the bootloader may be half written.",
};
/* A way back that is begun, with its state not read: the bootloader may be half written (restore.bootBegun), or the way back did not reach it.
   A confirmed bootloader of an install (afterCommit) has its own sentences. */
const wayBackUnread = (s) => s.restore.begun && !s.flash && !s.afterCommit;
const wayBackInBoot = (s) => wayBackUnread(s) && s.restore.bootBegun;
const wayBackBeforeBoot = (s) => wayBackUnread(s) && !s.restore.bootBegun;
const stillSilent = (s) => (s.afterCommit || wayBackInBoot(s)) && s.link === "lost" && s.connectFailed;
const ORIGINAL_FIRMWARE = "This scope has the original firmware. The first install writes the bootloader and the firmware together.";
const NO_FIRMWARE = `The scope has the Re:OWON bootloader but no complete firmware: ${switchOffClause("app")}.`;
const NO_APP_CHOSEN = "The scope has no complete firmware: choose the release file REOWON.UPP in step 1.";
const REST_NOT_CHOSEN = "The scope does not have every file of the install yet: choose the release file REOWON.UPP in step 1.";
const NEW_BACKUP_THEN_REST = "Take a new backup into another folder, then press Install: the rest is written.";
const CHARGE_FIRST = "The battery was too low to write flash: leave the scope connected until it is charged.";
const BACKUP_SENTENCE = {
  none: "Nothing is written before a backup of the scope has been read back from the disk and found equal: take a backup first, or load the folder of an earlier one.",
  saved: "The backup files are saved but not compared with the scope yet: choose the saved files again.",
  stale: "The scope was written after this backup, so the backup no longer shows the scope as it is: take a new backup first.",
};
const CONFIRM_RISK = "Confirm first that you know the risk of writing the bootloader.";
const CONFIRM_DISPLAY = `${UNTESTED_DISPLAY}: confirm first that you want to install all the same.`;
const displayAsked = (s) => !!s.display && !s.display.tested;          // the question of the install card; the way back never asks it
// The way back to the original firmware (rl_restore.js): the page's words for how it goes on, and the next step while it is begun.
const RESTORE_AGAIN = "take a new backup into another folder, then press Write the original firmware";
// On a scope with a part of a firmware that this page did not write: an install or a way back may have stopped there.
const EITHER_AGAIN = "take a new backup into another folder, then press Install with REOWON.UPP chosen, or Write the original firmware";
const EITHER_BACKUP = "Take a new backup into another folder.";
const EITHER_CHOOSE = "Choose the release file REOWON.UPP in step 1, or the folder of the original backup in step 4.";
const BOOT_NOT_WHOLE = "The bootloader on the scope is not finished: do not switch the scope off.";
const RESTORE_LINK_LOST = `Check the cable, wait a minute, then press Connect and choose the scope again. If the PC shows no port of the scope, ${WHEN_CUT}`;
const RESTORE_LOST_BEFORE_BOOT = "The bootloader was not changed. Check the cable, then press Connect and choose the scope again; if the loader does not answer, " +
  "switch the scope off and on and start the loader again.";
const RESTORE_NOT_READ = "The page does not know what the scope holds until the loader answers again. The bootloader may be half written, and a scope that " +
  "is switched off now may then not start. Keep it on USB power and leave this page open.";
const RESTORE_NOT_READ_BEFORE_BOOT = "The page does not know what the scope holds until the loader answers again. The bootloader was not changed, so the scope " +
  "may be switched off; its firmware may then not start.";
const RESTORE_RUNNING = "The original firmware is being written: leaving now, or unplugging the scope, can leave it unable to start.";
const RESTORE_NEXT = {
  backup: "Take a new backup into another folder, then press Write the original firmware: the rest is written.",
  confirm: "Confirm the risk of writing the bootloader, then press Write the original firmware.",
  press: "Press Write the original firmware: the rest is written.",
  start: "Press Write the original firmware.",
  choose: "Choose another folder in step 4: a whole backup that was taken before the first install.",
};
// What the flash holds as it was read last (`s.flash`): a part of a firmware; then also a bootloader that may not start.
const partOnly = (s) => !!s.flash && s.flash.boot !== "unknown" && wholeFirmware(s.flash) === null;
const bootNotWhole = (s) => partOnly(s) && s.flash.boot === "none";
const wayBackNow = (s) => s.flash ? s.flash.sentence : wayBackBeforeBoot(s) ? "The state of the scope was not read; the bootloader was not changed." : stateNotRead();
// Why the loader does not answer on this link, for the actions that need it.
const OFFLINE = {none: NOT_CONNECTED, lost: LINK_LOST, app: START_FIRST, rescue: START_FIRST, original: START_FIRST, started: CHOOSE_AGAIN};
// The chosen files that are not of the release file.
const isSingle = (s, area) => !!s.files[area] && !s.files[area].release;
const singleFiles = (s) => SINGLE_AREAS.filter((area) => isSingle(s, area));
// The way back is what the user does next: its original backup is chosen, and no file that it does not write.
const restoreChosen = (s) => !!s.restore.original && !singleFiles(s).length;
// The last steps of the way back, once the backup is proven: another folder for one that was refused, the risk, the button (`press` = its text).
const pressStep = (s, press) => s.restore.original?.unfit ? {id: "chooseOriginal", text: RESTORE_NEXT.choose} : s.restore.confirmed ? {id: "restore", text: press} : {id: "restoreConfirm", text: RESTORE_NEXT.confirm};
const unknownFlash = (s) => !!s.unit && s.unit.layout === "unknown";

function gates(s) {
  const idle = [!s.busy, BUSY];
  const online = [s.link === "connected", OFFLINE[s.link]];
  const folder = [s.folderSupported, NO_FOLDER];
  const starter = [s.link in STARTER_RUNS, s.link === "connected" ? "The loader runs already." : OFFLINE[s.link]];
  return {
    connect: [idle, [s.serialSupported, NO_SERIAL], [s.link !== "connected", "The scope is connected already."]],
    startLoader: [idle, starter, [!stockStop(s), "Not possible with the firmware on this scope."], [!!s.release, "Choose the release file first."]],
    readState: [idle, online],
    backupFolder: [idle, online, folder],
    backupDownload: [idle, online],
    loadFolder: [idle, online, folder],
    loadFiles: [idle, online],
    chooseFile: [idle], chooseRelease: [idle], loadRelease: [idle], removeFile: [idle], setUnfreeze: [idle], setBootConfirmed: [idle], setDisplayConfirmed: [idle],
    chooseOriginal: [idle], setRestoreConfirmed: [idle], checkUpdate: [idle],
    restore: [idle, online, [!unknownFlash(s), UNKNOWN_FLASH], [!s.afterCommit, BOOT_UNFINISHED],
      [!!s.restore.original, "Choose the folder of the original backup first."],
      [!singleFiles(s).length, "Remove the files chosen in step 3 first: this step writes only the backup."],
      [s.backup === "proven", BACKUP_SENTENCE[s.backup]], [s.restore.confirmed, CONFIRM_RISK]],
    install: [idle, online, [!unknownFlash(s), UNKNOWN_FLASH], [s.backup === "proven", BACKUP_SENTENCE[s.backup]],
      [Object.keys(s.files).length > 0, NO_RELEASE],
      [!s.afterCommit || !!s.files.boot, BOOT_UNFINISHED], [s.unwritten !== "app" || !!s.files.app, NO_APP_CHOSEN],
      [!isSingle(s, "fpga_b") || s.unfreeze, FPGA_B_SWITCH], [!s.fileProblem, s.fileProblem],
      [!displayAsked(s) || s.displayConfirmed, CONFIRM_DISPLAY], [!s.files.boot || s.bootConfirmed, CONFIRM_RISK]],
  };
}

function allowedActions(s) { return Object.fromEntries(Object.entries(gates(s)).map(([action, pairs]) => [action, pairs.every(([ok]) => ok)])); }

// The sentence that says why `action` is blocked now, or null when it is allowed.
function blockedBy(s, action) {
  const pairs = gates(s)[action];
  if (!pairs) throw new Error(`no such action: ${action}`);
  const blocking = pairs.find(([ok]) => !ok);
  return blocking ? blocking[1] : null;
}

// What leaving the page would cost, or null. A write that runs stands before what an earlier step left: that may say that the scope may be switched off.
function leaveWarning(s) {
  const installs = s.busy === "install" && Object.keys(s.files).length > 0;
  if (s.busy === "restore") return RESTORE_RUNNING;
  if (s.busy !== "install" && s.afterCommit && s.link !== "connected") return stillSilent(s) ? STILL_SILENT.warning : BOOT_CUT;
  if (s.afterCommit || (installs && s.files.boot)) {
    return "The bootloader is being written: leaving now, or unplugging the scope, can leave it unable to start.";
  }
  if (installs && !bootNotWhole(s)) return "A write is running: leaving now, or unplugging the scope, leaves an area of the flash unfinished.";
  if (stillSilent(s)) return STILL_SILENT.warning;
  if (s.restore.begun) return s.flash ? s.flash.sentence : wayBackBeforeBoot(s) ? RESTORE_NOT_READ_BEFORE_BOOT : RESTORE_NOT_READ;
  if (bootNotWhole(s)) return s.flash.sentence;
  if (s.unwritten === "app") return NO_FIRMWARE;
  return null;
}

/* The heading above leaveWarning(s): it tells to keep the scope on only where that sentence does not say that it may be switched off. Of the
   running steps only the two that write the flash need the scope on by themselves. With the way back cut in its bootloader and the state not read, or the link gone after
   the confirmation of the bootloader, the user may have to replug the cable: there it forbids only switching off, and not even that once a Connect got no answer. */
function leaveHeading(s) {
  const writes = s.busy === "install" || s.busy === "restore";
  const bootCut = s.afterCommit && s.link !== "connected";
  if (!writes && stillSilent(s)) return STILL_SILENT.heading;
  if (!writes && (wayBackInBoot(s) || bootCut)) return "Do not switch the scope off.";
  const mayGoOff = !writes && !s.afterCommit && (s.restore.begun ? wayBackBeforeBoot(s) || (!!s.flash && s.flash.boot === "ours") : !bootNotWhole(s) && s.unwritten === "app");
  return mayGoOff ? "The firmware on the scope is not complete." : "Do not unplug the scope and do not close this page.";
}

const BUSY_TEXT = {
  connect: "connecting", startLoader: "starting the loader", readState: "reading the state", backupFolder: "taking the backup", backupDownload: "taking the backup",
  loadFolder: "comparing the backup with the scope", loadFiles: "comparing the backup with the scope", chooseFile: "reading the file", checkUpdate: "reading the file",
  chooseRelease: "reading the file", loadRelease: "loading the release file", install: "installing", chooseOriginal: "reading the original backup", restore: "writing the original firmware",
};

// The actions that only read files of the PC: one that is refused asks the scope nothing.
const READS_FILES = ["checkUpdate", "chooseFile", "chooseRelease", "loadRelease", "chooseOriginal"];

// A scope that runs another program than the loader: [step, text]. stockStop: why the original firmware on it cannot start the loader, or null.
const stockStop = (s) => (s.link === "original" && s.stock ? stopSentence(s.stock) : null);
function starterStep(s) {
  const runs = STARTER_RUNS[s.link], stop = stockStop(s);
  if (stop) return [s.stock.kind === "older" ? "update" : "stopped", stop];
  return s.release ? ["startLoader", `${runs} Press Start the loader.`] :
    ["chooseRelease", `${runs} Choose the release file REOWON.UPP, then press Start the loader.`];
}

// The next thing while the way back is begun and not ended. A state that was not read may be a half-written bootloader, if the way back reached it.
function restoreStep(s) {
  const bootWhole = s.flash ? s.flash.boot === "ours" : wayBackBeforeBoot(s);
  let prefix = !bootWhole ? "The way back is not finished: do not switch the scope off." : "The way back is not finished.";
  const step = (id, text) => ({id, text: `${prefix} ${text}`});
  if (s.link in STARTER_RUNS) return step(...starterStep(s));
  if (s.link === "started") return step("connect", CHOOSE_AGAIN);
  if (s.link !== "connected") return step("connect", wayBackBeforeBoot(s) ? RESTORE_LOST_BEFORE_BOOT : RESTORE_LINK_LOST);
  if (s.batteryLow) prefix += ` ${CHARGE_FIRST}`;
  if (s.backup !== "proven") return step("restoreBackup", RESTORE_NEXT.backup);
  const {id, text} = pressStep(s, RESTORE_NEXT.press);
  return step(id, text);
}

// What is missing for the install once the backup is proven: {id, text}. `s.fileProblem` names what the chosen files lack.
function installStep(s) {
  const step = (id, text) => ({id, text});
  if (s.unwritten === "app" && !s.files.app) return step("chooseFiles", NO_APP_CHOSEN);
  if (!Object.keys(s.files).length) {
    if (s.unwritten) return step("chooseFiles", REST_NOT_CHOSEN);
    if (partOnly(s)) return step("chooseFiles", EITHER_CHOOSE);
    return step("chooseFiles", "Choose the release file REOWON.UPP in step 1.");
  }
  if (isSingle(s, "fpga_b") && !s.unfreeze) return step("switch", FPGA_B_SWITCH);
  if (s.fileProblem) return step("fixFiles", s.fileProblem);
  if (displayAsked(s) && !s.displayConfirmed) return step("confirmDisplay", CONFIRM_DISPLAY);
  const press = s.batteryLow ? "press Install again" : "press Install";
  if (s.files.boot && !s.bootConfirmed) return step("confirmBoot", `Confirm the risk of writing the bootloader, then ${press}.`);
  if (s.batteryLow) return step("install", `Then ${press}.`);
  return step("install", s.unwritten ? "Press Install: the rest is written." : "Press Install: the files are written and read back.");
}

// The next thing on a scope whose loader answers: {id, text}, without the sentences that stand before it (nextStep).
function loaderStep(s) {
  const step = (id, text) => ({id, text});
  if (unknownFlash(s)) return step("unknown", UNKNOWN_FLASH);
  if (s.backup === "saved") return step("loadFiles", BACKUP_SENTENCE.saved);
  if (s.backup !== "proven") {
    if (s.afterCommit) return step("backup", "Take a new backup of the scope, or load the folder of an earlier one, then write the bootloader again.");
    if (s.batteryLow && (s.backup === "stale" || restoreChosen(s))) {
      return step("backup", `Take a new backup into another folder, then press ${restoreChosen(s) ? "Write the original firmware" : "Install again"}.`);
    }
    return step("backup", s.unwritten ? NEW_BACKUP_THEN_REST : partOnly(s) ? EITHER_BACKUP : s.backup === "stale" ? BACKUP_SENTENCE.stale :
      "Take a backup of the scope, or load the folder of an earlier one.");
  }
  if (s.afterCommit && !s.files.boot) return step("chooseBoot", "Choose the release file REOWON.UPP again in step 1, then write the bootloader again.");
  if (restoreChosen(s)) return pressStep(s, RESTORE_NEXT.start);   // a release file that is chosen started the loader
  return installStep(s);
}

// The one next thing the user does: {id, text}.
function nextStep(s) {
  const step = (id, text) => ({id, text});
  if (!s.serialSupported) return step("unsupported", NO_SERIAL);
  if (s.busy) return step("wait", `Wait: the page is ${BUSY_TEXT[s.busy]}.`);
  if (stillSilent(s)) return step("connect", STILL_SILENT.step(s.afterCommit ? "install again" : "write the original firmware again"));
  if (s.afterCommit && s.link === "lost") {
    return step("connect", "The link was lost while the bootloader was being written. Do not switch the scope off. Check the cable, give the scope five minutes, " +
      `then press Connect: the page then checks the bootloader. If the PC shows no port of the scope, ${WHEN_CUT}`);
  }
  if (s.restore.begun) return restoreStep(s);
  if (s.ended && !Object.keys(s.files).length) return step(s.unwritten ? "chooseFiles" : "done", s.ended);
  const keepOn = (text) => (s.afterCommit ? `${BOOT_UNFINISHED_NOW} ${text}` : bootNotWhole(s) ? `${BOOT_NOT_WHOLE} ${text}` : text);
  if (s.link in STARTER_RUNS) { const [id, text] = starterStep(s); return step(id, keepOn(text)); }
  if (s.link === "started") return step("connect", keepOn(CHOOSE_AGAIN));
  if (s.link !== "connected") {
    return s.link === "lost" ? step("connect", LINK_LOST) : step("connect", "Connect the scope with the USB cable and switch it on, then press Connect.");
  }
  const {id, text} = loaderStep(s);
  return step(id, keepOn(s.batteryLow && !unknownFlash(s) ? `${CHARGE_FIRST} ${text}` : text));
}

// The control that the text of nextStep(s) names: an action of `gates` with a button, "confirm", "displayConfirm" or "restoreConfirm" (the box of a risk), "switch", or null.
const CONTROL_OF = {connect: "connect", chooseRelease: "chooseRelease", startLoader: "startLoader", loadFiles: "loadFiles", chooseFiles: "chooseRelease", chooseBoot: "chooseRelease",
  switch: "switch", confirmBoot: "confirm", confirmDisplay: "displayConfirm", install: "install", restoreConfirm: "restoreConfirm", restore: "restore", chooseOriginal: "chooseOriginal", update: "checkUpdate"};
function nextControl(s) {
  const {id} = nextStep(s);
  if (id === "backup" || id === "restoreBackup") return s.folderSupported ? "backupFolder" : "backupDownload";
  return CONTROL_OF[id] || null;
}

// The areas that are not complete, as one text. The loader forgets its own list when it restarts, so what the page knows is added: a
// bootloader that was confirmed but not found equal, an app that the install still owes, the parts that the flash does not show whole. When that list
// was not read, only those are named.
function unfinishedText(s) {
  const read = !!s.unit && s.unit.unfinished !== null, areas = new Set(read ? s.unit.unfinished : []);
  if (s.afterCommit) areas.add("boot");
  if (s.unwritten === "app") areas.add("app");
  if (partOnly(s)) for (const area of wayBack.ORDER) if (s.flash[area] === "none") areas.add(area);
  const names = [...areas].map((area) => AREA_LABEL[area]).join(", ");
  if (read) return names || "nothing";
  return names ? `${names}; the other areas were not read` : "not read";
}

// The files chosen under "Single files" (closed on the open page), as one sentence, or null.
function singleFilesLine(s) {
  const single = singleFiles(s);
  return single.length ? `Install writes these single files: ${single.map((area) => `${AREA_LABEL[area]} (${s.files[area].name})`).join(", ")}.` : null;
}

// ---------------------------------------------------------------- the controller
// The failure or its cause: Session.update makes a sentence of its own for a failure after the bootloader.
const isOrCauseIs = (err, test) => [err, err && err.cause].some(test);
const isLost = (err) => isOrCauseIs(err, (e) => e instanceof LinkLost || e instanceof SessionLost || e instanceof Interrupted);
// The loader was silent; a refusal of any kind, also inside an Interrupted, is an answer.
const isNoAnswer = (err) => isOrCauseIs(err, (e) => e instanceof LinkLost || (e instanceof Interrupted && e.noAnswer));
const isBatteryLow = (err) => isOrCauseIs(err, (e) => !!e && e.battery === "low");

// What the page keeps of a unit whose link is gone.
const AFTER_LINK_LOST = {link: "lost", backup: "none", unit: null, flash: null};

// What of the unit changes while it is connected, from the newest reply of the loader (HELLO or STATUS); null: it did not come.
const unitReading = (reply) => ({batteryMv: reply && reply.batteryMv, unfinished: reply && unfinishedAreas(reply.unfinished)});

function describeUnit(session) {
  const {hello} = session;
  return {version: hello.version, chipId: hex8(hello.chipId), layout: session.layout(), ...unitReading(session.reported),
    areas: Object.values(hello.areas).map((r) => ({name: AREA_NAMES[r.code], label: AREA_LABEL[AREA_NAMES[r.code]], start: r.start, length: r.length,
      unitBytes: r.unitBytes, access: session.access(AREA_NAMES[r.code])}))};
}

const installedText = (areas, then) => `Installed and read back: ${areas.map((area) => AREA_LABEL[area]).join(", ")}. ${then}`;
const END_TEXT = {[ENDS.RESTARTED]: "The scope restarted and runs the Re:OWON firmware. You can unplug it.", [ENDS.RESTARTED_NEW_IMAGE]: NEW_IMAGE_TEXT,
  [ENDS.SWITCHED_OFF]: SWITCHED_OFF_TEXT, [ENDS.NO_ANSWER]: NO_ANSWER_TEXT};
const BOOT_THERE = "The bootloader of this file was in the scope already and was not written again.";
/* The end of an install behind which the scope would start no app: `area` ("app" or "boot") is not whole, so nothing was restarted.
   `proven`: the backup is still the scope's, so the next Install asks for no new one. */
const NOT_RESTARTED = (area, proven) => `The scope did not restart, because ${AREA_LABEL[area]} is not whole: ${switchOffClause(area)}. ` +
  `Next, choose the release file REOWON.UPP in step 1${proven ? "" : ", take a new backup into another folder"} and press Install.`;

/* Everything the page keeps, and the only way to a write: every method goes through the gates (blockedBy) in this class, sets `busy`
   before its first await and never rejects; it answers {ok: true} or {ok: false, text, blocked?}. `blocked` = refused by the gates, nothing
   was sent and the state is unchanged; otherwise the text is also in state.error. `onChange(state)` runs after every change.
   state: serialSupported, folderSupported, link (none|connected|lost; app|rescue: the open port is that program and not
   the loader; started: the loader runs, its port is not chosen yet), release (the release file: {name, length} or null, with `version` when the
   page loaded it itself; its loader is the pinned one), busy (null or the name of the running action), afterCommit
   (COMMIT sent, STATUS not read yet), connectFailed (a Connect after that, or after a way back that was cut in its bootloader, got no answer; false again once the loader answers, also with a refusal, or a starter does), unwritten (what an install still owes after its bootloader: null, "app" = the app and maybe more,
   "rest" = other files), batteryLow (a write was refused for a low battery; until Install or the way back is pressed again), backup (none|saved|proven|stale), unfreeze, bootConfirmed,
   display (what displayKind says of the last proven backup, or null), displayConfirmed (its question is answered with yes, until the next backup), files {area: {name, length, release: true for a part of the release file}} (what is still to write),
   unit, status, progress ({what, area, done, total}; what "loader": lines of the loader; "loader-wait": its port is waited for), message, error ({text, now, todo}), written (the areas of the last install), ended (the
   end sentence of an install or of the way back, or null), fileProblem (what is wrong with the chosen files, as far as the unit is known, or null),
   stock (the case of rl_stock.js that Connect found on a scope with the original firmware, or null), update ({name, text}: the answer to a file that was checked as the maker's update, or null),
   restore (the way back: original = {name} of the chosen original backup or null, with `unfit` once it was refused as damaged or as none of the original firmware, confirmed = its risk is confirmed, begun = one
   stopped behind its first request and the scope is not known to be whole since,
      bootBegun = the bootloader may not be ours: a way back began to write it since the flash was read, or the flash read so), flash (what readUnitState read last, or null: not read). */
class Controller {
  constructor({serial, clock, folderSupported, download, onChange = () => {}, date = isoDate, pin = null}) {
    this.serial = serial; this.clock = clock; this.pin = pin; this.download = download; this.onChange = onChange; this.date = date;
    this.port = this.session = this.record = this.loaderImage = null; this.sources = {};
    // The image of the release file for FPGA slot B ({source, file} of keepFile), kept while a single file stands in its place; null: none, or slot B is written.
    this.slotBPart = null;
    // bootTry: the bootloader file of the running install; `found` = the unit had that bootloader already.
    this.pendingBoot = this.bootTry = null; this.afterBefore = false;
    // The chip id of the unit whose FPGA slot A this page wrote and whose install has not ended since; null: none.
    this.slotAWrittenOn = null;
    // The chip id of the unit that this page met with the original firmware and that was not switched off by the loader since; null: none.
    this.originalOn = null;
    // The way back: the files of both backups ({files, where}).
    this.original = this.present = null;
    this.state = {serialSupported: !!serial, folderSupported: !!folderSupported, link: "none", release: null, busy: null, afterCommit: false, connectFailed: false, unwritten: null, batteryLow: false, backup: "none",
      unfreeze: false, bootConfirmed: false, display: null, displayConfirmed: false, files: {}, unit: null, status: null, progress: null, message: null, error: null,
      written: [], ended: null, fileProblem: null, stock: null, update: null, restore: {original: null, confirmed: false, begun: false, bootBegun: false}, flash: null};
  }

  set(patch) {
    const answered = patch.link === "connected" || patch.link in STARTER_RUNS;
    Object.assign(this.state, patch, answered ? {connectFailed: false} : {});
    this.onChange(this.state);
  }

  guard(action) {
    const why = blockedBy(this.state, action);
    if (why) throw new Failure(why);
  }

  // Asks the gates, then sets busy: all before the first await, so a second click finds the page busy.
  act(action, step) {
    try { this.guard(action); } catch (err) { return Promise.resolve({ok: false, blocked: true, text: err.message}); }
    this.afterBefore = this.state.afterCommit;
    this.set({busy: action, error: null, message: null, progress: null});
    return this.finish(action, step);
  }

  async finish(action, step) {
    const after = action === "install" ? {bootConfirmed: false} : {};
    try { await step(); } catch (err) {
      if (READS_FILES.includes(action)) return this.failed(err);
      const opening = ["connect", "startLoader"].includes(action) && this.state.link !== "connected";
      const lost = isLost(err) || (!opening && !(await this.readUnitAgain()));
      if (lost || opening) await this.closePort();
      if (action === "connect" && (this.state.afterCommit || wayBackInBoot(this.state)) && isNoAnswer(err)) after.connectFailed = true;
      if (lost) Object.assign(after, AFTER_LINK_LOST);
      else if (action === "install" && partOnly(this.state)) await ignoringErrors(() => this.readFlash());
      const told = action === "restore" && this.state.flash && wholeFirmware(this.state.flash) === "ours" ? {now: NOTHING_WRITTEN} : {};
      return action === "startLoader" && opening ? this.startFailed(err) : this.failed(err, after, told);
    }
    if (action === "install" && !(await this.readUnitAgain())) {
      await this.closePort();
      Object.assign(after, AFTER_LINK_LOST);
    }
    this.set({busy: null, ...after});
    return {ok: true};
  }

  /* The battery and the unfinished areas after a failure on an open link (the loader may have a newer reading than the page) and after an install. An error here is not told: the user needs the first one, or the end of the install. False: the link was lost. */
  async readUnitAgain() {
    if (!this.session) return true;                   // the app or the rescue is on the port: no loader to ask
    try { this.showStatus(await this.session.status()); } catch (err) {
      this.showStatus(null);
      return !isLost(err);
    }
    return true;
  }

  // `status`: a reply to STATUS, or null when it did not come: no battery value and no unfinished area of the loader is shown then.
  showStatus(status) { this.set({status, unit: {...this.state.unit, ...unitReading(status)}}); }

  // A change of the choice only (no unit involved): the same gates, no busy.
  change(action, step) {
    try { this.guard(action); } catch (err) { return {ok: false, blocked: true, text: err.message}; }
    step();
    return {ok: true};
  }

  // `after`: what the failed step leaves in the state; `told`: its own sentences for the error panel.
  failed(err, after = {}, told = {}) {
    const patch = {busy: null};
    if (isBatteryLow(err)) patch.batteryLow = true;
    if (isLost(err)) Object.assign(patch, AFTER_LINK_LOST);
    if (err instanceof Refused) patch.afterCommit = this.afterBefore;       // refused: this step started no write of the bootloader
    if (this.session && this.session.proofCrc === null && this.state.backup === "proven") patch.backup = "none";     // a new session says HELLO with no proof
    Object.assign(this.state, patch, after);
    // Where the step says when the scope may be switched off, the error says only what happened: its own advice may be to leave the scope on.
    const said = stillSilent(this.state) && err.fact ? `${err.fact}.` : err.message;
    const text = err instanceof Failure ? said : `The page met a fault it does not know (${reasonOf(err)}).`;
    this.set({error: {text, now: this.unitNow(), todo: nextStep(this.state).text, ...told}});
    return {ok: false, text};
  }

  // The start of the loader writes nothing; a bootloader that may be half written keeps its own sentences.
  startFailed(err) {
    const {afterCommit, unwritten} = this.state;
    if (afterCommit) return this.failed(err, {link: "lost"});
    const todo = err instanceof StreamStopped ? SWITCH_OFF_START : START_AGAIN;    // a stream that stops needs the scope off and on first
    return this.failed(err, {link: "none"}, {now: unwritten === "app" ? NO_FIRMWARE : NOTHING_WRITTEN, todo});
  }

  // What a failure left behind, for the error panel.
  unitNow() {
    const {afterCommit, link, unwritten} = this.state;
    if (stillSilent(this.state)) return STILL_SILENT.now;
    if (this.state.restore.begun) return wayBackNow(this.state);
    if (afterCommit) {
      return link === "connected" ? "The loader is running, but the bootloader on the scope is not the file's and may be half written. Do not switch the scope off." :
        "The loader may still be writing the bootloader, or the bootloader may be half written. Do not switch the scope off.";
    }
    if (unwritten === "app") return NO_FIRMWARE;
    if (partOnly(this.state)) return this.state.flash.sentence;
    if (link === "lost") return "The link to the scope is lost; the loader keeps what it has written so far.";
    return this.port ? "The scope is still connected and no step is running." : "The page is not connected to the scope and no step is running.";
  }

  async closePort() {
    const port = this.port;
    this.port = this.session = null;
    if (port) await port.close();
  }

  onProgress(e) {
    // the first piece that writes the bootloader is the next request
    if (this.state.busy === "restore" && e.what === "check" && e.area === "boot" && e.done === e.total) this.setRestore({bootBegun: true});
    if (e.what === "commit-sent") {
      this.pendingBoot = this.bootTry;
      this.set({afterCommit: true, progress: {what: "commit", area: "boot", done: 0, total: 0, deadlineS: e.deadlineS}});
    } else if (e.what === "commit-confirmed") this.bootConfirmedOnUnit();
    else if (e.what === "boot-present") this.bootFoundOnUnit();
    else this.set({progress: {what: e.what, area: e.area, done: e.done, total: e.total}});
  }

  // The bootloader was written and is the file's. This runs at the confirmation, not at the end: a step that fails right after it must find the state so.
  bootConfirmedOnUnit() {
    const {length, crc} = this.pendingBoot;
    this.bootIsTheFiles(this.pendingBoot);
    this.set({backup: "stale", written: [...this.state.written, {area: "boot", offset: 0, length, crc32: crc}]});
  }

  // The unit had the bootloader of the file before the install: it is not written again.
  bootFoundOnUnit() {
    this.bootTry.found = true;
    this.bootIsTheFiles(this.bootTry);
  }

  // The bootloader of the unit is the file's: its warning ends and the app, which is in the same release file, is owed.
  bootIsTheFiles({name, length}) {
    const file = this.state.files.boot;
    if (file && file.name === name && file.length === length) this.dropFile("boot");
    this.pendingBoot = null; this.afterBefore = false;
    this.set({afterCommit: false, unit: describeUnit(this.session), files: {...this.state.files}, unwritten: "app"});
  }

  // ---- the unit
  connect() {
    return this.act("connect", async () => {
      this.set({written: [], ended: null, stock: null, update: null});
      if (this.state.link in STARTER_RUNS) { await this.closePort(); this.set({link: this.state.afterCommit ? "lost" : "none"}); }
      const port = new WebSerialPort(this.serial, this.clock, this.pin);
      await port.choose();
      this.port = port;
      const program = programOn(port.port);
      if (program === "original") { await port.openStock(); this.set({stock: await stockCase(port), link: "original"}); return; }   // only *IDN? is sent
      await port.open();
      if (program === "loader") await this.greetLoader(); else this.set({link: program});
    });
  }

  // HELLO to the loader on the open port, and what its unit is.
  async greetLoader() {
    this.session = new Session(this.port.transport, this.port, (e) => this.onProgress(e), this.date);
    try { await this.session.connect(); } catch (err) {
      if (!isNoAnswer(err)) this.set({connectFailed: false});
      throw err;
    }
    const {chipId} = this.session.hello;                       // an install may have begun in a session that was lost
    this.session.slotAWritten = this.slotAWrittenOn === chipId;
    if (this.session.beganOnOriginal) this.originalOn = chipId; else this.session.beganOnOriginal = this.originalOn === chipId;
    if (this.state.afterCommit && this.pendingBoot) {          // the bootloader may be half written: that is looked at before anything else
      this.set({link: "connected", unit: describeUnit(this.session)});
      this.judge();
      return this.recoverBoot();
    }
    await this.readFlash();
    this.set({link: "connected", status: this.session.reported, message: this.flashMessage()});
    this.judge();
  }

  // What the page says of the flash as it was read; null: it holds our whole firmware, or a part that an install of this page still owes.
  flashMessage() {
    if (wholeFirmware(this.state.flash) === "original") return ORIGINAL_FIRMWARE;
    return (partOnly(this.state) && !this.state.unwritten) || wholeFirmware(this.state.flash) === "loader" ? this.state.flash.sentence : null;
  }

  // What the three parts of the flash hold, read from the scope. A scope that holds one whole firmware has no way back that is begun.
  async readFlash() {
    const {begun} = this.state.restore;
    this.set({flash: await readUnitState(this.session, begun ? RESTORE_AGAIN : EITHER_AGAIN), unit: describeUnit(this.session)});
    this.setRestore({bootBegun: this.state.flash.boot !== "ours", ...(begun && wholeFirmware(this.state.flash) ? {begun: false} : {})});
  }

  // The app or the rescue on the open port starts the loader of the release file. The browser gives the loader's new port without a click only if
  // the user has chosen it before.
  startLoader() {
    return this.act("startLoader", async () => {
      const onLine = (done, total) => this.set({progress: {what: "loader", area: null, done, total}});
      const onWait = () => this.set({progress: {what: "loader-wait", area: null, done: 0, total: 0}});
      const started = this.state.link === "original"
        ? startLoaderStock(this.port, this.loaderImage, {onLine, onWait})
        : startLoader(this.port, this.state.link, this.loaderImage, {onLine, onWait});
      if (await started) return this.greetLoader();
      await this.closePort();
      this.set({link: "started"});
    });
  }

  readState() {
    return this.act("readState", async () => {
      if (this.state.afterCommit && this.pendingBoot) return this.recoverBoot();
      await this.readFlash();
      this.set({status: this.session.reported, message: this.flashMessage()});
    });
  }

  /* The link was lost after the bootloader was confirmed (or the CRC-32 of it did not equal the file's): the unit says what it holds, the
     warning stays until that is the file's. A loader that restarted says nothing is unfinished, so the CRC-32 of the bootloader decides.
     The unit is not restarted: its app is still to write, and without it it would not start. */
  async recoverBoot() {
    const {length, crc} = this.pendingBoot;
    await this.session.finishCommit(length, crc, this.port.now() + this.session.commitDeadline(), null);
    if (this.state.restore.begun) await this.readFlash();
    this.judge();
  }

  /* `step` ends with the unit restarted or switched off: the link and the loader's backup proof end there. A NotRestarted has its
     own end sentence; a unit that refused to tell its state or that would start no app keeps running the loader. */
  async untilEnded(step) {
    let missing, end;
    try { ({end, missing} = await step()); } catch (err) {
      if (!(err instanceof NotRestarted)) throw err;
      this.end(err.message);
      if (isLost(err)) { await this.closePort(); this.set(AFTER_LINK_LOST); }
      return;
    }
    const found = this.bootTry && this.bootTry.found, last = missing ? NOT_RESTARTED(missing, this.state.backup === "proven") : END_TEXT[end];
    if (end !== null && end !== ENDS.NO_ANSWER && this.session.slotAWritten) this.slotAWrittenOn = null;     // without an answer the loader may still run
    if (end === ENDS.SWITCHED_OFF) this.originalOn = null;
    const then = [found && BOOT_THERE, last, !missing && restoreModeHint(this.state.written, end)].filter(Boolean).join(" ");
    this.end(installedText(this.state.written.map((w) => w.area), then));
    if (missing) { this.set({unwritten: missing === "app" ? "app" : null}); return this.judge(); }
    this.set({unit: null, backup: "stale"});
    await this.closePort();
    this.set({link: "none"});
  }

  // The release file goes with its last part that was written. An install that ended well ends a way back that was begun, too: the unit holds what the install wrote.
  end(text) {
    if (!Object.keys(this.state.files).length) this.dropRelease();
    this.set({ended: text, unwritten: null, flash: null, restore: {...this.state.restore, begun: false}});
  }

  // ---- the backup
  backupFolder(dir) {
    return this.act("backupFolder", async () => {
      const store = new FolderStore(dir), record = await this.session.backup(store);
      this.record = record.files;
      await this.proveFrom(await store.readAll(), "the folder", record.files);
      this.set({message: "The backup is saved in the folder, read back from the disk and found equal to what the scope holds."});
    });
  }

  backupDownload() {
    return this.act("backupDownload", async () => {
      this.record = (await this.session.backup(new DownloadStore(this.download))).files;
      this.set({backup: "saved", message: "The backup files were handed to the browser for download: choose the saved files now, to compare them with the scope."});
    });
  }

  loadFolder(dir) {
    return this.act("loadFolder", async () => {
      await this.proveFrom(await new FolderStore(dir).readAll(), "the folder", null);
      this.set({message: "The backup in the folder is whole and is the backup of this scope."});
    });
  }

  loadFiles(fileList) {
    return this.act("loadFiles", async () => {
      await this.proveFrom(await readChosen(fileList), "the chosen files", this.state.backup === "saved" ? this.record : null);
      this.set({message: "The saved backup files are whole and equal to what the scope holds."});
    });
  }

  // The files are compared with their manifest, the unit and `expected`; only then is the loader shown the backup.
  async proveFrom(files, where, expected) {
    const crc = await verifyBackup(files, this.session.hello, where, expected);
    if (this.state.backup === "proven") this.set({backup: "none"});
    await this.session.prove(crc);
    this.present = {files, where: `${where} of step 2`};
    this.set({backup: "proven", display: displayKind(files["internal.bin"]), displayConfirmed: false});
  }

  // ---- the files to write
  async readFile(file) {
    try { return new Uint8Array(await file.arrayBuffer()); } catch (err) { throw new Failure(`The file ${file.name} cannot be read (${reasonOf(err)}).`); }
  }

  chooseFile(area, file) {
    return this.act("chooseFile", async () => {
      if (!SINGLE_AREAS.includes(area)) throw new Failure(`The page takes no file of its own for ${AREA_LABEL[area] || area}.`);
      const {name} = file, blob = singleFileBytes(name, await this.readFile(file), area);
      this.keepFile(area, {name, blob}, {name, length: blob.length});
    });
  }

  // The one file of a release: its loader is started, its other four parts are what Install writes. Only the pinned loader is taken.
  chooseRelease(file) { return this.act("chooseRelease", () => this.takeRelease(file)); }

  // The newest release from the server of the page (`get`: its fetch). Without it the user chooses the file: a message, no error of a step.
  loadRelease(get) {
    return this.act("loadRelease", async () => {
      try {
        const {version, file} = await fetchRelease(get);
        await this.takeRelease(file, {version});
      } catch (err) { if (err instanceof Failure) this.set({message: `${err.message} Choose the file REOWON.UPP yourself in step 1.`}); else throw err; }
    });
  }

  // `shown`: what the state shows of the file beside its name and length.
  async takeRelease(file, shown = {}) {
    const {name} = file, blob = await this.readFile(file), parts = releaseParts(name, blob), fault = await loaderFileFault(parts.loader, this.pin);
    if (fault) throw new Failure(fault);
    this.loaderImage = parts.loader;
    this.set({release: {name, length: blob.length, ...shown}});
    for (const area of RELEASE_AREAS) {
      const source = {name, blob: area === "boot" ? parts.bootloader : blob};
      const part = {name, length: sourceBytes(name, source.blob, area).data.length, release: true};
      if (area === "fpga_b") this.slotBPart = {source, file: part};
      if (!isSingle(this.state, area)) this.keepFile(area, source, part);
    }
  }

  // `file`: what the state shows of it.
  keepFile(area, source, file) {
    this.sources[area] = source;
    this.set({files: {...this.state.files, [area]: file}, ended: null, ...(area === "boot" ? {bootConfirmed: false} : {})});
    this.judge();
  }

  dropFile(area) { delete this.sources[area]; delete this.state.files[area]; }

  dropRelease() {
    for (const area of RELEASE_AREAS) if (!isSingle(this.state, area)) this.dropFile(area);
    this.loaderImage = this.slotBPart = null;
    this.set({release: null, files: {...this.state.files}, bootConfirmed: false});
  }

  removeRelease() { return this.change("removeFile", () => { this.dropRelease(); this.judge(); }); }
  removeFile(area) {
    return this.change("removeFile", () => {
      this.dropFile(area);
      if (area === "fpga_b" && this.slotBPart) return this.keepFile(area, this.slotBPart.source, this.slotBPart.file);
      this.set({files: {...this.state.files}});
      this.judge();
    });
  }

  checkUpdate(file) { return this.act("checkUpdate", async () => this.set({update: {name: file.name, text: await updateFileText(await this.readFile(file))}})); }

  setUnfreeze(on) { return this.change("setUnfreeze", () => { this.set({unfreeze: !!on}); this.judge(); }); }
  setBootConfirmed(on) { return this.change("setBootConfirmed", () => this.set({bootConfirmed: !!on})); }
  setDisplayConfirmed(on) { return this.change("setDisplayConfirmed", () => this.set({displayConfirmed: !!on})); }

  // What is wrong with the chosen files, as far as the unit is known (its layout, its areas and its app address).
  judge() {
    let problem = null;
    if (this.session) try { this.buildPlan(); } catch (err) { problem = err instanceof Failure ? err.message : String(err); }
    this.set({fileProblem: problem});
  }

  // The chosen files, judged before anything is sent: a plan of Session.update.
  buildPlan() {
    const chosen = FILE_AREAS.filter((area) => this.sources[area]);
    return chosen.length ? this.session.planUpdate(chosen.map((area) => ({area, ...this.sources[area]})), this.state.unfreeze) : [];
  }

  // ---- the one way to write: every chosen file in one session, the bootloader first
  install() {
    return this.act("install", async () => {
      this.set({written: [], ended: null, batteryLow: false});
      const plan = this.buildPlan(), boot = plan.find((item) => item.area === "boot");
      this.bootTry = boot ? {name: this.state.files.boot.name, length: boot.data.length, crc: crc32(boot.data), found: false} : null;
      return this.untilEnded(() => this.session.update(plan, (item) => this.areaWritten(item)));
    });
  }

  // ---- the way back to the original firmware: the three streams of rl_restore.js out of the chosen original backup
  setRestore(patch) { this.set({restore: {...this.state.restore, ...patch}}); }
  chooseOriginalFolder(dir) { return this.keepOriginal(dir.name, "the folder of the original backup", () => new FolderStore(dir).readAll()); }
  chooseOriginalFiles(fileList) { return this.keepOriginal("the chosen files", "the chosen files of the original backup", () => readChosen(fileList)); }

  keepOriginal(name, where, read) {
    return this.act("chooseOriginal", async () => {
      this.original = {files: await read(), where};
      this.setRestore({original: {name}, confirmed: false});
    });
  }

  removeOriginal() { return this.change("removeFile", () => { this.original = null; this.setRestore({original: null, confirmed: false}); }); }

  setRestoreConfirmed(on) { return this.change("setRestoreConfirmed", () => this.setRestore({confirmed: !!on})); }

  restoreOriginal() {
    return this.act("restore", async () => {
      const {original, present} = this;
      this.set({written: [], ended: null, batteryLow: false});
      try {
        await checkFiles(original.files, original.where, present.files, present.where);
        const plan = await planRestore(this.session, original.files, original.where, present.files, present.where, RESTORE_AGAIN);
        this.set({backup: "stale", flash: null});
        const text = await restore(this.session, plan).catch((err) => this.readAfterStop(err));
        this.dropRelease();
        this.set({ended: text, restore: {...this.state.restore, begun: false}});
      } catch (err) { if (err instanceof OriginalUnfit) this.setRestore({original: {...this.state.restore.original, unfit: true}}); throw err; }
      finally { this.setRestore({confirmed: false}); }
    });
  }

  /* What a way back that stopped behind its first request has left, read from the scope. The loader refuses to read while the stream is open
     and may be busy with its last piece: a new HELLO ends the stream, within the time of the longest piece. The error of the stop goes on. */
  async readAfterStop(err) {
    this.setRestore({begun: true});
    if (!isLost(err)) {
      await ignoringErrors(async () => { await this.session.sayHello(longestPieceS(this.session.hello)); await this.readFlash(); });
      const whole = this.state.flash && wholeFirmware(this.state.flash);
      if (["original", "loader"].includes(whole)) this.set({message: this.flashMessage()});
      if (whole === "ours") this.set({backup: "none"});            // nothing was written: the backup is still the scope's, only the HELLO ended its proof
    }
    throw err;
  }

  // The bootloader is recorded at its confirmation (bootConfirmedOnUnit).
  areaWritten(item) {
    const {area} = item;
    if (area === "boot") return;
    if (area === "fpga_a") this.slotAWrittenOn = this.session.hello.chipId;
    if (area === "fpga_b") this.slotBPart = null;
    this.dropFile(area);
    this.set({written: [...this.state.written, item], files: {...this.state.files}, ...(area === "app" ? {backup: "stale"} : {})});
    if (area === "app" && this.state.unwritten) this.set({unwritten: "rest"});
  }
}

return {
  ...wire, ...session, ...pageStart, ...pagePort,
  FILE_AREAS, RELEASE_AREAS, BACKUP_SENTENCE, NO_RELEASE, gates,
  allowedActions, blockedBy, leaveWarning, leaveHeading, BUSY_TEXT, nextStep, nextControl, singleFilesLine, isSingle, unfinishedText, displayAsked, Controller,
};
})(typeof module === "object" ? require("../common/rl_wire.js") : RLWire, typeof module === "object" ? require("../common/rl_session.js") : RLSession,
  typeof module === "object" ? require("./rl_page_start.js") : RLPageStart, typeof module === "object" ? require("./rl_page_port.js") : RLPagePort,
  typeof module === "object" ? require("../common/rl_restore.js") : RLRestore);
if (typeof module === "object") module.exports = RL;
