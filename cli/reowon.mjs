#!/usr/bin/env node
// The command line tool of the RAM loader, on the same core as the web page (rl_wire.js, rl_session.js). It writes to the scope only through the
// loader that ramloader.pin beside it names, and with a backup named on the command line. Reads: the scope over the loader's serial port,
// ramloader.pin, the release file and the files it is given. Writes: the backup folder of `backup`; steps.json of --record; the flash of the
// scope with `install`, `restore` and `rescue`, the last one also through the loader that a scope has in the place of its app. `start` is in rl_start_node.mjs.
// Exit codes: 0 done, 1 a failure or a stop (Ctrl-C, SIGTERM) told in one sentence on stderr, 2 a wrong command line.
import {existsSync, mkdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {parseArgs} from "node:util";
import RLWire from "../common/rl_wire.js";
import RLSession from "../common/rl_session.js";
import RLRestore from "../common/rl_restore.js";
import RLStock from "../common/rl_stock.js";
import RLReport from "../common/rl_report.js";
import RLRescue from "../common/rl_rescue.js";
import {DiskFolder, Keyboard, NodeSerialPort, fileBytes, readPin, readRelease, serialBinding, stopSignal} from "./rl_node.mjs";
import {startCommand} from "./rl_start_node.mjs";

const USAGE = `usage: reowon.mjs [--port PATH] [--record DIR] COMMAND
  start FILE [--backup DIR] [--console PATH] [--dry]
               take the RAM loader of the release file to one scope and start it; the starter is found by its USB id:
               the running app, the scope in rescue mode, or a scope with an original firmware that takes the loader;
               --backup DIR: then the backup command with DIR, whose report.txt has the answers of that firmware,
               and of a running app on any board but that of the HDS307S what it says about the link to the ADC
  status       what the loader says about itself and the scope, what is in the flash, and what to do next
  backup DIR   every memory of the scope as files in DIR, manifest.json last; for a scope without the Re:OWON firmware,
               or one that nothing can be installed on, also report.txt, and bootloader.bin when the bootloader is not
               known; these two do not hold the serial number
  restart      end the loader and start the app of the scope again; not with an unfinished bootloader or app
  install FILE --backup DIR [--drive FILE] [--fpga-b FILE --unfreeze] [--untested-display]
               [--unknown-original-image] [--dry]
               the first install and every update: the bootloader, the app, the restore image for FPGA slot B and the image
               of FPGA slot A out of the release file; a bootloader that the scope has already is not written again; at
               the end of an update the scope restarts and loads the new FPGA image itself: switch it off and on if the
               screen stays dark; at the end of the first install it switches itself off: press the power key
  restore ORIGINAL_DIR --backup DIR [--owon-file FILE]
               back to the original firmware: the bootloader, the app and FPGA slot A out of ORIGINAL_DIR, the backup
               taken before the first install of this scope; switch the scope off and on after it
  rescue DIR [--owon-file FILE]
               for a scope that has only the loader left after the update by Scope.upp, also with a bootloader that is not
               known: a backup into DIR with report.txt and bootloader.bin, then the original app out of OWON's update
               file, which it asks for; DIR may hold the backup of this scope as it is now
FILE           ${RLSession.releaseFileOf(null)}; its loader must be the one that ramloader.pin beside this program names
--port PATH    the loader's serial port (default: the one with the loader's USB id)
--record DIR   write what the run did to steps.json in DIR (not of start)
--backup DIR   a backup of this scope as it is now, taken with the backup command
--drive FILE   an image for the drive
--fpga-b FILE  an image for FPGA slot B in place of the restore image of the release file; --unfreeze is its switch
--owon-file FILE  OWON's update file for the model of the scope, for an ORIGINAL_DIR that was taken after the
               update by Scope.upp, and of rescue: the app of the original firmware comes from it. The version of the file:
               ${RLStock.updateVersionsText()}
--untested-display  install on a scope with a display kind that has not been tested on a real scope yet; without it
               install stops there before anything is written
--unknown-original-image  install on a scope whose original FPGA image this installer does not know: the scope may have
               another board; without it install stops there before anything is written
--dry          of install: check the files and the backup, tell the display kind, open no port
--help         this text`;

const ENDED = {[RLSession.ENDS.RESTARTED]: "The scope was restarted.", [RLSession.ENDS.RESTARTED_NEW_IMAGE]: RLSession.NEW_IMAGE_TEXT,
  [RLSession.ENDS.SWITCHED_OFF]: RLSession.SWITCHED_OFF_TEXT, [RLSession.ENDS.NO_ANSWER]: RLSession.NO_ANSWER_TEXT};
const EVERY_COMMAND = {port: {type: "string"}, record: {type: "string"}};
const AREA_OPTIONS = {"fpga-b": "fpga_b", drive: "drive"};       // option of a file of its own -> area
const TEXT = {type: "string"};
// What an install asks about -> the option that says yes to it.
const GO_ON_OPTIONS = {[RLReport.ASKS.DISPLAY]: "untested-display", [RLReport.ASKS.IMAGE]: "unknown-original-image"};
const INSTALL_OPTIONS = {backup: TEXT, unfreeze: {type: "boolean"}, ...Object.fromEntries(Object.values(GO_ON_OPTIONS).map((name) => [name, {type: "boolean"}])), dry: {type: "boolean"}, ...Object.fromEntries(Object.keys(AREA_OPTIONS).map((name) => [name, TEXT]))};
const RESTORE_OPTIONS = {backup: TEXT, "owon-file": TEXT};

function statusText(hello, status, image) {
  const hex = (n) => RLWire.hex8(n);
  const rows = Object.values(hello.areas).map((r) => `  ${RLWire.AREA_NAMES[r.code].padEnd(8)} start 0x${hex(r.start)} length ${String(r.length).padStart(8)} ` +
    `unit ${String(r.unitBytes).padStart(6)} access ${r.access}`);
  return [
    `Loader version ${hello.version}, battery ${status.batteryMv} mV, chip id ${hex(hello.chipId)}.`,
    `Loader image: ${image ? RLWire.imageText(image) : "the loader does not name it, so it is not the pinned one"}.`,
    `Unfinished areas: ${hello.unfinishedNames().join(", ") || "none"}.`,
    `Session phase ${status.phase}${status.area ? ` in ${status.area} at offset ${status.nextOffset}` : ""}.`,
    ...rows].join("\n");
}

const INSTALL_BEHIND_BACKUP = "'reowon.mjs backup DIR', then 'reowon.mjs install FILE --backup DIR'";
// What `status` says of a scope with one whole firmware, by the answer of RLRestore.wholeFirmware.
const WHOLE_NEXT = {
  ours: "The flash holds the whole Re:OWON firmware, and the scope may be switched off. 'reowon.mjs restart' starts it; if an install or a restore was cut, " +
    "take a new backup into another folder and run the same command again with it.",
  original: `The flash holds the original firmware, and the scope may be switched off. To install Re:OWON, run ${INSTALL_BEHIND_BACKUP}.`,
  loader: `The loader runs from the scope's flash, and the scope may be switched off: it then starts the loader again. To install Re:OWON, run ${INSTALL_BEHIND_BACKUP}.`,
};
// On a scope with a part of a firmware: an install or a restore may have stopped there.
const EITHER_AGAIN = "take a new backup into another folder, then run 'reowon.mjs install FILE --backup NEW_DIR', or " +
  "'reowon.mjs restore FIRST_BACKUP --backup NEW_DIR' for the original firmware";

// The end of `status`: what is in the flash, whether the scope may be switched off, what to run next.
async function nextText(session) {
  const hint = rescueHint(session);
  if (hint) return hint;
  const state = await RLRestore.readUnitState(session, EITHER_AGAIN);
  return (!state.unread && WHOLE_NEXT[RLRestore.wholeFirmware(state)]) || state.sentence;
}

const NO_BACKUP = "No backup given: take one with 'backup DIR' and name its folder with --backup DIR.";

// What install needs from the disk. Everything that can be judged without the scope is judged here, before the port is opened.
async function installInput(options, path) {
  const {blob, parts, pin} = await readRelease(path);
  if (options.backup === undefined) throw new RLWire.Failure(NO_BACKUP);
  const backup = await new DiskFolder(options.backup).readAll();
  await RLSession.wholeBackup(backup, options.backup);
  const files = [{area: "boot", name: path, blob: parts.bootloader}, ...RLSession.updateFileAreas(path, blob).map((area) => ({area, name: path, blob}))].map((file) => ({...file, board: parts.board}));
  for (const [name, area] of Object.entries(AREA_OPTIONS)) {
    if (options[name] === undefined) continue;
    const own = {area, name: options[name], blob: RLSession.singleFileBytes(options[name], await fileBytes(options[name]), area), board: null};
    const part = files.findIndex((file) => file.area === area);
    if (part < 0) files.push(own); else files[part] = own;
  }
  const {stop, display, questions} = RLReport.installGate(backup, files.map((file) => file.board));
  if (stop) throw new RLWire.Failure(stop);
  console.log(display.text);
  requireYes(questions.filter(({about}) => !options[GO_ON_OPTIONS[about]]));
  return {pin, backup, files};
}

// Stops an install with all the `open` questions at once: those without their option.
function requireYes(open) {
  if (open.length) {
    throw new RLWire.Failure(`${RLReport.askedText(open, ": nothing was written.")} To install all the same, run the same command again with ` +
      `${open.map(({about}) => `--${GO_ON_OPTIONS[about]}`).join(" ")}.`);
  }
}

async function install(session, options, {backup, files}) {
  const plan = session.planUpdate(files, options.unfreeze);
  await session.link.requirePinnedImage();
  await session.prove(await RLSession.verifyBackup(backup, session.hello, options.backup));
  const {written, end, missing} = await session.update(plan, (item) => console.log(
    `Wrote ${item.length} bytes to ${RLSession.AREA_LABEL[item.area]}; the loader confirmed the CRC-32 ${RLWire.hex8(item.crc32)}.`));
  if (missing !== null) {
    throw new RLWire.Failure(`All files are written, but the scope was not restarted, because ${RLSession.AREA_LABEL[missing]} in it is missing or not whole: ` +
      `${RLSession.switchOffClause(missing)}. Take a new backup into another folder and run the same command again with it.`);
  }
  return [`Everything is written and checked. ${ENDED[end]}`, RLSession.restoreModeHint(written, end)].filter(Boolean).join("\n");
}

/* What an install has written, from the steps its Session tells (`hear`), and what to do when it is stopped there (`sentence`).
   `files`: how many it has to write, without a bootloader that is there already. */
class Writes {
  constructor() { this.files = 0; this.done = []; this.unfinished = null; }

  hear({what, area, done, total}) {
    if (what === "boot-present") this.files -= 1;
    else if (what === "commit-sent") this.unfinished = "boot";
    else if (what === "commit-confirmed") this.finish("boot");
    else if (what === "check" && done === total) this.unfinished = area;            // the first piece of its WRITE is the next request
    else if (what === "write" && done === total) this.finish(area);
  }

  finish(area) { this.done.push(area); this.unfinished = null; }

  // A write into the internal flash changes it, so the backup is no proof any more. The same command then writes what is missing.
  sentence() {
    const {done, unfinished} = this, internal = ["boot", "app"].some((area) => area === unfinished || done.includes(area));
    if (unfinished === "boot") {
      return "Stopped while the loader writes the bootloader, which may be unfinished: do not switch the scope off, wait a little, take a new backup " +
        "into another folder and run the same command again with it.";
    }
    if (unfinished === null && !done.length) return "Stopped before the first write: nothing was written; leave the scope switched on and run the same command again.";
    if (done.length === this.files) return "Stopped after the last file: all files are written; switch the scope off and on.";
    const where = unfinished === null ? `after writing ${done.map((area) => RLSession.AREA_LABEL[area]).join(", ")}`
      : `while writing ${RLSession.AREA_LABEL[unfinished]}, which is unfinished now`;
    const again = internal ? ", take a new backup into another folder and run the same command again with it" : " and run the same command again";
    return `Stopped ${where}: leave the scope switched on${again}.`;
  }
}

// What `restore` needs from the disk: both backups, judged before the port is opened.
async function restoreInput(options, dir) {
  if (options.backup === undefined) throw new RLWire.Failure(NO_BACKUP);
  const pin = await readPin();
  const original = await new DiskFolder(dir).readAll(), backup = await new DiskFolder(options.backup).readAll();
  const name = options["owon-file"], owonFile = name === undefined ? null : {name, blob: await fileBytes(name)};
  return {pin, original, backup, app: await RLRestore.checkFiles(original, dir, backup, options.backup, owonFile, RLStock.updateVersion)};
}

async function restoreRun(session, options, {original, backup, app}, dir) {
  const plan = await RLRestore.planRestore(session, original, dir, backup, options.backup, undefined, app);
  return RLRestore.restore(session, plan, (item) => console.log(
    `Wrote ${item.length} bytes of the original firmware to ${RLSession.AREA_LABEL[item.area]}; the loader confirmed the CRC-32 ${RLWire.hex8(item.crc32)}.`));
}

/* What the scope holds after a restore that did not end, read from the scope: this run knows nothing of an earlier one. The port is a new one
   without a pin, so no request that writes flash can leave it, and without the stop signal, which would end the reading too. The new HELLO
   ends a stream that is still open; `deadlineS`: how long the loader may be busy with the last request before it answers that HELLO.
   Null: the loader did not answer. */
async function restoreState(binding, path, again, deadlineS) {
  const port = new NodeSerialPort(binding, path);
  try {
    await port.reopen();
    const session = new RLSession.Session(port, port);
    await session.sayHello(deadlineS);
    return (await RLRestore.readUnitState(session, again)).sentence;
  } catch (err) {                                                       // whatever ended the reading, the state is not known
    return null;
  } finally { await port.close(); }
}

const RESCUE_AGAIN = {
  [RLRescue.LEFT.LOADER]: "Run the same command again with a new folder.",
  [RLRescue.LEFT.NOTHING_STARTS]: "Leave it on USB power and run the same command again.",
  [RLRescue.LEFT.NOT_KNOWN]: "Leave it on USB power, wait 3 minutes and run the same command again with a new folder.",
};
const leftText = (left) => `${RLRescue.LEFT_TEXT[left]} ${RESCUE_AGAIN[left]}`;

// What a rescue has begun, and what to do when it is stopped there.
class RescueSteps {
  constructor() { this.left = null; }

  hear({what, done, total}) {
    if (what === "own-copy") this.left = RLRescue.LEFT.NOTHING_STARTS;
    else if (what === "check" && done === total) this.left = RLRescue.LEFT.NOT_KNOWN;            // the first piece of its WRITE is the next request
  }

  sentence() { return this.left ? `Stopped. ${leftText(this.left)}` : "Stopped before the first write: nothing was written; run the same command again."; }
}

// The app out of the file that is named on the command line or typed in; a wrong one is told and asked for again.
async function askForApp(keyboard, named) {
  for (let name = named; ; name = undefined) {
    name ??= await keyboard.line(`Type the path of OWON's update file for the model of this scope and press Enter. The version of the file: ${RLStock.updateVersionsText()}`);
    if (name === null) throw new RLWire.Failure("No update file of OWON was named: nothing was sent. Run the same command again with --owon-file FILE.");
    try { return RLRescue.appFrom({name, blob: await fileBytes(name)}); } catch (err) {
      if (!(err instanceof RLWire.Failure)) throw err;
      console.error(err.message);
    }
  }
}

async function rescueBackup(session, dir) {
  const store = new DiskFolder(dir);
  if (await store.manifest() === null) console.log(await saveBackup(session, null, dir));
  return store.readAll();
}

async function rescue(session, options, _input, dir) {
  const mustRepeat = session.hello.ownCopy?.mustRepeat === true, keyboard = new Keyboard(session.host.signal);
  const nothingStarts = () => session.progress({what: "own-copy"});
  try {
    if (mustRepeat) { nothingStarts(); console.log(RLRescue.LEFT_TEXT[RLRescue.LEFT.NOTHING_STARTS]); }
    if (await RLRescue.needed(session) === null) return RLRescue.DONE;
    const files = mustRepeat ? null : await rescueBackup(session, dir), app = await askForApp(keyboard, options["owon-file"]);
    if (files) await RLRescue.present(session, files, dir);
    return await RLRescue.putBack(session, app, {
      howOn: RESCUE_AGAIN, onWrite: () => console.log(RLRescue.STAY_ON),
      onFault: async (text) => { nothingStarts(); return await keyboard.line(`${text}\nOr press Enter now: this program then writes it again.`) !== null; },
    });
  } catch (err) {
    // nothing was sent, but a scope in which nothing starts must stay on all the same
    if (!mustRepeat || !(err instanceof RLWire.Failure) || err instanceof RLRescue.RescueStopped) throw err;
    throw new RLRescue.RescueStopped(err, RLRescue.LEFT.NOTHING_STARTS, RESCUE_AGAIN);
  } finally { keyboard.close(); }
}

// Behind `status` and `backup`, for a scope that nothing else helps.
function rescueHint({hello}) {
  if (!hello.ownCopy || !hello.ownCopy.mustRepeat && hello.layout() !== "unknown") return "";
  return `${hello.ownCopy.mustRepeat ? RLRescue.LEFT_TEXT[RLRescue.LEFT.NOTHING_STARTS] : "The loader stands in the place of the original app: the scope may be switched off, and it then starts the loader again."} 'reowon.mjs rescue DIR' puts that app back.`;
}

async function saveBackup(session, asked, dir) {
  const store = new DiskFolder(dir), record = await session.backup(store);
  const files = await store.readAll(), beside = RLReport.reportFiles(session.layout(), files, asked), names = beside.map(([name]) => name).join(" and ");
  for (const [name, bytes] of beside) await store.put(name, bytes);
  return `Backup of ${Object.keys(record.files).length} files with manifest.json written to ${dir}; the loader's CRC-32 of a second read equals the stored bytes.${RLReport.notSaved(files).map((sentence) => ` ${sentence}`).join("")}${names && ` ${names} ${beside.length > 1 ? "are" : "is"} beside them.`}`;
}

// The loader replies to RESET before the end; a lost link does not tell whether it had the request.
async function restart(session) {
  const missing = await session.missingToStart(), {ownCopy} = session.hello;
  if (ownCopy && (ownCopy.mustRepeat || missing !== null)) throw new RLWire.Failure(`The scope was not restarted. ${rescueHint(session)}`);
  if (missing !== null) {
    throw new RLWire.Failure(`The scope was not restarted, because ${RLSession.AREA_LABEL[missing]} in it is missing or not whole: ${RLSession.switchOffClause(missing)}.`);
  }
  try { await session.ask("RESET"); } catch (err) {
    if (!(err instanceof RLWire.LinkLost)) throw err;
    return ENDED[RLSession.ENDS.NO_ANSWER];
  }
  return ENDED[RLSession.ENDS.RESTARTED];
}

/* steps.json of --record: the command line, what HELLO said, every finished step with its time, the text of the end and the exit code.
   A folder that holds one already is refused before the port is opened. */
class Recorder {
  constructor(dir, argv) {
    this.path = join(dir, "steps.json");
    if (existsSync(this.path)) throw new RLWire.Failure(`${this.path} is there already: choose another folder.`);
    mkdirSync(dir, {recursive: true});
    this.begin = performance.now();
    this.facts = {command: argv, hello: null, steps: [], told: null, exit: null};
  }

  hear(step) {
    if (step.total === undefined || step.done === step.total) this.facts.steps.push({at_ms: Math.round(performance.now() - this.begin), ...step});
  }

  hello(h) {
    const areas = Object.fromEntries(Object.values(h.areas).map((r) => [RLWire.AREA_NAMES[r.code], {start: r.start, length: r.length}]));
    this.facts.hello = {chip_id: RLWire.hex8(h.chipId), loader_version: h.version, unfinished: h.unfinishedNames(), areas};
  }

  end(told, exit) {
    Object.assign(this.facts, {told, exit});
    writeFileSync(this.path, JSON.stringify(this.facts, null, 1) + "\n");
    return exit;
  }
}

const NO_ANSWER_TWICE = "If 'status' gets no answer twice, with the USB cable plugged in again: INSTALL.md, \"When something is cut\".";
const STOPPED = "Stopped: nothing was written to the scope.";
const STOPPED_START = "Stopped: the loader may not run yet; run start again, and switch the scope off and on before it if the scope does not answer.";

/* `operands`: how many; `options`: those beside --port; `input`: what is read from the disk
   before the port is opened ({pin} is the port's); `run` gives the last text. What a stop or a fault leaves is told by `log`, the record of
   the run, or read from the scope: `again` is then the clause that says how to go on. */
const COMMANDS = {
  status: {operands: 0, options: {}, async run(session) {
    const numbers = statusText(session.hello, await session.status(), await session.link.image());
    return `${numbers}\n${await nextText(session)}`;
  }},
  backup: {operands: 1, options: {}, async run(session, _options, asked, dir) {
    return [await saveBackup(session, asked, dir), rescueHint(session)].filter(Boolean).join(" ");
  }},
  restart: {operands: 0, options: {}, run: restart},
  rescue: {operands: 1, options: {"owon-file": TEXT}, log: RescueSteps, run: rescue},
  install: {operands: 1, options: INSTALL_OPTIONS, input: installInput, log: Writes, run: install},
  restore: {operands: 1, options: RESTORE_OPTIONS, input: restoreInput, run: restoreRun,
    again: (options, dir) => RLRestore.toolAgain(`reowon.mjs restore ${dir} --backup NEW_DIR${options["owon-file"] ? ` --owon-file ${options["owon-file"]}` : ""}`)},
};

// {command, operands, options}, or null for a command line that is not in USAGE.
function commandLine(argv) {
  let parsed;
  try { parsed = parseArgs({args: argv, options: {...EVERY_COMMAND, ...INSTALL_OPTIONS, ...RESTORE_OPTIONS}, allowPositionals: true}); } catch (err) { return null; }
  const [name, ...operands] = parsed.positionals, options = parsed.values;
  if (!Object.hasOwn(COMMANDS, name ?? "")) return null;
  const command = COMMANDS[name], allowed = Object.keys(options).every((option) => Object.hasOwn(EVERY_COMMAND, option) || Object.hasOwn(command.options, option));
  const known = allowed && command.operands === operands.length && !Object.values(options).includes("");
  return known ? {command, operands, options} : null;
}

// A long step is told at its end; the loader's own write of the bootloader before it begins.
function tellProgress(step) {
  if (step.what === "boot-present") {
    console.log(`The bootloader of this file is already in the scope (CRC-32 ${RLWire.hex8(step.crc32)}): it is not written again.`);
  } else if (step.what === "commit-sent") console.log(`The loader writes the bootloader (at most ${Math.ceil(step.deadlineS)} s): do not switch the scope off.`);
  else if (step.total !== undefined && step.done === step.total) console.log(`${step.what === "read" ? "" : `${step.what} `}${step.area}: 100%`);
}

// `start` has ports of its own and writes no flash: a stop ends the process, which closes them. While the ADC link is read startCommand ends itself.
async function startOrStop(argv, signal, onBackup) {
  let reading = false;
  const stopped = () => { if (!reading) { console.error(STOPPED_START); process.exit(1); } };
  signal.addEventListener("abort", stopped);
  try { return await startCommand(argv, {onBackup, signal, onReading: (now) => { reading = now; }}); } finally { signal.removeEventListener("abort", stopped); }
}

async function main(argv) {
  if (argv.includes("--help")) { console.log(USAGE); return 0; }
  let next = null;                                // the backup behind a start: {dir, port, asked}
  const signal = stopSignal(), started = await startOrStop(argv, signal, (backup) => { next = backup; });
  if (started !== null && !next) return started;
  const line = commandLine(next ? ["backup", next.dir, ...(next.port === null ? [] : ["--port", next.port])] : argv);
  if (line === null) { console.error(USAGE); return 2; }
  const {command, operands, options} = line;
  const writes = command.log ? new command.log() : null;
  let binding = null, port = null, session = null, recorder = null;
  const end = (told, exit) => recorder ? recorder.end(told, exit) : exit;
  try {
    if (options.record) recorder = new Recorder(options.record, argv);
    const input = command.input ? await command.input(options, ...operands) : next && next.asked;
    if (options.dry) {
      const told = "The files and the backup are good; nothing was sent to the scope.";
      console.log(told);
      return end(told, 0);
    }
    if (writes && input) writes.files = input.files.length;
    binding = await serialBinding();
    port = new NodeSerialPort(binding, options.port, input && input.pin, signal);
    await port.reopen();
    session = new RLSession.Session(port, port, (step) => { tellProgress(step); if (writes) writes.hear(step); if (recorder) recorder.hear(step); });
    await session.connect();
    if (recorder) recorder.hello(session.hello);
    const told = await command.run(session, options, input, ...operands);
    console.log(told);
    return end(told, 0);
  } catch (err) {
    const stopped = err === signal.reason;
    let told = err instanceof RLWire.Failure || err.code ? err.message : err.stack;       // a stack is a fault of this tool
    if (stopped) told = writes ? writes.sentence() : STOPPED;
    if (command.again && port) {
      await port.close();
      console.log("Reading the state of the scope.");
      const deadlineS = session && session.hello ? RLRestore.longestPieceS(session.hello) : RLWire.replyDeadlineS();
      const again = command.again(options, ...operands), state = await restoreState(binding, options.port, again, deadlineS);
      told = `${stopped ? "Stopped." : told} ${state ?? `${RLRestore.stateNotRead(again)}\n${NO_ANSWER_TWICE}`}`;
    }
    console.error(told);
    // a refusal is an answer: the loader did not take the confirmation and writes no bootloader
    if (!stopped && writes && writes.unfinished === "boot" && !(err instanceof RLWire.Refused)) console.error(NO_ANSWER_TWICE);
    return end(told, 1);
  } finally { if (port) await port.close(); }
}

process.exitCode = await main(process.argv.slice(2));
