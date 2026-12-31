"use strict";
/* The session with the RAM loader: Hello, Session (read, backup, write, bootloader, first install and update), the check of a
   stored backup, the two stores of the page and the reader of an update file. Loaded after rl_wire.js and rl_boards.js, in the same two ways. */
const RLSession = ((wire, table) => {
const {
  WIRE, AREAS, ACCESS, REASONS, DEADLINE, TOOL, AREA_NAMES, EMPTY, crc32, hex8, toHex, sha256Hex, concat, pack, view,
  reasonOf, Failure, LinkLost, Refused, SessionLost, Interrupted, replyDeadlineS, commitDeadlineS, ORIGINAL_FLAG, ORIGINAL_BOOT_UNITS,
  UNKNOWN_AFTER_COMMIT, noAnswerAfterCommit, RUN_AGAIN, helloTrailer, Link,
} = wire;

// ---------------------------------------------------------------- the session
const AREA_LABEL = {
  internal: "the internal flash", boot: "the bootloader", app: "the app", status: "the status page", cal: "the calibration data",
  opt: "the option bytes", drive: "the drive", fpga_a: "FPGA slot A", gap: "the gap between the FPGA slots", fpga_b: "FPGA slot B",
};
const HELLO_HEAD = 18, ROW_BYTES = 14;
/* The one order of the writes, for a first install and an update: the bootloader first, because the loader takes it only while the app
   that is there is whole. */
const INSTALL_ORDER = ["boot", "app", "fpga_b", "fpga_a", "drive"];
/* The access of the rows once a bootloader was written in this session. The loader changes its table then, but a HELLO that asks for it
   would forget the backup proof. */
const INSTALLED_ACCESS = {boot: ACCESS.WHOLE, app: ACCESS.WHOLE, fpga_a: ACCESS.UNITS, drive: ACCESS.UNITS, fpga_b: ACCESS.UNITS_FLAG};
const BOOTLOADER_MAX = 0x5800;                                       // flashmap.py BOOTLOADER_MAX
// The last bytes of the area "app": the magic, u32 length, u32 CRC-32 of the app (ramloader/src/formats.rs valid_app).
const APP_RECORD = {BYTES: 16, MAGIC: "ReOW", APP_MIN: 8};
// The bytes of an FPGA slot that the loader writes last (ramloader/src/fpga_image.rs HELD_AT, HELD_END). No image is shorter than END.
const FPGA_HELD = {AT: 0x180, END: 0x200};
const RAM = {start: 0x20000000, end: 0x20010000};                    // the stack of an app starts in it
const FIRST_INSTALL = (missing) => "This scope still has the original firmware: the loader writes only the first install, the bootloader and the app " +
  `together. Give both files in one step, the app as its own file or in ${releaseFileOf(null)}${missing.length ? ` (missing now: ${missing.map((a) => AREA_LABEL[a]).join(", ")})` : ""}.`;
const UNKNOWN_FLASH = "The loader finds neither the Re:OWON bootloader nor the original firmware in this scope's flash (it is erased, half written or another " +
  "version), so it writes nothing: this program cannot repair that state yet. Leave the scope on USB power, take a backup to keep what is there, " +
  "and ask for help with that folder and the backup you took before the install.";
/* A failure behind a written bootloader: the loader takes the old backup no more, so a new one is the way on. The sentence of a battery
   refusal has an instruction of its own for a loader that still takes the old backup, so it is not repeated here. */
const AFTER_BOOT_FAILED = (err, area) => {
  const battery = {low: "the battery is too low to write flash", unread: "the loader got no usable reading of the battery"}[err.battery];
  const [why, take] = [battery || reasonOf(err), err.battery === "low" ? "Charge the scope, then take" : "Take"];
  return `The bootloader is written and confirmed, but the next step failed: ${why}. Not every file is written yet: ${switchOffClause(area)}. ` +
    `${take} a new backup into another folder and write the files that are left.`;
};
const NO_VERSION = "The loader's reply is not readable: this program and the loader differ in version.";

/* What our bootloader starts when a part of the firmware is not whole, for the sentences that say whether the unit may be switched off: it
   never needs the unit to stay on, because it waits in rescue mode without an app. */
const STARTS_WITHOUT = {app: "the Re:OWON bootloader, which finds no app and waits in rescue mode", fpga_a: "the Re:OWON firmware, without an image in FPGA slot A"};
// Whether the unit may be switched off while `area` is not whole, as a clause.
const switchOffClause = (area) => area === "boot" ? "do not switch the scope off, it may not start again"
  : `the scope may be switched off${area in STARTS_WITHOUT ? ` (it then starts ${STARTS_WITHOUT[area]})` : ""}`;

/* How the loader ended an update; NO_ANSWER: the link was lost at the last request, which the loader may have executed or not. A restart of the main chip leaves the FPGA image running that was there before. When that is one of ours, the
   app finds the new image in slot A at its start and loads it; from the image of the original firmware only a power-on leads to slot A. */
const ENDS = Object.freeze({RESTARTED: "restarted", RESTARTED_NEW_IMAGE: "restarted, new FPGA image", SWITCHED_OFF: "switched off", NO_ANSWER: "no answer"});
const NEW_IMAGE_TEXT = "The scope restarts and loads the new FPGA image itself. If the screen stays dark or still shows RESTORE MODE, switch the scope off and on.";
const SWITCHED_OFF_TEXT = "The scope has switched itself off. Press the power key: the new FPGA image is loaded only at power-on.";
const NO_ANSWER_TEXT = "The link to the scope ended before its last answer. If the scope does not show its normal picture, switch it off and on.";
/* The last sentence behind an install that wrote slot B, whose image shows RESTORE MODE, or "": NEW_IMAGE_TEXT and NO_ANSWER_TEXT say it themselves.
   `written`: the items that Session.update wrote, `end`: one of ENDS. */
const restoreModeHint = (written, end) => ![ENDS.RESTARTED_NEW_IMAGE, ENDS.NO_ANSWER].includes(end) && written.some(({area}) => area === "fpga_b") ? "If the screen still shows RESTORE MODE, switch the scope off and on." : "";

/* The end of an update whose files are all written, when the loader did not say whether a restart would start an app: nothing was restarted.
   With every file written the unit starts by itself when it is switched on. `cause`: the refusal, or the lost link. */
class NotRestarted extends Failure {
  constructor(cause) {
    super(`Every file is written, but the scope did not restart: ${cause instanceof Refused ? "the loader refused to tell its state"
      : "the link to the loader was lost"}. Switch the scope off and on again.`, {cause});
  }
}

/* The rule of the loader for an FPGA image of this project (ramloader/src/fpga_image.rs is_own_image): the preamble, the configuration word
   0xC3 and its multiboot trigger. A slot that has them need not be whole: the loader writes FPGA_HELD last. */
function isOwnFpgaImage(head) {
  const has = (at, bytes) => bytes.every((byte, i) => head[at + i] === byte);
  return has(0x20, [0xCC, 0x55, 0xAA, 0x33]) && has(0x38, [0xC3, 0, 0, 6]) && (head[0x3F] & 1) === 1;
}
// What an FPGA slot holds by its bytes up to FPGA_HELD.END: "ours", "original" (any other image) or "none" (erased or half written).
const slotHolds = (head) => head.subarray(FPGA_HELD.AT).every((byte) => byte === 0xFF) ? "none" : isOwnFpgaImage(head) ? "ours" : "original";

// The mask of the unfinished areas in a reply to HELLO or STATUS, as names.
const unfinishedAreas = (mask) => Object.entries(AREAS).filter(([, code]) => mask >> code & 1).map(([name]) => name);

class Hello {
  constructor(payload) {
    if (payload.length < HELLO_HEAD) throw new Failure(NO_VERSION);
    const v = view(payload);
    this.protocol = v.getUint8(0); this.version = v.getUint16(1, true); this.batteryMv = v.getUint16(3, true);
    this.chipId = v.getUint32(5, true); this.jedecDrive = payload.slice(9, 12); this.jedecFpga = payload.slice(12, 15);
    this.unfinished = v.getUint16(15, true);
    const count = v.getUint8(17);
    if (payload.length < HELLO_HEAD + count * ROW_BYTES) throw new Failure(NO_VERSION);
    if (this.protocol !== WIRE.PROTOCOL) throw new Failure(`The loader speaks protocol ${this.protocol}, this program protocol ${WIRE.PROTOCOL}.`);
    this.areas = {};
    for (let i = 0; i < count; i++) {
      const at = HELLO_HEAD + i * ROW_BYTES;
      this.areas[v.getUint8(at)] = {code: v.getUint8(at), access: v.getUint8(at + 1), start: v.getUint32(at + 2, true),
        length: v.getUint32(at + 6, true), unitBytes: v.getUint32(at + 10, true)};
    }
    const {unreadable, fpgaIdRead, ownCopy} = helloTrailer(payload.subarray(HELLO_HEAD + count * ROW_BYTES));
    this.unreadable = unreadable; this.fpgaIdRead = fpgaIdRead; this.ownCopy = ownCopy;
  }

  // The chips of the unit, as a manifest names them (sameChips).
  chips() { return {chip_id: hex8(this.chipId), jedec_drive: toHex(this.jedecDrive), jedec_fpga: toHex(this.jedecFpga), fpga_id_read: this.fpgaIdRead}; }

  row(name) {
    const row = this.areas[AREAS[name]];
    if (row === undefined) throw new Failure(`The loader's table has no area ${AREA_LABEL[name]}.`);
    return row;
  }

  // "ours", "original" (only the bootloader can be written: the first install) or "unknown" (nothing can), as the loader's table says.
  layout() {
    const boot = this.row("boot");
    if (Object.values(this.areas).some((row) => row !== boot && row.access)) return "ours";
    return boot.access ? "original" : "unknown";
  }

  unfinishedNames() { return unfinishedAreas(this.unfinished); }

  // The areas that the loader does not read on this unit: their chip is too small, does not answer or is in use by the FPGA.
  unreadableNames() { return unfinishedAreas(this.unreadable); }
}

function isoDate() { return new Date().toISOString().slice(0, 19) + "+00:00"; }

/* How the user goes on after a step that `resumable` could not finish: behind a link that did not come back, and behind a backup proof that
   the step itself made old. GO_ON_NEW_BACKUP: the app was being written or is written, so the loader takes the old backup no more. A caller
   that says how to go on itself passes TOLD_BY_CALLER. */
const GO_ON = {
  linkLost: " Check the cable, then start the same step again: the loader keeps what it has and writes only what is missing.",
  proofOld: " Take a new backup into another folder, then start the step again.",
};
const GO_ON_NEW_BACKUP = {...GO_ON, linkLost: " Check the cable, take a new backup into another folder, then start the step again with it."};
const TOLD_BY_CALLER = {linkLost: "", proofOld: ""};

/* One connection: HELLO done, requests one at a time. `progress({what, area, done, total})` tells how far a long step is. */
class Session {
  constructor(transport, host, progress = () => {}, date = isoDate) {
    this.transport = transport; this.host = host; this.link = new Link(transport, host); this.progress = progress; this.date = date;
    this.hello = null; this.proofCrc = null; this.at = [0, 0];
    this.reported = null;                         // the newest reply with `batteryMv` and `unfinished`: a Hello, or what status() gave
    this.installed = false;                       // a bootloader was written in this session: INSTALLED_ACCESS holds, not the table of HELLO
  }

  layout() { return this.installed ? "ours" : this.hello.layout(); }

  access(area, installed = this.installed) { return installed && INSTALLED_ACCESS[area] || this.hello.row(area).access; }

  async connect() {
    this.installed = false;
    const hello = await this.sayHello(replyDeadlineS());
    // The loader looks at the lines of the FPGA flash at each HELLO: the FPGA may have been using them only then. Before any backup proof, which a HELLO ends.
    return hello.fpgaIdRead ? hello : this.sayHello(replyDeadlineS());
  }

  async sayHello(deadlineS) {
    this.reported = this.hello = new Hello(await this.link.ask("HELLO", Uint8Array.of(WIRE.PROTOCOL), deadlineS));
    return this.hello;
  }

  ask(kindName, payload = EMPTY, size = {}) { return this.link.ask(kindName, payload, Math.max(size.leastS || 0, replyDeadlineS(size.length || 0, size.unitBytes || 0, size.units))); }

  // Open the port again, say HELLO, and present the backup proof again (the loader starts a session at HELLO).
  async reconnect(goOn = GO_ON) {
    await this.host.sleep(TOOL.RECONNECT_PAUSE_S);
    await this.host.reopen();
    this.link.reconnect();
    await this.connect();
    if (this.proofCrc === null) return;
    try { await this.prove(this.proofCrc); } catch (err) {
      if (!(err instanceof Refused) || REASONS[err.reason] !== "CrcMismatch") throw err;
      throw new Failure("The link was lost and the internal flash has changed since the backup (this step wrote it), so the loader no longer " +
        `takes the backup as proof.${goOn.proofOld}`);
    }
  }

  // Run `step`; a lost link or session is picked up again (reconnect, HELLO, backup proof) and `step` run from its start.
  async resumable(step, what, goOn = GO_ON) {
    for (let attempt = 0; ; attempt++) {
      try { return await step(); } catch (err) {
        if (!(err instanceof LinkLost || err instanceof SessionLost)) throw err;
        if (attempt === TOOL.RECONNECTS || !(await this.reconnected(goOn))) {
          // only the fact of a lost link: its own advice is to start again, which is not always the way on
          const [done, total] = this.at, then = goOn.linkLost && ` ${err instanceof LinkLost ? `${err.fact}.` : err.message}${goOn.linkLost}`;
          throw new Interrupted(`The link to the loader was lost while ${what} at ${done} of ${total} bytes.${then}`, {cause: err});
        }
      }
    }
  }

  async reconnected(goOn) {
    try { await this.reconnect(goOn); return true; } catch (err) {
      if (err instanceof LinkLost || err instanceof SessionLost) return false;
      throw err;
    }
  }

  // ---- single commands
  async crc(area, offset, length) {
    return view(await this.ask("CRC", pack("BII", AREAS[area], offset, length), {length})).getUint32(0, true);
  }

  async read(area, offset, length) {
    const data = await this.ask("READ", pack("BII", AREAS[area], offset, length));
    if (data.length !== length) throw new Failure(`The loader answered a read of ${length} bytes with ${data.length}.`);
    return data;
  }

  async prove(crc) {
    await this.ask("PROOF", pack("I", crc), {length: this.hello.row("internal").length});
    this.proofCrc = crc;
  }

  async status(deadlineS = null) {
    const payload = deadlineS === null ? await this.ask("STATUS") : await this.link.ask("STATUS", EMPTY, deadlineS);
    if (payload.length !== 11) throw new Failure(NO_VERSION);
    const v = view(payload);
    this.reported = {phase: v.getUint8(0), area: AREA_NAMES[v.getUint8(1)] || null, nextOffset: v.getUint32(2, true), batteryMv: v.getUint16(6, true),
      unfinished: v.getUint16(8, true), jumpRecord: v.getUint8(10)};
    return this.reported;
  }

  async readAll(area, label) {
    const row = this.hello.row(area), out = new Uint8Array(row.length);
    for (let got = 0; got < row.length;) {
      const piece = await this.read(area, got, Math.min(WIRE.READ_BYTES, row.length - got));
      out.set(piece, got); got += piece.length;
      this.progress({what: "read", area: label, done: got, total: row.length});
    }
    return out;
  }

  // CHECK, WRITE or BOOT of `data` into the area bytes [start, start + data.length), piece by piece. `lastReplyS`: the last reply is waited for at least so long.
  async stream(command, area, flags, start, data, lastReplyS = 0) {
    const row = this.hello.row(area), total = data.length, crc = crc32(data);
    let offset = 0, resyncs = 0;
    for (;;) {
      const piece = data.subarray(offset, offset + WIRE.PIECE_BYTES), end = offset + piece.length;
      const mayErase = command === "WRITE" ? row.unitBytes : 0;       // any WRITE piece may carry an erase (replyDeadlineS)
      const size = mayErase && area === "boot" && flags & ORIGINAL_FLAG ? {length: total, unitBytes: mayErase, units: ORIGINAL_BOOT_UNITS}
        : {length: end === total ? total : 0, unitBytes: mayErase, leastS: end === total ? lastReplyS : 0};
      const payload = concat(pack("BBIIII", AREAS[area], flags, start, offset, total, crc), piece);
      let reply;
      try { reply = await this.ask(command, payload, size); } catch (err) {
        if (!(err instanceof Refused) || REASONS[err.reason] !== "BadOffset" || resyncs >= 3 || !(err.detail < total)) throw err;
        resyncs += 1; offset = err.detail;
        continue;
      }
      if (reply.length !== 5) throw new Failure(NO_VERSION);
      const nextOffset = view(reply).getUint32(0, true), stage = reply[4];
      if (nextOffset !== end || stage !== (end === total ? 1 : 0)) {
        throw new Failure(`The loader answered at offset ${offset} with next offset ${nextOffset}, stage ${stage}: it is out of step, start again.`);
      }
      offset = end; this.at = [offset, total];
      this.progress({what: command.toLowerCase(), area, done: offset, total});
      if (stage) return crc;
    }
  }

  /* ---- backup: every file of BACKUP_FILES, then manifest.json last. `store` keeps the files (see FolderStore, DownloadStore). A file with an area that
     the loader does not read is left out, and the manifest names its areas in `unreadable`. */
  async backup(store) {
    const earlier = await store.manifest();
    if (earlier !== null) throw new Failure(`${await this.whatItHolds(earlier)}: nothing was written into it, choose another folder.`);
    const files = {}, h = this.hello, unreadable = h.unreadableNames();
    for (const [name, areas] of TOOL.BACKUP_FILES) if (!leftOut(name, areas, unreadable)) files[name] = await this.backupFile(store, name, areas);
    const areaTable = {};
    for (const r of Object.values(h.areas)) areaTable[AREA_NAMES[r.code]] = {start: r.start, length: r.length, unit_bytes: r.unitBytes, access: r.access};
    const record = {...h.chips(), loader_version: h.version, protocol: h.protocol, date: this.date(), files, areas: areaTable, unreadable};
    await store.put("manifest.json", new TextEncoder().encode(JSON.stringify(record, null, 2)));
    return record;
  }

  // What the backup of a manifest.json is to this unit, as the start of a refusal. The state of a unit is that of its internal flash.
  async whatItHolds(bytes) {
    const manifest = readManifest(bytes);
    if (manifest === null) return "This folder already holds a backup, and its manifest.json is not readable";
    if (!sameChips(manifest, this.hello.chips())) return "This folder already holds a backup of another scope";
    const stored = manifest.files["internal.bin"], now = await this.crc("internal", 0, this.hello.row("internal").length);
    if (!stored || stored.crc32 !== hex8(now)) return "This folder already holds a backup of another state of this scope's flash, which may be the only good one";
    return "This folder already holds a backup of this scope as it is now";
  }

  // The loader's CRC of a second read of each area must equal the CRC of the stored bytes; one difference leaves no manifest.
  async backupFile(store, name, areas) {
    const rows = areas.map((a) => this.hello.row(a));
    for (let i = 1; i < rows.length; i++) {
      if (rows[i - 1].start + rows[i - 1].length !== rows[i].start) {
        throw new Failure(`The loader's areas ${areas.map((a) => AREA_LABEL[a]).join(", ")} are not one piece: ${name} cannot be backed up as one file.`);
      }
    }
    const data = concat(...(await sequence(areas.map((area) => () => this.readAll(area, name)))));
    const stored = (await store.put(name, data)) || data;
    const parts = [];
    let at = 0;
    for (const [i, area] of areas.entries()) {
      const mine = crc32(stored.subarray(at, at + rows[i].length)), theirs = await this.crc(area, 0, rows[i].length);
      if (mine !== theirs) {
        throw new Failure(`The backup of ${name} is not trusted: the loader's second read of ${AREA_LABEL[area]} gives CRC-32 ${hex8(theirs)}, ` +
          `the stored bytes give ${hex8(mine)}. No manifest was written; take the backup again.`);
      }
      parts.push({area, offset: at, length: rows[i].length, crc32: hex8(mine)});
      at += rows[i].length;
    }
    return {length: stored.length, crc32: hex8(crc32(stored)), sha256: await sha256Hex(stored), parts};
  }

  // ---- write and boot
  // What is refused before the loader is asked for anything; returns the flags of the WRITE requests. `installed`: judged as after the
  // bootloader of the same update.
  checkWritable(area, data, offset = 0, unfreeze = false, installed = this.installed) {
    const row = this.hello.row(area), label = AREA_LABEL[area], access = this.access(area, installed);
    if (access === ACCESS.READ_ONLY || area === "internal") {
      if (!installed) requireInstall(this.layout(), null);
      throw new Failure(`The loader does not write ${label}: it is read only.`);
    }
    if (access === ACCESS.UNITS_FLAG && !unfreeze) throw new Failure(`${label} is the frozen fallback: a file of its own is written only when its switch is on.`);
    if (!data.length) throw new Failure(`The file for ${label} is empty.`);
    if (offset < 0 || offset + data.length > row.length) throw new Failure(`${data.length} bytes at offset ${offset} do not fit ${label} (${row.length} bytes).`);
    return unfreeze && area === "fpga_b" ? WIRE.UNFREEZE : 0;
  }

  async writeArea(area, data, offset = 0, unfreeze = false, goOn = GO_ON) {
    const flags = this.checkWritable(area, data, offset, unfreeze), label = AREA_LABEL[area];
    const crc = await this.resumable(async () => {
      await this.link.requirePinnedImage();        // before the CHECK: no long check of data that is then not written
      await this.stream("CHECK", area, flags, offset, data);
      return this.stream("WRITE", area, flags, offset, data);
    }, `writing ${label}`, goOn);
    return {area, offset, length: data.length, crc32: crc};
  }

  checkBootImage(image) {
    const limit = Math.min(this.hello.row("boot").length, BOOTLOADER_MAX);
    if (this.access("boot") === ACCESS.READ_ONLY) throw new Failure(UNKNOWN_FLASH);
    if (!image.length || image.length > limit) throw new Failure(`The bootloader image of ${image.length} bytes is empty or does not fit: a bootloader has at most ${limit} bytes.`);
  }

  // The bootloader up to its confirmed CRC-32. The session goes on: `update` writes the app next and restarts the unit at its end.
  async bootImage(image) {
    this.checkBootImage(image);
    await this.resumable(() => this.stream("BOOT", "boot", 0, 0, image), "sending the bootloader");
    return this.commitBoot(image.length, crc32(image));
  }

  /* Whether the unit has the bootloader `image` already, whole. A unit that is not ours takes nothing but the bootloader, so there it is
     always written. */
  async holdsBoot(image, crc) {
    if (this.layout() !== "ours") return false;
    const {unfinished} = await this.status();
    return !(unfinished >> AREAS.boot & 1) && await this.crc("boot", 0, image.length) === crc;
  }

  /* The app is the one of its record. The loader takes only whole words of the internal flash, and an app may end inside one: the CRC-32 of
     the words before it is carried on over its last bytes. */
  async holdsApp() {
    const max = this.hello.row("app").length - APP_RECORD.BYTES, record = await this.read("app", max, APP_RECORD.BYTES);
    const magic = String.fromCharCode(...record.subarray(0, 4)), length = view(record).getUint32(4, true), crc = view(record).getUint32(8, true);
    if (magic !== APP_RECORD.MAGIC || length < APP_RECORD.APP_MIN || length > max) return false;
    const rest = length % 4, words = length - rest, crcOfWords = await this.crc("app", 0, words);
    return (rest ? crc32((await this.read("app", words, 4)).subarray(0, rest), crcOfWords) : crcOfWords) === crc;
  }

  /* The area ("boot" or "app") without which a restart starts no app, or null. `unfinished` is RAM of the loader and empty after its restart:
     then the flash tells, the app by its record. */
  async missingToStart() {
    const {unfinished} = await this.status();
    if (unfinished >> AREAS.boot & 1) return "boot";
    return unfinished >> AREAS.app & 1 || !(await this.holdsApp()) ? "app" : null;
  }

  // ---- first install and update
  /* Every file against the unit, before anything is sent. `files`: [{area, name, blob}], at most one per area; the answer is the plan of
     `update`: [{area, data, unfreeze}]; `unfreeze` is the switch for a file of its own for slot B, the image of a release file needs none. With a bootloader among them the other files are judged by the rows the loader has after it. */
  planUpdate(files, unfreeze = false) {
    requireInstall(this.layout(), files.map((file) => file.area));
    const installed = this.installed || files.some((file) => file.area === "boot");
    return files.map(({area, name, blob}) => {
      const {data, loadAddress} = sourceBytes(name, blob, area), allowed = unfreeze || (area === "fpga_b" && isUpdateFile(blob));
      if (area === "boot") this.checkBootImage(data);
      else {
        this.checkWritable(area, data, 0, allowed, installed);
        if (area === "app") checkAppFile(name, data, loadAddress, this.hello.row("app"));
      }
      return {area, data, unfreeze: allowed};
    });
  }

  /* Writes a plan in `order`, all in one session with one backup proof: no HELLO between the bootloader and the app. A bootloader the
     unit has already is not written again (`progress` tells "boot-present"): the loader replaces one only while the app is whole, which it
     is not when an install was stopped behind the bootloader. The unit is ended last (`endUpdate`), as `endOf` says before the first write. `onWritten(item)` hears each written area;
     the answer is {written: the list of them, end, missing: what `endUpdate` answered}. */
  async update(plan, onWritten = () => {}, order = INSTALL_ORDER) {
    requireInstall(this.layout(), plan.map((item) => item.area));
    const done = [], boot = plan.find((item) => item.area === "boot"), fileCrc = boot ? crc32(boot.data) : null;
    const present = !!boot && await this.resumable(() => this.holdsBoot(boot.data, fileCrc), "comparing the bootloader");
    if (present) this.progress({what: "boot-present", area: "boot", length: boot.data.length, crc32: fileCrc});
    const end = await this.resumable(() => this.endOf(plan), "reading FPGA slot A");
    let bootWritten = false;
    for (const area of order) {
      const item = plan.find((p) => p.area === area);
      if (!item || present && item === boot) continue;
      try {
        if (area === "boot") {
          await this.bootImage(item.data);
          bootWritten = true;
          done.push({area, offset: 0, length: item.data.length, crc32: fileCrc});
          if (this.proofCrc === null) throw new Failure("the loader forgot the backup proof when the link was lost (the flash changed since the backup).");
        } else {
          const proofOld = area === "app" || done.some((item) => item.area === "app");
          done.push(await this.writeArea(area, item.data, 0, item.unfreeze, bootWritten ? TOLD_BY_CALLER : proofOld ? GO_ON_NEW_BACKUP : GO_ON));
        }
      } catch (err) {
        if (!bootWritten || !(err instanceof Failure)) throw err;
        throw new Failure(AFTER_BOOT_FAILED(err, area === "boot" ? "app" : area), {cause: err});
      }
      onWritten(done.at(-1));
    }
    if (done.some(({area}) => area === "boot" || area === "app")) this.proofCrc = null;       // the internal flash is another one now
    return {written: done, ...(await this.endUpdate(end))};
  }

  /* Which of ENDS a plan takes, from the unit before its first write: off when the FPGA may run the image of the original firmware (see ENDS).
     That is so while slot A holds no whole image of ours. When an earlier run wrote slot A, the loader still tells of it: it wrote slot B before, and
     its `jumpRecord` is 0 only until then. An update that was cut behind slot B looks the same, and a power-on loads slot A there too. */
  async endOf(plan) {
    if ((await this.status()).jumpRecord) return ENDS.SWITCHED_OFF;
    if (!plan.some(({area}) => area === "fpga_a")) return ENDS.RESTARTED;
    return slotHolds(await this.read("fpga_a", 0, FPGA_HELD.END)) === "ours" ? ENDS.RESTARTED_NEW_IMAGE : ENDS.SWITCHED_OFF;
  }

  /* The end of every update, and the only place that restarts the unit or switches it off: `end` is
     what `endOf` answered. The answer is {end: one of ENDS, missing: null}. A unit that would start no app keeps running the loader: `end` is null then and `missing` the area that
     `missingToStart` names. Without an answer of the loader it is a NotRestarted. */
  async endUpdate(end) {
    let missing;
    try { missing = await this.resumable(() => this.missingToStart(), "checking the app before the restart"); } catch (err) {
      throw err instanceof Refused || err instanceof Interrupted ? new NotRestarted(err) : err;
    }
    if (missing !== null) return {end: null, missing};
    // The loader refuses neither request (ramloader/src/engine/mod.rs dispatch). It replies before the end; a lost link does not tell whether it had the request.
    try { await this.ask(end === ENDS.SWITCHED_OFF ? "OFF" : "RESET"); } catch (err) {
      if (!(err instanceof LinkLost)) throw err;
      return {end: ENDS.NO_ANSWER, missing: null};
    }
    return {end, missing: null};
  }

  // How long the loader may be silent behind a confirmation on this unit, in seconds.
  commitDeadline() { return commitDeadlineS(this.hello.row("boot"), this.layout() === "original"); }

  /* The confirmation in ONE session, never resumed or repeated in a new one (from its first byte on the loader may write the bootloader
     for seconds with no host, and may be cut, restart or lose the reply meanwhile). A refusal of it is a refusal: the loader did not take
     it. A lost link or session from its first byte on goes one way: open the port again and HELLO WITHOUT the backup proof, within the
     deadline of the write, then the checks of `afterCommit`. */
  async commitBoot(length, crc) {
    const deadlineS = this.commitDeadline(), deadline = this.host.now() + deadlineS;
    this.progress({what: "commit-sent", deadlineS});
    let lost = null;
    try { await this.ask("COMMIT", pack("II", length, crc)); } catch (err) {
      if (!(err instanceof LinkLost || err instanceof SessionLost)) throw err;
      lost = err;
    }
    return this.finishCommit(length, crc, deadline, lost);
  }

  /* The loop after the confirmation (also the page's recovery when the link was lost: the new session has said HELLO already, `lost`
     is null then). A loader that restarted reports nothing unfinished, so the CRC-32 of the bootloader against the file is the only
     sign of a half written bootloader. */
  async finishCommit(length, crc, deadline, lost) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (lost !== null) { await this.helloAfterCommit(deadline, lost); lost = null; }
        return await this.afterCommit(length, crc);
      } catch (err) {
        if (err instanceof LinkLost || err instanceof SessionLost) lost = err;
        else if (err instanceof Refused) throw new Interrupted(UNKNOWN_AFTER_COMMIT(err.fact ?? reasonOf(err)));
        else throw err;
      }
    }
    throw noAnswerAfterCommit(lost);
  }

  // The port again and HELLO with no proof (a proof would be refused: the write changed the internal flash), again and again until `deadline`.
  async helloAfterCommit(deadline, cause) {
    for (;;) {
      await this.host.sleep(TOOL.RECONNECT_PAUSE_S);
      try {
        await this.host.reopen();
        this.link.reconnect();
        await this.sayHello(Math.max(DEADLINE.BASE_S, deadline - this.host.now()));
        this.proofCrc = null;
        return;
      } catch (err) {
        if (err instanceof LinkLost || err instanceof SessionLost) cause = err;
        else if (err instanceof Failure) throw new Interrupted(UNKNOWN_AFTER_COMMIT(err.fact ?? reasonOf(err)));
        else throw err;
      }
      if (this.host.now() >= deadline) throw noAnswerAfterCommit(cause);
    }
  }

  /* The loader answers the confirmation, writes with no host, and is alive again; it does not restart by itself. Wait up to the deadline
     of the write for its state, then compare the CRC-32 of the bootloader with the file's. Every sentence of a failure here
     says: do not restart or switch the unit off (the bootloader may be half written). */
  async afterCommit(length, crc) {
    const status = await this.status(this.commitDeadline());
    if (status.unfinished >> AREAS.boot & 1) {
      throw new Failure("The loader reports the bootloader unfinished after the confirmation (the flash did not take it). It is still running: " +
        `do not restart the scope or switch it off, ${RUN_AGAIN}.`);
    }
    const got = await this.crc("boot", 0, length);
    if (got !== crc) {
      throw new Failure(`After the confirmation the loader's CRC-32 of the bootloader is ${hex8(got)}, not ${hex8(crc)}: the bootloader may be half ` +
        `written or not written at all, so do not restart the scope or switch it off, ${RUN_AGAIN}.`);
    }
    this.installed = true;
    this.progress({what: "commit-confirmed"});
  }
}

/* What the state of the unit allows to be asked for: unknown nothing, original only the first install (bootloader and app together), ours
   any set. `areas` null: a write of one area on its own. */
function requireInstall(layout, areas) {
  if (layout === "unknown") throw new Failure(UNKNOWN_FLASH);
  const missing = areas === null ? [] : ["boot", "app"].filter((area) => !areas.includes(area));
  if (layout === "original" && (areas === null || missing.length)) throw new Failure(FIRST_INSTALL(missing));
}

async function sequence(steps) {
  const out = [];
  for (const step of steps) out.push(await step());
  return out;
}

// ---------------------------------------------------------------- backup files from the disk
const NO_BACKUP_FILES = (where, helps) => `No finished backup in ${where} (manifest.json or a file is missing or unreadable): ` +
  `${helps ?? "take a backup first, or choose the files of an earlier one"}.`;

async function describeFile(data) { return {length: data.length, crc32: hex8(crc32(data)), sha256: await sha256Hex(data)}; }

function sameFile(got, want) { return got.length === want.length && got.crc32 === want.crc32 && got.sha256 === want.sha256; }

// The record in the bytes of a manifest.json, or null when it is none.
function readManifest(bytes) {
  try {
    const manifest = JSON.parse(new TextDecoder("utf-8", {fatal: true}).decode(bytes));
    return manifest && typeof manifest === "object" && manifest.files ? manifest : null;
  } catch (err) { return null; }
}

/* Whether two records (a manifest, Hello.chips) name the same chips. The ID of the FPGA flash counts only when the loader read it both times:
   while the FPGA uses the lines it does not. The manifest of an older loader does not say so: it always read the ID. */
const sameChips = (a, b) => a.chip_id === b.chip_id && a.jedec_drive === b.jedec_drive &&
  (a.fpga_id_read === false || b.fpga_id_read === false || a.jedec_fpga === b.jedec_fpga);

// Why the loader does not read the FPGA flash of the unit with these `chips` (Hello.chips, a manifest), as a clause; null: it reads it.
const fpgaUnread = ({jedec_fpga: id, fpga_id_read: asked}, unreadable = []) => asked === false ? "the FPGA was using its lines"
  : unreadable.includes("fpga_a") ? `its flash chip (ID ${id}) does not answer` : null;
// Whether a backup goes without the file `name` of these areas. Never without the internal flash: it is the proof to the loader.
const leftOut = (name, areas, unreadable = []) => name !== "internal.bin" && areas.some((area) => unreadable.includes(area));

/* `files`: name -> bytes READ FROM THE DISK. Checks them against manifest.json (length, CRC-32, SHA-256) and against `expected` (the
   record of a backup taken in this session, when there is one); needs no unit. Returns the manifest: only the files it names were compared. `helps`: what to do about a missing or
   damaged file, as a clause, for a backup that cannot be taken again. */
async function wholeBackup(files, where, expected = null, helps = null) {
  const manifest = files["manifest.json"] ? readManifest(files["manifest.json"]) : null;
  if (manifest === null) throw new Failure(NO_BACKUP_FILES(where, helps));
  for (const [name, areas] of TOOL.BACKUP_FILES) {
    const data = files[name], want = manifest.files[name];
    if (!want && !(expected && expected[name]) && leftOut(name, areas, manifest.unreadable)) continue;
    if (!data || !want) throw new Failure(NO_BACKUP_FILES(where, helps));
    const got = await describeFile(data);
    if (!sameFile(got, want)) throw new Failure(`The backup in ${where} is damaged: ${name} differs from its manifest; ${helps ?? "take a new backup"}.`);
    if (expected && !(expected[name] && sameFile(got, expected[name]))) throw new Failure(`The saved file ${name} is not the one just read from the scope: save the backup again.`);
  }
  return manifest;
}

/* A whole backup against this unit; returns the CRC-32 of its internal flash file, which is what the loader is shown as proof. `helps` as
   in wholeBackup. */
async function verifyBackup(files, hello, where, expected = null, helps = null) {
  const manifest = await wholeBackup(files, where, expected, helps);
  if (!sameChips(manifest, hello.chips())) throw new Failure(`The backup in ${where} is of another scope: its chip and flash ids differ from this one's.`);
  if (manifest.files["internal.bin"].length !== hello.row("internal").length) {
    throw new Failure(`The backup in ${where} has another internal flash size than the loader reports.`);
  }
  return crc32(files["internal.bin"]);
}

/* Which scopes an image of ours may be written to. The FPGA loads its image by itself at power-on, so an image for another board drives
   pins of that board from the next power-on: the model tag and the version of the scope are compared before the first write.
   BOARDS: board name -> model tag -> the first number of the version text of the scopes with that board: a scope with the same tag and another
   first number has another board (docs/reverse-engineering/devices/boards.md). The table is that of rl_boards.js. */
const ofEachBoard = (valueOf) => Object.fromEntries(Object.entries(table.boards).map(([board, row]) => [board, valueOf(row)]));
const BOARDS = ofEachBoard(({update_version: version, models}) => {
  const first = Number(/^V(\d+)\./.exec(version)[1]);
  return Object.fromEntries(models.map(({tag}) => [tag, first]));
});
/* Board name -> the CRC-32 values of the original FPGA images (rl_report.js FPGA_IMAGE_BYTES of fpga.bin) that the pins of our image for the board
   were checked against. */
const ORIGINAL_IMAGES = {
  "hds307s": ["62732C27"],
  "hds2102_ls": ["6B9C037A"],
  "hds2202_ls": ["1A8279E0"]
};
// Board name -> the names on the cases of its scopes, as a sentence lists them.
const MODEL_NAMES = ofEachBoard(({models}) => models.map(({model}) => model).join(", ").replace(/, ([^,]*)$/, " or $1"));
/* The release file in a sentence for the user of the page or the tool. `board`: the board of the scope, or null while no backup names its model.
   The start of the name is that of toolchain/package/file_names.py; the models are in the names of 0.1.2 and older, so the sentence fits those too. */
const releaseFileOf = (board) => (board === null ? "the release file for your model" : `the release file for the ${MODEL_NAMES[board]} (reowon-${board}-update-….upp)`);
/* The board that the word in an update file or a manifest of a release names: the releases up to 0.1.2 call the board `hds307s` "parallel". Every reader
   of such a word asks here, so BOARDS and what is compared with it have the one name. */
const boardNamed = (word) => (word === "parallel" ? "hds307s" : word);
// The only board that an image without a board name (a file of the user's own) is taken for.
const UNNAMED_BOARD = table.unnamed_board;
// Three texts in internal.bin, in the data that an install only reads: ASCII, ended by a zero. The version is that of the original firmware.
const VERSION_AT = 0x7D814, VERSION_BYTES = 20, TAG_AT = 0x7D83C, TAG_BYTES = 20, MODEL_AT = 0x7D850, MODEL_BYTES = 20;

// The name of `bytes` letters or fewer at `at`, or null: a short file, an empty field, no ending zero, a byte that is no printed letter.
function textAt(file, at, bytes) {
  if (file.length < at + bytes) return null;
  const field = file.subarray(at, at + bytes), end = field.indexOf(0);
  return end > 0 && field.subarray(0, end).every((byte) => byte > 0x20 && byte < 0x7F) ? String.fromCharCode(...field.subarray(0, end)) : null;
}
// The board of the scopes with this model tag, or null: another scope, with no Re:OWON image for its board.
const boardOf = (tag) => Object.keys(BOARDS).find((board) => Object.hasOwn(BOARDS[board], tag)) ?? null;
// The model tag that internal.bin names, or null; the version text likewise.
const tagOf = (internal) => textAt(internal, TAG_AT, TAG_BYTES);
const versionOf = (internal) => textAt(internal, VERSION_AT, VERSION_BYTES);

/* Why no image is written to the scope of the backup file `internal`, as one sentence, or null. `boards`: for each file to be written the board it names,
   null for a file that names none; empty: whether there is an image for the scope at all. */
function boardRefusal(internal, boards) {
  const tag = tagOf(internal), version = versionOf(internal), first = /^V(\d+)\./.exec(version ?? "");
  if (tag === null) return "This scope does not name its model tag, so its board is not known: nothing was written.";
  const unknown = boards.find((board) => board !== null && !Object.hasOwn(BOARDS, board));
  if (unknown !== undefined) return `The release file is for the board '${unknown}', which this installer does not know: nothing was written.`;
  const own = boardOf(tag);
  if (own === null) {
    return `There is no Re:OWON image for the board of the ${textAt(internal, MODEL_AT, MODEL_BYTES) ?? tag}: nothing was written. You can send us report.txt: see INSTALL.md.`;
  }
  if (first === null) return "This scope does not name the version of its original firmware, so its board is not known: nothing was written.";
  if (Number(first[1]) !== BOARDS[own][tag]) {
    return `This scope came with the original firmware ${version}, and Re:OWON is made only for the board with V${BOARDS[own][tag]}: nothing was written.`;
  }
  if (boards.some((board) => board !== null && board !== own)) {
    return `This scope has the model tag ${tag}, and the release file is for another board: nothing was written. Use ${releaseFileOf(own)}.`;
  }
  if (own !== UNNAMED_BOARD && boards.includes(null)) {
    return `A file of your own does not say which board it is for: nothing was written. Use only the release file on a scope with the model tag ${tag}.`;
  }
  return null;
}

/* The kind of the display, from the internal flash file of a backup. The calibration data, which an install only reads, says it: DISPLAY_AT has the
   offsets in the file, and the first mark that is there counts. `tested`: the settings of this kind
   were tried by hand on a real scope; the build that sends them by itself has not run on one. */
const DISPLAY_AT = {type1: 0x7D87C, type2: 0x7D87D, letter: 0x7D9E7, voltage: 0x7D9E8};
const DISPLAY = Object.freeze({TYPE_1: "type 1", TYPE_2: "type 2", U: "U", Z: "Z", UNKNOWN: "unknown"});
const UNTESTED_DISPLAY = "This display kind has not been tested on a real scope yet";
function displayKind(internal) {
  const letters = {0x55: DISPLAY.U, 0x5A: DISPLAY.Z};
  const kind = internal[DISPLAY_AT.type1] === 1 ? DISPLAY.TYPE_1 : internal[DISPLAY_AT.type2] === 1 ? DISPLAY.TYPE_2 : letters[internal[DISPLAY_AT.letter]] ?? DISPLAY.UNKNOWN;
  const voltage = kind === DISPLAY.U ? `, stored voltage value ${internal[DISPLAY_AT.voltage]}` : "";
  return {kind, tested: kind === DISPLAY.TYPE_1, text: `Display kind of this scope: ${kind}${voltage}.`};
}

const BACKUP_NAMES = ["manifest.json", ...TOOL.BACKUP_FILES.map(([name]) => name)];

// A backup folder (a directory handle of the browser): files are written, then read back from the disk.
class FolderStore {
  constructor(dir) { this.dir = dir; }

  // The bytes of the manifest.json that is there, or null.
  async manifest() {
    try { return await this.readOne("manifest.json"); } catch (err) {
      if (err && err.name === "NotFoundError") return null;
      throw err;
    }
  }

  // Writes the file, then returns what the disk holds of it.
  async put(name, data) {
    const handle = await this.dir.getFileHandle(name, {create: true});
    const out = await handle.createWritable();
    await out.write(data);
    await out.close();
    return this.readOne(name);
  }

  async readOne(name) {
    const file = await (await this.dir.getFileHandle(name)).getFile();
    return new Uint8Array(await file.arrayBuffer());
  }

  async readAll() {
    const files = {};
    for (const name of BACKUP_NAMES) {
      try { files[name] = await this.readOne(name); } catch (err) { if (!err || err.name !== "NotFoundError") throw err; }
    }
    return files;
  }
}

// Without a folder: the files are handed to the browser as downloads; the user chooses the saved files again (readChosen).
class DownloadStore {
  constructor(download) { this.download = download; }

  async manifest() { return null; }

  async put(name, data) { this.download(name, data); return null; }
}

// The files the user chose again: name -> bytes read from the disk.
async function readChosen(fileList) {
  const files = {};
  for (const file of fileList) if (BACKUP_NAMES.includes(file.name)) files[file.name] = new Uint8Array(await file.arrayBuffer());
  return files;
}

// ---------------------------------------------------------------- the release file (the reader; the layout is defined in toolchain/package/update_file.py)
// offsets: the header CRC-32, the first part, the length/CRC-32 pairs, the load address, the board name (ASCII, filled with zeros)
const UPP = {FIELDS: 96, HEADER: 100, VERSION: 4, PARTS: 32, LOAD_ADDRESS: 72, BOARD: 80, BOARD_BYTES: 16};

function parseUpdateFile(blob) {
  if (blob.length < UPP.HEADER) throw new Error("shorter than a header");
  const v = view(blob);
  const magic = new TextDecoder().decode(blob.subarray(0, 8));
  if (magic !== TOOL.PACKAGE_MAGIC || v.getUint32(8, true) !== UPP.VERSION) throw new Error(`no update file of version ${UPP.VERSION}`);
  if (v.getUint32(UPP.FIELDS, true) !== crc32(blob.subarray(0, UPP.FIELDS))) throw new Error("header CRC");
  const heads = [0, 1, 2, 3, 4].map((i) => ({length: v.getUint32(UPP.PARTS + 8 * i, true), crc: v.getUint32(UPP.PARTS + 8 * i + 4, true)}));
  if (heads.some(({length}) => length === 0)) throw new Error("empty part");
  if (blob.length !== heads.reduce((end, {length}) => end + length, UPP.HEADER)) throw new Error("file length");
  let at = UPP.HEADER;
  const parts = heads.map(({length}) => blob.slice(at, at += length));
  if (parts.some((part, i) => crc32(part) !== heads[i].crc)) throw new Error("image CRC");
  const [loader, bootloader, app, image, restore] = parts;
  const name = blob.subarray(UPP.BOARD, UPP.BOARD + UPP.BOARD_BYTES), word = String.fromCharCode(...name.subarray(0, name.indexOf(0) < 0 ? name.length : name.indexOf(0)));
  return {board: boardNamed(word), commit: toHex(blob.subarray(12, 32)), loadAddress: v.getUint32(UPP.LOAD_ADDRESS, true), loader, bootloader, app, restore,
    fpga: {image, imageId: v.getUint16(76, true), mapRev: v.getUint16(78, true)}};
}

function isUpdateFile(blob) { return new TextDecoder().decode(blob.subarray(0, 8)) === TOOL.PACKAGE_MAGIC; }

// The reasons of parseUpdateFile are those of update_file.py (the test compares them); the user is told them without the word CRC.
const UPP_WHY = {[`no update file of version ${UPP.VERSION}`]: "it is of another release than this installer: take both from one release",
  "header CRC": "the checksum of its header is wrong", "image CRC": "the checksum of an image is wrong",
  "empty part": "one of its images is empty"};

// The parts (parseUpdateFile) of the release file `name`; a Failure for a file that is none, is of another version or is damaged.
function releaseParts(name, blob) {
  if (!isUpdateFile(blob)) {
    throw new Failure(`${name} is no release file for this program: it does not begin with ${TOOL.PACKAGE_MAGIC}, and a release file of an old version does not either.`);
  }
  try { return parseUpdateFile(blob); } catch (err) { throw new Failure(`${name} is no good release file (${UPP_WHY[err.message] || err.message}).`); }
}

/* The bytes for `area` out of the file `name`: a release file gives its app or one of its two FPGA images, any other file is the image itself. */
function sourceBytes(name, blob, area) {
  if (!isUpdateFile(blob)) return {data: blob, loadAddress: null};
  const parts = releaseParts(name, blob);
  if (area === "app") return {data: parts.app, loadAddress: parts.loadAddress};
  if (area === "fpga_a") return {data: parts.fpga.image, loadAddress: null};
  if (area === "fpga_b") return {data: parts.restore, loadAddress: null};
  throw new Failure(`${name}: only the app and the FPGA images of a release file are used here, nothing for ${AREA_LABEL[area]}.`);
}

// The bytes of a file that the user gives for `area` alone: the image itself. The image of a release file is written without this step.
function singleFileBytes(name, blob, area) {
  if (!isUpdateFile(blob)) return blob;
  releaseParts(name, blob);
  throw new Failure(`${name} is a release file: a file of its own for ${AREA_LABEL[area]} must be the image itself.`);
}

// The areas a release file fills here; a Failure for a file that is none.
function updateFileAreas(name, blob) {
  releaseParts(name, blob);
  return ["app", "fpga_b", "fpga_a"];
}

/* The rules for a file for the app area `row`: linked for its start, and a raw file must begin like an app (a stack in the RAM, a start
   address inside the file). Without the second one a release file of an old version would be sent as an image. */
function checkAppFile(name, data, loadAddress, row) {
  if (loadAddress !== null) {
    if (loadAddress === row.start) return;
    throw new Failure(`${name} is linked for the address 0x${hex8(loadAddress)}, but the app area of the loader starts at 0x${hex8(row.start)}.`);
  }
  const [stack, start] = data.length < 8 ? [0, 0] : [view(data).getUint32(0, true), view(data).getUint32(4, true)];
  const good = stack > RAM.start && stack <= RAM.end && stack % 4 === 0 && start % 2 === 1 && start >= row.start + 8 && start < row.start + data.length;
  if (!good) {
    throw new Failure(`${name} is no app for this scope: it has neither the ${TOOL.PACKAGE_MAGIC} header of a release file nor the start of an app image. ` +
      "A release file of an old version looks like this: get the current file.");
  }
}

return {
  INSTALL_ORDER, INSTALLED_ACCESS, BOOTLOADER_MAX, APP_RECORD, FPGA_HELD, RAM, BACKUP_NAMES, UNKNOWN_FLASH, ENDS, NEW_IMAGE_TEXT, SWITCHED_OFF_TEXT, NO_ANSWER_TEXT, restoreModeHint, NotRestarted, STARTS_WITHOUT, switchOffClause, TOLD_BY_CALLER,
  requireInstall, updateFileAreas, isOwnFpgaImage, slotHolds, AREA_LABEL, HELLO_HEAD, ROW_BYTES, Hello, unfinishedAreas, isoDate, Session, fpgaUnread, sameChips, wholeBackup, verifyBackup,
  BOARDS, ORIGINAL_IMAGES, releaseFileOf, boardNamed, boardOf, VERSION_AT, VERSION_BYTES, TAG_AT, TAG_BYTES, MODEL_AT, MODEL_BYTES, textAt, tagOf, versionOf, boardRefusal, DISPLAY_AT, DISPLAY, UNTESTED_DISPLAY, displayKind,
  FolderStore, DownloadStore, readChosen, UPP, parseUpdateFile, isUpdateFile, releaseParts, sourceBytes, singleFileBytes,
};
})(typeof module === "object" ? require("./rl_wire.js") : RLWire, typeof module === "object" ? require("./rl_boards.js") : RLBoards);
if (typeof module === "object") module.exports = RLSession;
