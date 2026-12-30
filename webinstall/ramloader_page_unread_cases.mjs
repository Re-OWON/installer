// Cases of the page tests: a scope with a flash chip that the loader does not read gets a finished backup and its report, and nothing is offered
// for writing; a scope with a chip that is larger than what a backup holds is told so. The loader is the Python model (ramloader_page_model.py). Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import RL from "./rl_page_state.js";
import RLSession from "../common/rl_session.js";
import {releasePin} from "./ramloader_page_rig.mjs";
import {test, same, ok, plain, blockedWith, controllerOn, kindsSent, releaseFile, MemDir, Rig} from "./ramloader_page_harness.mjs";

const namesOf = (tag) => [[RLSession.TAG_AT, tag], [RLSession.VERSION_AT, "V8.8.2"]];
const CHIPS = {jedec_drive: "c84017", jedec_fpga: "c84015", spi1_quiet: true, names: namesOf("HDS272SE_1")};
const WRITES = ["PROOF", "CHECK", "WRITE", "BOOT", "COMMIT"];

// The unit of a Rig: each `call` is one line to the model and its answer, in the order of the calls.
class ModelUnit {
  constructor(chips) {
    this.inflight = 0; this.last = Promise.resolve();
    this.child = spawn("python3", ["-I", fileURLToPath(new URL("ramloader_page_model.py", import.meta.url))], {stdio: ["pipe", "pipe", "inherit"]});
    this.lines = createInterface({input: this.child.stdout})[Symbol.asyncIterator]();
    this.first = this.ask({...CHIPS, ...chips});
  }
  async ask(request) {
    this.child.stdin.write(`${JSON.stringify(request)}\n`);
    const {value, done} = await this.lines.next();
    assert.ok(!done, "the model ended");
    return JSON.parse(value);
  }
  call({data, ...request}) {
    this.inflight++;
    const answer = this.last.then(() => this.ask({...request, ...(data && {data: Buffer.from(data).toString("hex")})}));
    this.last = answer.catch(() => {});
    return answer.then((r) => ({t: r.t, data: r.data ? Uint8Array.from(Buffer.from(r.data, "hex")) : null})).finally(() => { this.inflight--; });
  }
  close() { this.child.stdin.end(); }
}

// A page on the scope with these chips, before and behind its backup. `look(c)` sees the page before the backup; `again`: the folder is loaded once more behind it.
async function backedUp(chips, look, again = false) {
  const unit = new ModelUnit(chips), {pin} = await unit.first, rig = new Rig(unit), c = controllerOn(rig, {pin: releasePin(pin)}), dir = new MemDir();
  try {
    ok(await rig.run(c.connect()));
    look(c);
    ok(await rig.run(c.backupFolder(dir)));
    assert.equal(c.state.backup, "proven");
    const {message} = c.state;
    if (again) ok(await rig.run(c.loadFolder(dir)));
    const loaded = c.state.message;
    ok(await c.chooseRelease(releaseFile()));
    blockedWith(await c.install());
    const manifest = JSON.parse(new TextDecoder().decode(dir.files.get("manifest.json")));
    return {c, rig, message, loaded, manifest, names: [...dir.files.keys()].sort(), report: new TextDecoder().decode(dir.files.get("report.txt"))};
  } finally { unit.close(); }
}

for (const [name, chips, why] of [["a busy bus", {spi1_quiet: false}, "the FPGA was using its lines"],
  ["a silent FPGA flash", {jedec_fpga: "ffffff"}, "its flash chip (ID ffffff) does not answer"]]) {
  test(`unread: ${name}: the page names the reason, takes the backup and offers nothing for writing`, async () => {
    const reason = `The FPGA flash was not read: ${why}.`;
    const {c, rig, manifest, names, report} = await backedUp(chips, (page) => {
      const {state} = page, next = RL.nextStep(state);
      same([state.link, state.flash.fpga_a, state.flash.boot, state.message, next.id], ["connected", "unread", "original", reason, "backup"]);
      assert.ok(plain(next.text).startsWith(reason) && next.text.includes("Take a backup"), next.text);
      assert.ok(plain(state.flash.sentence).endsWith("Then switch the scope off and on: it starts the original firmware."), state.flash.sentence);
      for (const action of ["install", "restore"]) assert.equal(RL.blockedBy(state, action), next.text);
      assert.equal(RL.neverInstalls(state), true);
    });
    same(names, ["drive.bin", "internal.bin", "manifest.json", "option.bin", "report.txt"]);
    same(manifest.unreadable, ["fpga_a", "gap", "fpga_b"]);
    const next = RL.nextStep(c.state);
    assert.equal(next.id, "refused");
    assert.ok(plain(next.text).includes(why) && report.includes(why), `${next.text}\n${report}`);
    same(kindsSent(rig).filter((kind) => WRITES.includes(kind)), ["PROOF"]);
  });
}

// The owner reads here whether the scope may be switched off: a wrong sentence keeps it on for nothing, or ends a scope that starts no more.
const NOT_READ = "The FPGA flash was not read: the FPGA was using its lines.";
for (const [name, chips, parts, message, sentence] of [
  ["our firmware", {}, ["ours", "ours"], NOT_READ,
    `${NOT_READ} So nothing is written to the scope. Take a backup: report.txt comes with it. The scope may be switched off: it then starts the Re:OWON firmware.`],
  ["a way back that was cut behind the app", {original_app: true}, ["original", "ours"], null, "With the app of the original firmware in the flash: the scope may be switched off " +
    "(it then starts the Re:OWON bootloader, which finds no app and waits in rescue mode), but it is not restored yet; ask for help: nothing is written, because the FPGA flash was not read (the FPGA was using its lines)."],
]) {
  test(`unread: ${name}: the page says what the scope starts, takes the backup and offers nothing for writing`, async () => {
    const {c, rig, report} = await backedUp({layout: "ours", spi1_quiet: false, ...chips}, ({state}) => {
      same([state.flash.fpga_a, state.flash.app, state.flash.boot], ["unread", ...parts]);
      same([plain(state.flash.sentence), plain(state.message), RL.nextStep(state).id], [sentence, message ?? sentence, "backup"]);
      assert.equal(RL.neverInstalls(state), true);
    });
    assert.ok(RL.nextStep(c.state).id === "refused" && report.includes("the FPGA was using its lines"), report);
    same(kindsSent(rig).filter((kind) => WRITES.includes(kind)), ["PROOF"]);
  });
}

test("unread: a silent drive: the backup without it, its sentence on the page and in the report, no install", async () => {
  const {c, message, manifest, names, report} = await backedUp({jedec_drive: "ffffff"}, ({state}) => same([state.flash.unread, RL.nextStep(state).id], [null, "backup"]));
  const sentence = "The drive was not saved: its flash chip (ID ffffff) is too small or does not answer.";
  same([names.includes("drive.bin"), names.includes("fpga.bin"), manifest.unreadable], [false, true, ["drive"]]);
  assert.ok(message.includes(sentence) && report.split("\n").includes(sentence), `${message}\n${report}`);
  assert.equal(RL.nextStep(c.state).id, "refused");
});

// A page that calls such a backup whole lets the owner lose the rest of the chip.
const PROCESSOR = "This processor has 1024 KB of flash; the part above 512 KB was not saved.", FPGA = "Only the first 2 MB of the FPGA flash were saved.";
for (const [name, chips, told, untold] of [["processor", {flash_kb: 1024}, PROCESSOR, FPGA], ["FPGA flash", {jedec_fpga: "c84016"}, FPGA, PROCESSOR]]) {
  test(`a larger ${name}: the page and the report say what was not saved, also of the folder that is loaded again`, async () => {
    const {message, loaded, report} = await backedUp(chips, () => {}, true);
    assert.ok(report.split("\n").includes(told) && !report.includes(untold), report);
    assert.ok(message.endsWith(`equal to what the scope holds. ${told}`), message);
    assert.equal(loaded, `The backup in the folder is the backup of this scope. ${told}`);
  });
}

test("unread: a board without an image and a busy bus: the page names the board and the bus", async () => {
  await backedUp({names: namesOf("HDS2102_1"), spi1_quiet: false}, ({state}) => {
    assert.ok(state.flash.noImage && state.message.includes("the FPGA was using its lines"), JSON.stringify(state.flash));
    assert.ok(RL.nextStep(state).text.includes("no Re:OWON image"), RL.nextStep(state).text);
  });
});
