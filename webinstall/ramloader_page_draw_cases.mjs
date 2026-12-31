// Cases of the page tests: what the script of install.html draws, on a small stand-in for the elements it makes: its choosers, the one filled
// control and the texts beside it, for states that the Controller made. Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import RLStart from "../common/rl_start.js";
import {test, same, ok, html, newUnit, originalUnit, controllerOn, fileOf, owonCore, loaderPackageOf, releaseFile, releaseBytes, RELEASE, RELEASE_WORDS, PAGE_PIN, RELEASE_PIN, releaseServer, MemDir} from "./ramloader_page_harness.mjs";

// ---- the page's own script on elements that keep only what it sets and asks
class Element {
  constructor(tag) { Object.assign(this, {tag, attrs: {}, dataset: {}, kids: [], parentElement: null, hidden: false, style: {}}); }
  get classList() { return {toggle() {}}; }
  get firstElementChild() { return this.kids.find((kid) => kid instanceof Element); }
  get textContent() { return this.kids.map((kid) => (kid instanceof Element ? kid.textContent : kid)).join(""); }
  set textContent(value) { this.kids = [value]; }
  setAttribute(name, value) {
    this.attrs[name] = value;
    if (["id", "type"].includes(name)) this[name] = value;
    if (name === "hidden") this.hidden = true;
  }
  removeAttribute(name) { delete this.attrs[name]; }
  addEventListener() {}
  append(...kids) { for (const kid of kids) this.put(kid, this.kids.length); }
  replaceChildren(...kids) { this.kids = []; this.append(...kids); }
  after(node) { this.parentElement.put(node, this.parentElement.kids.indexOf(this) + 1); }
  put(kid, at) { if (kid instanceof Element) kid.parentElement = this; this.kids.splice(at, 0, kid); }
  all() { return this.kids.filter((kid) => kid instanceof Element).flatMap((kid) => [kid, ...kid.all()]); }
  querySelector(selector) { const id = /^\[data-id="(.*)"\]$/.exec(selector)[1]; return this.all().find((node) => node.attrs["data-id"] === id); }
  within(id) { for (let node = this; node; node = node.parentElement) if (node.id === id) return true; return false; }
}

// `web`: {protocol, fetch}, how the page was opened and what its server answers.
export function drawnPage(web = {protocol: "file:"}) {
  const app = new Element("div"), script = /<script>([\s\S]*)<\/script>/.exec(html)[1].replace(PAGE_PIN, () => RELEASE_PIN);
  const page = new Function("RL", "document", "window", "navigator", `${script}\nreturn RLPage;`)(RL,
    {createElement: (tag) => new Element(tag), getElementById: () => app}, {addEventListener() {}, showDirectoryPicker() {}, location: {protocol: web.protocol}, fetch: web.fetch}, {serial: {}});
  const named = (node) => node.id || node.textContent;
  return {app, draw: page.draw, text: (id) => app.querySelector(`[data-id="${id}"]`).textContent,
    // what is filled after the state is drawn: [the controls, the cards]
    filled(state) {
      page.draw(state);
      const next = app.all().filter((node) => node.dataset.next === "true"), cards = next.filter((node) => node.tag === "section");
      const controls = next.filter((node) => node.tag !== "section");
      for (const control of controls) assert.ok(cards.length === 1 && control.within(cards[0].id), `${named(control)} stands on the card that is marked`);
      return [controls.map(named), cards.map(named)];
    }};
}

const CONNECT = [["Connect"], ["card-connect"]], CHOOSER = [["file-release"], ["card-connect"]], START = [["Start the loader"], ["card-connect"]];
const BACKUP = [["Back up into a folder…"], ["card-backup"]], CONFIRM = [["confirm-boot"], ["card-install"]], INSTALL = [["Install"], ["card-install"]];

test("drawing: outside the backups and the rows drive and FPGA slot B the page has the release file and the check of OWON's update", () => {
  const {app} = drawnPage(), choosers = {};
  for (const node of app.all()) if (node.type === "file") (choosers[app.all().find((n) => n.tag === "section" && node.within(n.id)).id] ??= []).push(node.id);
  same(choosers, {"card-connect": ["file-update", "file-release"], "card-backup": ["backup-files"], "card-install": ["file-drive", "file-fpga_b"], "card-restore": ["original-files", "file-owon"], "card-rescue": ["file-rescue"]});
});

test("drawing: the way back names what a power cut in its two short moments leaves, once and before the box of its risk", () => {
  const text = drawnPage().app.textContent, tick = "I understand that the scope may not start again if this step is interrupted.";
  const parts = text.split("In two short moments of that write a power cut leaves a scope that does not start at all; it then needs the opened case and a debug probe.");
  assert.equal(parts.length, 2);
  assert.ok(parts[0].includes("Back to the original firmware") && parts[1].startsWith(tick), parts[1].slice(0, 100));
});

test("drawing: card 4 has the field for OWON's update file only for a backup without an original app, and shows the chosen file", async () => {
  const {core, good} = owonCore(new Uint8Array(500)), field = (page) => page.app.querySelector('[data-id="owonFile"]').hidden;
  for (const needed of [false, true]) {
    const rig = await originalUnit(needed ? loaderPackageOf("HDS307S") : undefined), c = controllerOn(rig, {}, core), page = drawnPage(), backup = new MemDir();
    ok(await rig.run(c.connect()));
    ok(await rig.run(c.backupFolder(backup)));
    ok(await rig.run(c.chooseOriginalFolder(backup)));
    same([page.filled(c.state), field(page)], [[[needed ? "file-owon" : "confirm-restore"], ["card-restore"]], !needed]);
    if (!needed) continue;
    assert.ok(page.text("owonLink").endsWith("OWON's file: the V8.8.2 update for the model of this scope."), page.text("owonLink"));
    ok(await c.chooseOwonFile(fileOf("Scope.upp", good)));
    same([page.filled(c.state), page.text("owonName")], [[["confirm-restore"], ["card-restore"]], "Scope.upp"]);
    ok(c.removeOriginal());
    page.draw(c.state);
    same([field(page), page.text("owonName")], [true, ""]);
  }
});

// The fault: the owner of another model is told to choose the release file, under a heading that promises a next step.
test("drawing: on another model the heading says Stopped, no card is marked, and the card Install asks for no release file", async () => {
  const stock = await newUnit(), page = drawnPage(), seen = (c) => {
    const filled = page.filled(c.state);
    return [filled, page.text("nextHeading"), page.app.querySelector('[data-id="release"]').hidden];
  };
  stock.startsFromStock({idn: new TextEncoder().encode("OWON,HO52,1,V8.8.2")});
  const c = controllerOn(stock);
  same(seen(c), [CONNECT, "Next step", false]);
  ok(await stock.run(c.connect()));
  same(seen(c), [[[], []], "Stopped", true]);
  const rig = await originalUnit(loaderPackageOf("HDS2202S")), behind = controllerOn(rig);
  ok(await rig.run(behind.connect()));
  ok(await rig.run(behind.backupFolder(new MemDir())));
  same(seen(behind), [[[], []], "Stopped", true]);
});

test("drawing: with the original firmware connected, and on every step to Install, the one filled control is the one that NEXT STEP names", async () => {
  const rig = await newUnit(), c = controllerOn(rig), page = drawnPage();
  const step = (filled, words) => {
    same(page.filled(c.state), filled);
    assert.ok(page.text("next").includes(words), page.text("next"));
  };
  rig.startsFromStock();
  step(CONNECT, "then press Connect.");
  ok(await rig.run(c.connect()));
  assert.equal(c.state.link, "original");
  step(CHOOSER, "Choose the release file for your model, then press Start the loader.");
  ok(await c.chooseRelease(releaseFile()));
  step(START, "Press Start the loader.");
  ok(await rig.run(c.startLoader()));
  assert.equal(c.state.link, "started");
  step(CONNECT, "Press Connect once more");
  ok(await rig.run(c.connect()));
  step(BACKUP, "Take a backup of the scope");
  ok(await rig.run(c.backupFolder(new MemDir())));
  step(CONFIRM, "Confirm the risk of writing the bootloader");
  ok(c.setBootConfirmed(true));
  step(INSTALL, "Press Install");
});

test("drawing: the page loaded again behind the start of the loader asks for the release file on the card Connect, the card Install says that it is missing", async () => {
  const rig = await newUnit(), first = controllerOn(rig), page = drawnPage();
  rig.startsFrom(RLStart.STARTERS.app); rig.serial.known = true;
  ok(await rig.run(first.connect()));
  ok(await first.chooseRelease(releaseFile()));
  ok(await rig.run(first.startLoader()));
  assert.equal(first.state.link, "connected");
  await rig.run(first.closePort());                                          // the browser closes the port with the page
  const c = controllerOn(rig);
  ok(await rig.run(c.connect()));
  assert.deepEqual([c.state.link, c.state.release], ["connected", null]);
  same(page.filled(c.state), BACKUP);
  ok(await rig.run(c.backupFolder(new MemDir())));
  same(page.filled(c.state), CHOOSER);
  const NO_RELEASE = `No release file is chosen: choose ${RELEASE_WORDS.hds307s} in step 1.`;
  assert.deepEqual([page.text("next"), page.text("release"), RL.blockedBy(c.state, "install")], [`Choose ${RELEASE_WORDS.hds307s} in step 1.`, NO_RELEASE, NO_RELEASE]);
  ok(await c.chooseRelease(releaseFile()));
  same(page.filled(c.state), CONFIRM);
  assert.equal(page.text("release"), `Release file: ${RELEASE}.`);
  ok(c.setBootConfirmed(true));
  ok(await rig.run(c.install()));
  assert.equal(RL.nextStep(c.state).id, "done");
});

test("drawing: the page from the web loads the release for its loader and says that the file follows, the page from the disk asks no server", async () => {
  const server = releaseServer({hds307s: releaseBytes()});
  const fromDisk = drawnPage({protocol: "file:", fetch: server.get}), fromWeb = drawnPage({protocol: "https:", fetch: server.get});
  const shown = (page) => [page.app.all().find((node) => node.id === "file-release").hidden, page.text("release")];
  for (let turn = 0; turn < 1000 && !shown(fromWeb)[1].startsWith("Release 1"); turn++) await new Promise(setImmediate);
  same(shown(fromWeb), [false, "Release 1.2.3+0123456789 is loaded from the web. After the backup the page takes the file for your scope by itself."]);
  same(shown(fromDisk), [false, "No release file is chosen: choose the release file for your model in step 1."]);
  same(server.asked, ["/firmware/manifest.json", `/firmware/${RELEASE}`]);
});
