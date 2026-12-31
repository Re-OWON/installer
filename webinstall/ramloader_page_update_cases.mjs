// Cases of the page tests: the starter of the release as the last way to the loader (rl_page_update.js), behind "Start the loader" and OWON's own
// update. The scope on the original firmware is the StockPort of ramloader_page_rig.mjs, the loader the engine. Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import RLStock from "../common/rl_stock.js";
import {test, same, ok, blockedWith, newUnit, originalUnit, controllerOn, loaderPackageOf, releaseBytes, releaseServer, MemDir, NAMES, NAMES_0_1_2} from "./ramloader_page_harness.mjs";
import {drawnPage} from "./ramloader_page_draw_cases.mjs";

const HDS307S_MODELS = ["HDS307S", "HDS272S", "HDS272", "HDS242S", "HDS242"];
const OTHERS = {hds2102_ls: ["HDS2102S", "HDS2102", "HDS310S"], hds2202_ls: ["HDS2202S", "HDS2202", "HDS3202S"]};
const upp = (model) => new TextEncoder().encode(`the update file for the ${model}`);
const UPDATES = Object.fromEntries(HDS307S_MODELS.map((model) => [model, ["hds307s", upp(model)]]));
const idn = (model, version) => ({idn: new TextEncoder().encode(`OWON,${model},1,${version}`)});
const SILENT = {idn: new Uint8Array(0)};

// The page from the web on a scope with the original firmware, connected. `updates`: the starters of the release, `names`: how it calls them.
async function stockPage(opts, {rig, updates = UPDATES, names} = {}) {
  rig ??= await newUnit();
  const stock = rig.startsFromStock(opts), c = controllerOn(rig), server = releaseServer({hds307s: releaseBytes()}, updates, names);
  ok(await c.loadRelease(server.get));
  ok(await rig.run(c.connect()));
  assert.equal(c.state.link, "original");
  return {rig, c, stock, server};
}
const offered = ({state}) => [RL.ownUpdate.offered(state), RL.allowedActions(state).saveUpdate];
const failedStart = async (page) => { assert.equal((await page.rig.run(page.c.startLoader())).ok, false); return page; };
const saved = (c) => c.downloads.map(([name, bytes]) => [name, new TextDecoder().decode(bytes)]);

// The fault: the owner of an older version gets no file, or one that his scope does not take, or a page that does not find the loader after it.
test("own update: from an older firmware the file of the model is saved as Scope.upp, and Connect finds the loader after the update", async () => {
  const {rig, c, stock, server} = await stockPage(idn("HDS272S", "V8.5.0"), {rig: await originalUnit(loaderPackageOf("HDS272S"))});
  assert.equal(RL.nextStep(c.state).id, "update", "OWON's own update is the next step");
  same(offered(c), [true, true]);
  ok(await c.saveUpdate());
  same(saved(c), [["Scope.upp", "the update file for the HDS272S"]]);
  same([c.state.message, server.asked.at(-1), stock.sent.length], ["The update file for the HDS272S is saved as Scope.upp.", "/firmware/reowon-hds307s-starter_hds272s-1.2.3-012345678.upp", 1]);
  rig.serial.console = null;                                     // the update is done: the scope runs the loader
  ok(await rig.run(c.connect()));
  same([c.state.link, c.state.stock, ...offered(c), RL.nextStep(c.state).id], ["connected", null, false, false, "backup"]);
  ok(await rig.run(c.backupFolder(new MemDir())));
  assert.equal(c.state.backup, "proven");
  const old = await stockPage(idn("HDS272S", "V8.5.0"), {names: NAMES_0_1_2});
  ok(await old.c.saveUpdate());
  same([saved(old.c), old.server.asked.at(-1)], [saved(c), "/firmware/Scope-HDS272S.upp"]);
});

// The fault: the way without a backup stands beside the one with it, or is missing where that one failed.
test("own update: on V8.8.2 it is offered only once a start failed, and Start the loader stays the next step", async () => {
  const page = await stockPage({...idn("HDS307S", "V8.8.2"), failAfter: 3}), {rig, c} = page;
  same([RL.nextStep(c.state).id, ...offered(c)], ["startLoader", false, false]);
  blockedWith(await c.saveUpdate(), "Not possible with the firmware on this scope.");
  await failedStart(page);
  same([c.state.error.todo, ...offered(c)], ["Switch the scope off and on again, then press Connect and start the loader again.", true, true]);
  ok(await c.saveUpdate());
  same(saved(c), [["Scope.upp", "the update file for the HDS307S"]]);
  rig.startsFromStock(idn("HDS307S", "V8.8.2"));
  ok(await rig.run(c.connect()));
  same([RL.nextStep(c.state).id, ...offered(c)], ["startLoader", true, true]);
  rig.serial.known = true;
  ok(await rig.run(c.startLoader()));
  same([c.state.link, ...offered(c)], ["connected", false, false]);
});

test("own update: a loader that was sent but whose port never comes is a start that failed", async () => {
  const {rig, c} = await stockPage(idn("HDS307S", "V8.8.2"));
  ok(await rig.run(c.startLoader()));
  same([c.state.link, ...offered(c)], ["started", false, false]);
  rig.serial.offered = false;
  assert.equal((await rig.run(c.connect())).ok, false);
  same(offered(c), [true, true]);
});

test("own update: the owner picks the model of a scope that does not name it, and the page keeps it for the next Connect", async () => {
  const {rig, c} = await failedStart(await stockPage(SILENT));
  same(offered(c), [true, false]);
  blockedWith(await c.saveUpdate(), "Choose the model of your scope first.");
  ok(c.pickModel("HDS242"));
  rig.startsFromStock(SILENT);
  ok(await rig.run(c.connect()));
  ok(await c.saveUpdate());
  same(saved(c), [["Scope.upp", "the update file for the HDS242"]]);
});

// The fault: a scope whose loader never ran on its board loses its original firmware.
test("own update: not for another board, not from a release without such files, not for a version that OWON's update does not lead from", async () => {
  for (const [board, models] of Object.entries(OTHERS)) {
    const updates = {...UPDATES, ...Object.fromEntries(models.map((model) => [model, [board, upp(model)]]))};
    for (const model of models) {
      const {version} = RLStock.MODELS.find((row) => row.model === model), older = `${version.slice(0, -1)}0`;
      const {c} = await stockPage(idn(model, older), {updates});
      same([RL.nextStep(c.state).id, c.state.web.models, ...offered(c)], ["update", HDS307S_MODELS, false, false]);
      same(offered((await failedStart(await stockPage({...idn(model, version), failAfter: 3}, {updates}))).c), [false, false]);
    }
  }
  same(offered((await stockPage(idn("HDS307S", "V8.5.0"), {updates: null})).c), [false, false]);
  same(offered((await failedStart(await stockPage(SILENT, {updates: null}))).c), [false, false]);
  same(offered((await stockPage(idn("HDS307S", "V8.10.0"))).c), [false, false]);
});

// The fault: a damaged file reaches the scope, whose updater has erased the original app by then.
test("own update: a file with a wrong SHA-256, a short one and one that does not come are not saved", async () => {
  const {c, server} = await stockPage(idn("HDS307S", "V8.5.0")), name = NAMES.starter("hds307s", "HDS307S"), good = server.files[name];
  const changed = Uint8Array.from(good);
  changed[5] ^= 1;
  for (const [bytes, words] of [[changed, "is damaged or not complete"], [good.subarray(0, 9), "is damaged or not complete"], [null, "could not be loaded from the web"]]) {
    server.files[name] = bytes;
    const failed = await c.saveUpdate();
    assert.ok(!failed.ok && !failed.blocked && failed.text.includes(words), failed.text);
    same([c.downloads, c.state.message, c.state.link], [[], null, "original"]);
  }
  server.files[name] = good;
  ok(await c.saveUpdate());
  assert.equal(c.downloads.length, 1);
});

test("drawing: our update file stands behind Start the loader; its steps are drawn once, its models only for a scope that names none", async () => {
  const page = drawnPage(), all = page.app.all(), node = (id) => all.find((one) => one.attrs["data-id"] === id);
  const start = all.findIndex((one) => one.tag === "button" && one.textContent === "Start the loader");
  assert.ok(all.indexOf(node("update")) < start && start < all.indexOf(node("ownUpdate")));
  const shown = ({c}) => { page.draw(c.state); return ["update", "ownUpdate", "ownAbove", "ownSteps", "ownModel"].filter((id) => !node(id).hidden); };
  same(shown(await stockPage(idn("HDS307S", "V8.5.0"))), ["update", "ownUpdate", "ownAbove"]);
  same(shown(await failedStart(await stockPage({...idn("HDS307S", "V8.8.2"), failAfter: 3}))), ["ownUpdate", "ownSteps"]);
  same(shown(await failedStart(await stockPage(SILENT))), ["ownUpdate", "ownSteps", "ownModel"]);
  same(node("ownModel").all().filter(({tag}) => tag === "option").map(({attrs}) => attrs.value), ["", ...HDS307S_MODELS]);
  page.draw((await stockPage(idn("HDS307S", "V8.8.2"))).c.state);
  assert.equal(node("ownUpdate").hidden, true);
});
