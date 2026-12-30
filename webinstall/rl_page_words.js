"use strict";
/* The sentences of the web page that say what the user does next, what blocks a step and what a cut step leaves; rl_page_state.js decides which
   of them holds. Loaded after rl_session.js, before rl_page_state.js. */
const RLPageWords = ((session) => {
const {switchOffClause, AREA_LABEL, ENDS, NEW_IMAGE_TEXT, SWITCHED_OFF_TEXT, NO_ANSWER_TEXT, releaseFileOf} = session;

// `board`, below: the board of the scope, or null while no backup names its model (releaseFileOf).
const BUSY = "Another step is still running: wait until it has finished.";
const NOT_CONNECTED = "The scope is not connected: connect first.";
const LINK_LOST = "The link to the scope is lost: check the cable and connect again.";
const STARTER_RUNS = {
  app: "The scope runs the Re:OWON firmware.",
  rescue: "The scope is in rescue mode.",
  original: "The scope runs the original firmware.",
};
const NO_RELEASE = (board) => `No release file is chosen: choose ${releaseFileOf(board)} in step 1.`;
const WEB_RELEASE = (version) => `Release ${version} is loaded from the web. After the backup the page takes the file for your scope by itself.`;
const NO_FILE = "The newest release has no file for this scope, so nothing is installed.";
const CHOOSE_YOURSELF = (board) => `Choose ${releaseFileOf(board)} yourself in step 1.`;
const CHOOSE_AGAIN = "The loader runs. Press Connect once more and choose the scope again: it is a new port now.";
const START_FIRST = "The loader does not run on the scope yet: start it first.";
const NOT_FROM_HERE = "Not possible with the firmware on this scope.";   // the loader cannot be started from it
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
const ORIGINAL_FIRMWARE = "This scope has the original firmware. The first install writes the bootloader and the firmware together.";
const NO_FIRMWARE = `The scope has the Re:OWON bootloader but no complete firmware: ${switchOffClause("app")}.`;
const NO_APP_CHOSEN = (board) => `The scope has no complete firmware: choose ${releaseFileOf(board)} in step 1.`;
const REST_NOT_CHOSEN = (board) => `The scope does not have every file of the install yet: choose ${releaseFileOf(board)} in step 1.`;
const NEW_BACKUP_THEN_REST = "Take a new backup into another folder, then press Install: the rest is written.";
const CHARGE_FIRST = "The battery was too low to write flash: leave the scope connected until it is charged.";
const BACKUP_SENTENCE = {
  none: "Take a backup first, or load the folder of an earlier one.",
  saved: "The backup files are saved but not compared with the scope yet: choose the saved files again.",
  stale: "The scope was written after this backup: take a new backup first.",
};
const CONFIRM_RISK = "Confirm first that you know the risk of writing the bootloader.";
// `questions`: as installGate of rl_report.js gives them.
const confirmFirst = (questions) => `${questions.map(({text}) => text).join(". ")}: confirm first that you want to install all the same.`;
// The way back to the original firmware (rl_restore.js): the page's words for how it goes on, and the next step while it is begun.
const RESTORE_AGAIN = "take a new backup into another folder, then press Write the original firmware";
// On a scope with a part of a firmware that this page did not write: an install or a way back may have stopped there.
const EITHER_AGAIN = "take a new backup into another folder, then press Install with the release file chosen, or Write the original firmware";
const EITHER_BACKUP = "Take a new backup into another folder.";
const EITHER_CHOOSE = (board) => `Choose ${releaseFileOf(board)} in step 1, or the folder of the original backup in step 4.`;
const BOOT_NOT_WHOLE = "The bootloader on the scope is not finished: do not switch the scope off.";
const RESTORE_LINK_LOST = `Check the cable, wait a minute, then press Connect and choose the scope again. If the PC shows no port of the scope, ${WHEN_CUT}`;
const RESTORE_LOST_BEFORE_BOOT = "The bootloader was not changed. Check the cable, then press Connect and choose the scope again; if the loader does not answer, " +
  "switch the scope off and on and start the loader again.";
const RESTORE_NOT_READ = "The page does not know what the scope holds until the loader answers again. The bootloader may be half written, and a scope that " +
  "is switched off now may then not start. Keep it on USB power and leave this page open.";
const RESTORE_NOT_READ_BEFORE_BOOT = "The page does not know what the scope holds until the loader answers again. The bootloader was not changed, so the scope " +
  "may be switched off; its firmware may then not start.";
const RESTORE_RUNNING = "The original firmware is being written: leaving now, or unplugging the scope, can leave it unable to start.";
const NO_OWON_FILE = (file) => `Choose ${file} first.`;               // `file`: owonFileText of rl_restore.js, here and in RESTORE_NEXT
const RESTORE_NEXT = {
  backup: "Take a new backup into another folder, then press Write the original firmware: the rest is written.",
  confirm: "Confirm the risk of writing the bootloader, then press Write the original firmware.",
  press: "Press Write the original firmware: the rest is written.",
  start: "Press Write the original firmware.",
  owonFile: (file) => `Choose ${file} in step 4.`,
  choose: "Choose another folder in step 4: a whole backup that was taken before the first install.",
};

// The scope runs the loader in the place of its original app (rl_page_rescue.js). `LEFT`: that of rl_rescue.js.
const RESCUE = {
  backup: "The scope runs the Re:OWON loader in the place of its original app; OWON's update file puts that app back. First take a backup, or use the folder of an earlier one.",
  newBackup: "Take a new backup into another folder, then write the original app again.",
  choose: "Choose OWON's update file for the model of this scope.",
  chooseToRepeat: "Choose OWON's update file for the model of this scope: the write of the original app must be repeated.",
  press: "Press Write the original app. Leave the scope on and the cable in until the page says that it is done.",
  pressAgain: "Press Write the original app: the write is repeated.",
  connectAgain: "Leave the scope on, wait 3 minutes, check the cable, then press Connect and choose the scope again.",
  lastStep: "Writing the last part of the original app. This takes up to 3 minutes, and nothing moves here until it ends: it has not stopped.",
  howOn: (LEFT) => ({[LEFT.LOADER]: "Take a new backup into another folder and write again.", [LEFT.NOTHING_STARTS]: "Write it again now.",
    [LEFT.NOT_KNOWN]: "Wait 3 minutes, then connect again."}),
  now: (LEFT) => ({[LEFT.LOADER]: "It runs the loader; the original app is not back.", [LEFT.NOTHING_STARTS]: "It would not start again: leave it on.",
    [LEFT.NOT_KNOWN]: "Not known: leave it on."}),
  nothingWritten: "It runs the loader; nothing was written.",
  send: "You can send us report.txt and bootloader.bin from the backup folder as an issue on GitHub (see INSTALL.md).",
  sendIfSaved: "If you saved a backup before, you can send us report.txt and bootloader.bin from its folder as an issue on GitHub (see INSTALL.md).",
  noReport: "No report was saved with this write.",
  whole: "The original app of this scope is whole: switch the scope off and on, and it starts. Re:OWON is not installed on a scope with this bootloader.",
  saveReport: "A backup saves report.txt, which you can send us as an issue on GitHub (see INSTALL.md).",
  onlyThis: "Not possible on this scope before its original app is back.",
  backupNotNeeded: "Not now: the write of the original app must be repeated first.",
  notNeeded: "This scope does not need it.",
  noFile: "Choose OWON's update file first.",
};

// The end of an install.
const installedText = (areas, then) => `Installed and read back: ${areas.map((area) => AREA_LABEL[area]).join(", ")}. ${then}`;
const END_TEXT = {[ENDS.RESTARTED]: "The scope restarted and runs the Re:OWON firmware. You can unplug it.", [ENDS.RESTARTED_NEW_IMAGE]: NEW_IMAGE_TEXT,
  [ENDS.SWITCHED_OFF]: SWITCHED_OFF_TEXT, [ENDS.NO_ANSWER]: NO_ANSWER_TEXT};
const BOOT_THERE = "The bootloader of this file was in the scope already and was not written again.";
/* The end of an install behind which the scope would start no app: `area` ("app" or "boot") is not whole, so nothing was restarted.
   `proven`: the backup is still the scope's, so the next Install asks for no new one. `loads`: the page takes the
   release file by itself behind a new one. */
const NOT_RESTARTED = (area, {proven, loads, board}) => `The scope did not restart, because ${AREA_LABEL[area]} is not whole: ${switchOffClause(area)}. ` +
  `Next, ${[(proven || !loads) && `choose ${releaseFileOf(board)} in step 1`, !proven && "take a new backup into another folder"].filter(Boolean).join(", ")} and press Install.`;

return {
  BUSY, NOT_CONNECTED, LINK_LOST, STARTER_RUNS, NO_RELEASE, WEB_RELEASE, NO_FILE, CHOOSE_YOURSELF, CHOOSE_AGAIN, START_FIRST, NOT_FROM_HERE, NOTHING_WRITTEN, START_AGAIN, SWITCH_OFF_START, NO_FOLDER,
  FPGA_B_SWITCH, BOOT_UNFINISHED, BOOT_UNFINISHED_NOW, BOOT_CUT, WHEN_CUT, STILL_SILENT, ORIGINAL_FIRMWARE, NO_FIRMWARE, NO_APP_CHOSEN,
  REST_NOT_CHOSEN, NEW_BACKUP_THEN_REST, CHARGE_FIRST, BACKUP_SENTENCE, CONFIRM_RISK, confirmFirst, RESTORE_AGAIN, EITHER_AGAIN, EITHER_BACKUP,
  EITHER_CHOOSE, BOOT_NOT_WHOLE, RESTORE_LINK_LOST, RESTORE_LOST_BEFORE_BOOT, RESTORE_NOT_READ, RESTORE_NOT_READ_BEFORE_BOOT, RESTORE_RUNNING,
  RESTORE_NEXT, NO_OWON_FILE, installedText, END_TEXT, BOOT_THERE, NOT_RESTARTED, RESCUE,
};
})(typeof module === "object" ? require("../common/rl_session.js") : RLSession);
if (typeof module === "object") module.exports = RLPageWords;
