// Cases of the page tests: the start of the loader from our app and from the rescue, on the fake console of rl_start_fake.mjs; the loader that
// then answers is the engine of the loader. Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import RLStart from "../common/rl_start.js";
import RLRestore from "../common/rl_restore.js";
import RLStock from "../common/rl_stock.js";
import StockWebTransport from "./stock_web_transport.js";
import ReowonStockStream from "../common/stock_v8_8_2.js";
import {makeImage, uncheckedImage} from "../common/rl_start_fake.mjs";
import {PAGE_PIN, unit, newUnit, bootPage, controllerOn, fileOf, sha256, ok, blockedWith, raises, test, same, html, releaseFile, owonCore, originalUnit, MemDir} from "./ramloader_page_harness.mjs";
import {STOCK_IDN_REPLY, otherBoardOf, withoutImage} from "./ramloader_page_rig.mjs";

const {STARTERS, RESCUE_REFUSALS} = RLStart;
const NEXT = {
  app: "The scope runs the Re:OWON firmware. Choose the release file for your model, then press Start the loader.",
  rescue: "The scope is in rescue mode. Choose the release file for your model, then press Start the loader.",
};
const ORIGINAL_NEXT = "The scope runs the original firmware. Choose the release file for your model, then press Start the loader.";
const CHOOSE_AGAIN = "The loader runs. Press Connect once more and choose the scope again: it is a new port now.";
const IDN = () => new TextEncoder().encode("*IDN?");

// A page whose pin names `image`, connected to the port of `starter`. `lines`: the lines it said it sent; `waits`: the times it said it waits.
async function starterPage(starter, {image = makeImage(), ...faults} = {}) {
  const rig = await newUnit(), lines = new Set(), waits = [], console = rig.startsFrom(starter, faults);
  const c = controllerOn(rig, {pin: JSON.stringify({...JSON.parse(PAGE_PIN), sha256: sha256(image)}),
    onChange: ({progress}) => { if (progress && progress.what === "loader") lines.add(`${progress.done} of ${progress.total}`);
      if (progress && progress.what === "loader-wait") waits.push(rig.clock.now()); }});
  ok(await rig.run(c.connect()));
  assert.equal(c.state.link, starter.name);
  assert.equal(RL.nextStep(c.state).text, NEXT[starter.name]);
  blockedWith(await c.startLoader(), "Choose the release file first.");
  return {rig, c, console, image, lines, waits};
}

test("start: a loader port that the browser lists says HELLO with no further click, from the app and from the rescue", async () => {
  for (const starter of Object.values(STARTERS)) {
    const {rig, c, console, image, lines} = await starterPage(starter);
    rig.serial.known = true;                                  // the user chose the loader's port at an earlier visit
    ok(await c.chooseRelease(releaseFile({loader: image})));
    ok(await rig.run(c.startLoader()));
    same(Uint8Array.from(console.fake.staged), image);
    same([...lines], ["1 of 3", "2 of 3", "3 of 3"]);
    assert.equal(c.state.link, "connected");
    assert.equal(c.state.unit.chipId, RL.hex8(c.session.hello.chipId));
    assert.equal(rig.serial.requests.length, 1);
    blockedWith(await c.startLoader(), "The loader runs already.");
  }
});

// The fault: the first tester of the board with the ADC link sends a report that does not say what is wrong with it.
test("start: on the board with the ADC link the app is asked about it before the take, the page says so, and report.txt holds the answers", async () => {
  const {rig, c, console, image} = await starterPage(STARTERS.app, {regs: {5: 0x0100}}), dir = new MemDir(), told = [], {onChange} = c;
  c.onChange = (state) => { onChange(state); if (state.progress && state.progress.what === "link") told.push(state.progress.seconds);
    if (state.progress && state.progress.what === "signal") { told.push("signal"); queueMicrotask(() => c.answerSignal(false)); } };
  rig.serial.known = true;
  ok(await c.chooseRelease(releaseFile({loader: image})));
  ok(await rig.run(c.startLoader()));
  same(told, [20, "signal"]);
  const {sent} = console.fake, take = sent.findIndex((line) => line.startsWith("RAMLOAD "));
  same([sent[take - 1], sent.slice(take).some((line) => line.startsWith("REG"))], [":DATa:WAVe:SCReen:CH2?", false]);
  ok(await rig.run(c.backupFolder(dir)));
  const section = new TextDecoder().decode(dir.files.get("report.txt")).split("\nADC link: ")[1].trimEnd().split("\n").slice(1);
  same(section.filter((line) => line.includes(" -> ")).map((line) => line.split(" -> ")[0]), sent.slice(0, take));
  same([section[0], section.at(-3)], ["State of the scope part: up.", "Signal on CH1: none, says the user."]);
});

// The fault: the report of an HDS2202 calls a good scope bad, as its clock chip got no words, or a bad lane good.
test("start: on the HDS2202 report.txt holds the starts with the words to the clock chip and the lanes over both halves of a snapshot", async () => {
  const words = ", with the words to the clock chip:", steady = "good, locked; group A: all lanes in step, lane 0 changes; group B: all lanes in step, lane 0 changes.";
  for (const [start, faults, expected] of [
    ["good", {}, [`Start with delay 0${words}`, "Start with delay 1:", "Good delays: 0, 1, 2, 3, 4, 5, 6, 7.", "lane 4 of group A: bit 4"]],
    ["good", {chip: {deaf: 1, loses: 3}}, [`Start with delay 1${words}`, `Start with delay 3, once more${words}`, "Delay 0: not good, not locked.",
      `Delay 3: not locked at first; after the words to the clock chip were sent again: ${steady}`, "Good delays: 1, 2, 3, 4, 5, 6, 7. Not locked: 0."]],
    ["lane4", {lanes: {4: {late: 0}}}, ["Good delays: none. Locked, but not good: 0, 1, 2, 3, 4, 5, 6, 7.",
      "lane 3 of group A: bit 3", "lane 4 of group A: changes, its 64 samples are not all equal with 0xF0F0, 0xFFFF"]],
  ]) {
    const {rig, c, image} = await starterPage(STARTERS.app, {regs: {5: 0x0200}, part: "off", starts: Array(8).fill(start), ...faults}), dir = new MemDir();
    rig.serial.known = true;
    ok(await c.chooseRelease(releaseFile({loader: image})));
    ok(await rig.run(c.startLoader()));
    ok(await rig.run(c.backupFolder(dir)));
    const section = new TextDecoder().decode(dir.files.get("report.txt")).split("\nADC link: ")[1].split("\n");
    same(expected.filter((line) => !section.includes(line)), []);
  }
});

test("start: a loader port that the browser lists 1 s after the old one vanished says HELLO with no further click", async () => {
  for (const starter of Object.values(STARTERS)) {
    const {rig, c, console, image, waits} = await starterPage(starter);
    Object.assign(rig.serial, {known: true, listedAfterS: 1});
    ok(await c.chooseRelease(releaseFile({loader: image})));
    ok(await rig.run(c.startLoader()));
    assert.deepEqual([c.state.link, rig.serial.requests.length], ["connected", 1]);
    const waited = rig.clock.now() - console.lostAt;
    assert.ok(waits[0] - console.lostAt < 0.1 && waited >= 1 && waited < 1.5, `HELLO after ${waited} s`);
  }
});

test("start: a loader port that the browser never lists asks for a second Connect after 3 s", async () => {
  for (const starter of Object.values(STARTERS)) {
    const {rig, c, console, image, waits} = await starterPage(starter);
    ok(await c.chooseRelease(releaseFile({loader: image})));
    ok(await rig.run(c.startLoader()));
    const waited = rig.clock.now() - console.lostAt;
    assert.ok(waits[0] - console.lostAt < 0.1 && waited >= 3 && waited < 3.5, `the sentence after ${waited} s`);
    assert.equal(c.state.link, "started");
    assert.equal(RL.nextStep(c.state).text, CHOOSE_AGAIN);
    ok(await rig.run(c.connect()));
    assert.deepEqual([c.state.link, rig.serial.requests.length], ["connected", 2]);
  }
});

test("start: a file with a bad header and the file of another release are refused by their sentence, nothing is sent", async () => {
  const {rig, c, console, image} = await starterPage(STARTERS.app);
  let fault = null;
  try { RLStart.checked(uncheckedImage()); } catch (err) { fault = err.message; }
  const WRONG = "The loader in this file is not the one of this page: take the page and the file of the same release.";
  for (const [loader, why] of [[makeImage(332), WRONG], [uncheckedImage(), fault]]) {
    const refused = await c.chooseRelease(releaseFile({loader}));
    assert.deepEqual([refused.ok, refused.text, c.state.error.text], [false, why, why]);
    assert.deepEqual([c.state.release, c.state.files], [null, {}]);
    blockedWith(await c.startLoader(), "Choose the release file first");
  }
  same(console.fake.sent, []);
  ok(await c.chooseRelease(releaseFile({loader: image})));
  assert.equal(RL.allowedActions(c.state).startLoader, true);
  const chosen = c.state.release;
  assert.equal((await c.chooseRelease(releaseFile({loader: makeImage(332)}))).ok, false);
  assert.deepEqual([c.state.release, c.loaderImage], [chosen, image], "a refused file leaves the chosen one and its loader");
  ok(c.removeRelease());
  assert.deepEqual([c.state.release, RL.allowedActions(c.state).startLoader], [null, false]);
});

test("start: an error answer of RAMLOADGO shows its sentence, the flash is untouched and the start can be tried again", async () => {
  for (const [starter, go, text] of [[STARTERS.app, "ERR RAMLOADGO header", "ERR RAMLOADGO header"], [STARTERS.rescue, "ERR header", RESCUE_REFUSALS["ERR header"]]]) {
    const {rig, c, image} = await starterPage(starter, {go});
    ok(await c.chooseRelease(releaseFile({loader: image})));
    assert.equal((await rig.run(c.startLoader())).ok, false);
    same(c.state.error, {text, now: "Nothing was written to the flash.", todo: "Press Connect and start the loader again."});
    assert.deepEqual([c.state.link, c.state.busy, c.port], ["none", null, null]);
    ok(await rig.run(c.connect()));
    assert.equal(c.state.link, starter.name);
  }
});

test("start: a start that fails, or a Connect that is cancelled, after an unfinished bootloader write keeps the sentences that say do not switch off", async () => {
  const HALF = "The loader may still be writing the bootloader, or the bootloader may be half written. Do not switch the scope off.";
  for (const starter of Object.values(STARTERS)) {
    const {rig, c} = await bootPage(5000, 23), image = makeImage();
    await unit.fault("reply_lost_of", {kind: "COMMIT"});
    await unit.fault("reopen_fails", {value: true});
    assert.equal((await rig.run(c.install())).ok, false);
    assert.deepEqual([c.state.link, c.state.afterCommit], ["lost", true]);
    const step = RL.nextStep(c.state).text;
    assert.ok(step.includes("Do not switch the scope off."));
    rig.startsFrom(starter, {go: "ERR header"});
    c.pin = JSON.stringify({...JSON.parse(PAGE_PIN), sha256: sha256(image)});
    ok(await rig.run(c.connect()));
    ok(await c.chooseRelease(releaseFile({loader: image})));
    const failed = await rig.run(c.startLoader());
    same(c.state.error, {text: failed.text, now: HALF, todo: step});
    assert.equal(RL.leaveWarning(c.state), "A scope that is switched off now may then not start. Keep it on USB power and leave this page open: " +
      "it checks the bootloader at the next Connect.");
    ok(await rig.run(c.connect()));
    assert.equal(c.state.link, starter.name);
    rig.serial.offered = false;
    assert.equal((await rig.run(c.connect())).ok, false);
    same([c.state.error.now, c.state.error.todo, RL.nextStep(c.state).text], [HALF, step, step]);
  }
});

test("sentences: the card Connect and the progress of the start", () => {
  for (const sentence of ["Press Connect and choose the scope in the list of the browser.",
    "Original firmware",
    "Sending the loader to the scope: ${p.done} of ${p.total} lines.",
    "Reading the link to the ADC for report.txt. This takes about ${p.seconds} seconds.",
    "The page waits until the loader runs on the scope."]) assert.equal(html.split(sentence).length, 2, sentence);
});

// ---- the loader started on a scope with the original firmware V8.8.2 (StockPort of ramloader_page_rig.mjs)

// A page whose pin names `image`, connected to a scope on the original firmware; `opts` as StockPort (idn, failAfter).
async function stockPage(opts = {}, image = makeImage()) {
  const rig = await newUnit(), lines = new Set(), waits = [], stock = rig.startsFromStock(opts);
  const c = controllerOn(rig, {pin: JSON.stringify({...JSON.parse(PAGE_PIN), sha256: sha256(image)}),
    onChange: ({progress}) => { if (progress && progress.what === "loader") lines.add(`${progress.done} of ${progress.total}`);
      if (progress && progress.what === "loader-wait") waits.push(rig.clock.now()); }});
  ok(await rig.run(c.connect()));
  assert.deepEqual([c.state.link, RL.nextStep(c.state).text], ["original", ORIGINAL_NEXT]);
  same(stock.sent.splice(0), [IDN()]);                           // Connect asked for the version and sent nothing else
  return {rig, c, stock, image, lines};
}

test("start original: the loader is streamed and says HELLO; the packets equal stock_v8_8_2.launch, one transfer each", async () => {
  const {rig, c, stock, image, lines} = await stockPage();
  rig.serial.known = true;                                       // the user chose the loader's port at an earlier visit
  ok(await c.chooseRelease(releaseFile({loader: image})));
  ok(await rig.run(c.startLoader()));
  const reference = [];                                          // what stock_v8_8_2.launch sends in Node for the same image
  await ReowonStockStream.launch({send: async (b) => reference.push(Uint8Array.from(b)), receive: async () => STOCK_IDN_REPLY}, image);
  same(stock.sent[0], IDN());                                    // P2: the shared identify, before any packet
  same(stock.sent.slice(1), reference);                          // then launch's packets, one transfer each
  assert.deepEqual([c.state.link, c.state.unit.chipId], ["connected", RL.hex8(c.session.hello.chipId)]);
  assert.ok(lines.size > 0);                                     // the progress line is the one of the other two starts
  blockedWith(await c.startLoader(), "The loader runs already.");
});

test("start original: the page's held writer never commits *IDN? and fails, the per-send transport answers", async () => {
  const {rig} = await stockPage(), stock = rig.serial.console;
  const held = new RL.WebSerialTransport(rig.clock);             // the page's persistent transport: one writer held, never closed
  held.attach(stock.readable.getReader(), stock.writable.getWriter());
  await raises(RL.Failure, () => rig.run(RLStock.identifyStock(held)), "did not answer *IDN?");
  await held.detach();
  await rig.run(RLStock.identifyStock(StockWebTransport(stock, rig.clock)));   // a writer per send, closed: the firmware answers
});

const ONLY = "The loader starts only from V8.8.2";
const GUIDE = " The file: V8.8.2 update for the HDS307S (https://en.owon.com.cn/download.html). " +
  "1. Connect the charger. A power loss during the update can leave a scope that needs a repair with a debug probe. " +
  "2. On the scope: System key, F4, USB: MSC. A drive appears on the PC. 3. Copy the file to the drive as Scope.upp. " +
  "4. On the scope: System key, System, 1/2, Upgrade. 5. After the update, connect again.";
const OLDER = (version) => `The scope runs the original firmware ${version}. ${ONLY}: update the scope to it first.`;
const NOT_YET = (why) => `Re:OWON cannot be installed on this scope yet: ${why}. Please open an issue at ` +
  "https://github.com/Re-OWON/firmware/issues with the model, the version and a photo of the circuit board.";
const UNKNOWN = (reply) => `The scope answered *IDN? with ${JSON.stringify(reply.replace(",1,", ",(serial number removed),"))}, which is not an original firmware this installer can launch; nothing was sent.`;

test("start original: every *IDN? answer is one case with its sentence, and the launch module comes only for the version of its model", withoutImage(async () => {
  for (const [reply, kind, text] of [
    ["OWON,HDS307S,1,V8.8.2", "start", null],
    ["OWON,HDS307S,1,V8.5.0", "older", OLDER("V8.5.0") + GUIDE],
    ["OWON,HDS307S,1,V8.8.1", "older", OLDER("V8.8.1") + GUIDE],
    ["OWON,HDS307S,1,V8.7.9", "older", OLDER("V8.7.9") + GUIDE],
    ["OWON,HDS307S,1,V8.10.0", "noWay", NOT_YET("we do not know its original firmware V8.10.0, which is newer than the V8.8.2 the loader is made for, and OWON's update does not go back")],
    ["OWON,HDS242,1,V8.5.0", "older", `${OLDER("V8.5.0")}${GUIDE.replace("HDS307S", "HDS242")}`],
    ["OWON,HDS2102S,1,V3.0.1", "noWay", NOT_YET("it runs the original firmware V3.0.1, and OWON's update does not lead from there to V4.7.1, the only version the loader starts from")],
    ["OWON,HDS2102S,1,V4.6.0", "older", `${OLDER("V4.6.0")}${GUIDE.replace("HDS307S", "HDS2102S")}`.replaceAll("V8.8.2", "V4.7.1")],
    ["OWON,HDS2202S,1,V2.0.0", "older", `${OLDER("V2.0.0")}${GUIDE.replace("HDS307S", "HDS2202S")}`.replaceAll("V8.8.2", "V2.5.1")],
    ["OWON,HO52,1,V8.8.2", "otherModel", "The scope answers as HO52. Re:OWON is only for the HDS307S, HDS272S, HDS272, HDS242S, HDS242, HDS2102S, HDS2102, HDS310S, HDS2202S, HDS2202, HDS3202S."],
    ...RLStock.MODELS.map(({model, version}) => [`OWON,${model},1,${version}`, "start", null]),
    ["OWON,HDS307S,1,Re:OWON-0.1", "unknown", UNKNOWN("OWON,HDS307S,1,Re:OWON-0.1")],
    ["", "silent", "The scope did not answer *IDN? within 1.5 s; it may not be the original firmware, and nothing was sent."]]) {
    const sent = [], transport = {send: async (b) => sent.push(b), receive: async () => new TextEncoder().encode(reply)};
    assert.equal(RLStock.classifyIdn(reply).kind, kind, reply);
    if (text === null) assert.equal((await RLStock.identifyStock(transport)).stream, ReowonStockStream);
    else assert.equal((await raises(RL.Failure, () => RLStock.identifyStock(transport))).message, text);
    const untried = kind === "start" && !RLStock.classifyIdn(reply).row.tried;
    same(sent, untried ? [IDN(), new TextEncoder().encode(":MODel?")] : [IDN()]);
  }
}));

test("start original: connect on V8.5.0 names the version at once and keeps Start closed; only *IDN? was sent", async () => {
  const rig = await newUnit(), stock = rig.startsFromStock({idn: new TextEncoder().encode("OWON,HDS307S,1,V8.5.0")}), c = controllerOn(rig);
  ok(await rig.run(c.connect()));
  same(RL.nextStep(c.state), {id: "update", text: OLDER("V8.5.0")});
  ok(await c.chooseRelease(releaseFile()));
  blockedWith(await c.startLoader(), "Not possible with the firmware on this scope.");
  assert.equal(RL.nextStep(c.state).id, "update", "a release file that the page loads changes nothing");
  same(stock.sent, [IDN()]);
});

test("start original: a file is named as OWON's update or as another one, and nothing is sent", async () => {
  const {core, good, other, foreign} = owonCore(Uint8Array.from({length: 500}, (_, i) => i * 7));
  const rig = await newUnit(), stock = rig.startsFromStock({idn: new TextEncoder().encode("OWON,HDS307S,1,V8.5.0")}), c = controllerOn(rig, {}, core);
  ok(await rig.run(c.connect()));
  const WRONG = "This is not OWON's V8.8.2 update for the HDS307S: do not copy it to the scope.";
  for (const [bytes, text] of [[good, "This is OWON's V8.8.2 update for the HDS307S."], [other, WRONG], [foreign, WRONG], [new Uint8Array(9), WRONG]]) {
    ok(await c.checkUpdate(fileOf("Scope.upp", bytes)));
    same(c.state.update, {name: "Scope.upp", text});
  }
  same(stock.sent, [IDN()]);
});

test("start original: a stream that stops part way shows the switch-off sentence, nothing was written", async () => {
  const {rig, c, image} = await stockPage({failAfter: 3});
  rig.serial.known = true;
  ok(await c.chooseRelease(releaseFile({loader: image})));
  assert.equal((await rig.run(c.startLoader())).ok, false);
  assert.ok(c.state.error.text.includes("stopped taking the loader stream"), c.state.error.text);
  assert.deepEqual([c.state.error.now, c.state.error.todo],
    ["Nothing was written to the flash.", "Switch the scope off and on again, then press Connect and start the loader again."]);
  assert.deepEqual([c.state.link, c.port], ["none", null]);
});

test("start original: a loader port the browser does not list asks for a second Connect, then connects", async () => {
  const {rig, c, image} = await stockPage();
  ok(await c.chooseRelease(releaseFile({loader: image})));
  ok(await rig.run(c.startLoader()));                            // known stays false: the loader's port is not listed
  assert.deepEqual([c.state.link, RL.nextStep(c.state).text], ["started", CHOOSE_AGAIN]);
  ok(await rig.run(c.connect()));
  assert.equal(c.state.link, "connected");
});

// ---- a scope whose board has no Re:OWON image yet, and report.txt with the answers of the original firmware
const NO_IMAGE = "There is no Re:OWON image for the board of the HDS2202S yet, so nothing is written to the scope. Take a backup: report.txt comes with it.";
const SAVED = "The backup is saved. Nothing was written to the scope: switch it off and on, it then starts the original firmware. " +
  "You can send us report.txt: see INSTALL.md.";
const SERIAL = "12345678";

// The page behind the start from the original firmware and the second Connect.
async function startedAgain(rig, opts, image = makeImage()) {
  rig.startsFromStock(opts);
  const c = controllerOn(rig, {pin: JSON.stringify({...JSON.parse(PAGE_PIN), sha256: sha256(image)})});
  ok(await rig.run(c.connect()));
  const told = RL.nextStep(c.state).text;
  ok(await c.chooseRelease(releaseFile({loader: image})));
  ok(await rig.run(c.startLoader()));
  assert.equal(c.state.link, "started");
  ok(await rig.run(c.connect()));
  return {c, told};
}
const linesOf = (bytes) => { const text = new TextDecoder().decode(bytes); assert.ok(!text.includes(SERIAL), text); return text.split("\n"); };

for (const [bootloader, crc] of [["the bootloader of the LVDS boards", RLRestore.ORIGINAL.codeCrcs[1]], ["a bootloader that the loader does not know", 0x0BADB007]]) {
test(`start original: a scope whose board has no image yet, with ${bootloader}, is told to take a backup, gets report.txt and is switched off; nothing is written`, withoutImage(async () => {
  const rig = await originalUnit(otherBoardOf("HDS2202S", "HDS2202S_LS"), crc), before = await unit.query("bytes", {area: "internal", offset: 0, length: 0x80000});
  const {c, told} = await startedAgain(rig, {idn: new TextEncoder().encode(`OWON,HDS2202S,${SERIAL},V2.5.1`), tag: "HDS2202S_LS"});
  assert.ok(told.includes(NO_IMAGE), told);
  same([RL.nextStep(c.state), RL.nextHeading(c.state), RL.nextControl(c.state)], [{id: "backup", text: NO_IMAGE}, "Next step", "backupFolder"]);
  assert.equal(RL.neverInstalls(c.state), true);
  assert.equal(c.state.message, null, "no word of a first install");
  blockedWith(await c.install(), NO_IMAGE);
  assert.equal((await c.restoreOriginal()).blocked, true);
  const dir = new MemDir();
  ok(await rig.run(c.backupFolder(dir)));
  same(RL.nextStep(c.state), {id: "noImage", text: SAVED});
  blockedWith(await c.install(), "There is no Re:OWON image for the board of this scope yet.");
  same(linesOf(dir.files.get("report.txt")).slice(1, 6), [`*IDN?: OWON,HDS2202S,(serial number removed),V2.5.1`, ":MODel?: HDS2202S_LS", "Version: V2.5.1",
    "Model tag: HDS2202S_LS", "Model text: HDS2202S"]);
  assert.equal(await unit.query("bytes", {area: "internal", offset: 0, length: 0x80000}), before);
  await c.closePort();
  const again = controllerOn(rig);                               // the page loaded again while the loader runs
  ok(await rig.run(again.connect()));
  same(RL.nextStep(again.state), {id: "backup", text: NO_IMAGE});
}));
}

test("start original: the downloads of the backup end with report.txt; the serial number is in no line of it", async () => {
  const rig = await originalUnit(), {c} = await startedAgain(rig, {idn: new TextEncoder().encode(`OWON,HDS307S,${SERIAL},V8.8.2`)});
  ok(await rig.run(c.backupDownload()));
  same(c.downloads.map(([name]) => name).slice(-2), ["manifest.json", "report.txt"]);
  same(linesOf(c.downloads.at(-1)[1]).slice(1, 5), ["*IDN?: OWON,HDS307S,(serial number removed),V8.8.2", ":MODel?: not asked in this run", "Version: V8.8.2",
    "Model tag: HDS272SE_1"]);
});

test("start original: a release file whose loader is not the page's keeps Start closed", async () => {
  const {c} = await stockPage();
  const refused = await c.chooseRelease(releaseFile({loader: makeImage(332)}));
  assert.deepEqual([refused.ok, refused.text, c.state.release], [false, RL.WRONG_LOADER_FILE, null]);
  blockedWith(await c.startLoader(), "Choose the release file first");
  assert.equal(c.state.link, "original");
});
