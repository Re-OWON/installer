// The states of install.html for the screenshots of its drawing: each state is made by the page's own Controller over the fake port and
// the engine of the loader (ramloader_page_rig.mjs, the helpers of the page test), written as JSON, then drawn by the page's own RLPage.draw
// in a per-shot copy of the HTML (a script appended to the copy, the core loaded from the files beside this one; the page itself has no test
// branch). Headless Chrome takes the pictures and every console message of level error fails the run. Run by ramloader_page_shots.py, which
// gives the arguments: HTML path, oracle JSON path, path of ramloader-host, a directory for its chip files, output directory, scratch
// directory, Chrome path, then the names of the states to draw (none: every state; an unknown name draws nothing and fails). Opens no serial port.
import {spawnSync} from "node:child_process";
import {readFileSync, writeFileSync, mkdirSync} from "node:fs";
import {join} from "node:path";
import RL from "./rl_page_state.js";
import RLSession from "../common/rl_session.js";
import RLStart from "../common/rl_start.js";
import {makeImage} from "../common/rl_start_fake.mjs";
import {blob, makeHarness, appBlob, bootBlob, fpgaBlob, fileOf, releasePin, loaderPackageOf, tagField, setOriginalImage, LAST_STEP_PAGE, loaderForAnApp, madeUpOriginalApp, owonFiles,
  UNKNOWN_BOOTLOADER} from "./ramloader_page_rig.mjs";

const [htmlPath, oraclePath, program, chipDir, outDir, scratch, chrome, ...only] = process.argv.slice(2);
const source = readFileSync(htmlPath, "utf8"), PIN = /^const LOADER_PIN = '(.*)';$/m.exec(source)[1];
const html = source.replaceAll('<script src="', `<script src="${new URL(".", import.meta.url)}`);
const ORACLE = JSON.parse(readFileSync(oraclePath, "utf8"));
const {releaseFile: release, releaseBytes, releaseServer, originalUnit, unit, MemDir, newUnit} = makeHarness({RL, ORACLE, program, dir: chipDir});
const PIECE = RL.WIRE.PIECE_BYTES;
const RELEASE_PIN = releasePin(PIN);

// ---------------------------------------------------------------- the states, each from a fresh unit
const snapshot = (s) => JSON.parse(JSON.stringify(s));

async function page(onState = () => {}, rig = null) {
  rig ||= await newUnit();
  const c = new RL.Controller({serial: rig.serial, clock: rig.clock, folderSupported: true, download() {}, date: () => "2026-12-26T00:00:00+00:00", pin: RELEASE_PIN,
    onChange: (s) => onState(s)});
  const ok = async (promise) => { const r = await rig.run(promise); if (!r.ok) throw new Error(`step failed: ${r.text}`); };
  return {rig, c, ok};
}
const proven = async (extra) => { const p = await page(extra); await p.ok(p.c.connect()); await p.ok(p.c.backupFolder(new MemDir())); return p; };

// The release file of the pictures: parts large enough that a write shows its progress.
const releaseFile = (parts) => release({boot: bootBlob(12000, 6), app: appBlob(30000, 3), fpga_a: fpgaBlob(150000, 4), ...parts});

// A scope whose app runs, connected, with the release file chosen.
async function starterPage(onState) {
  const rig = await newUnit();
  rig.startsFrom(RLStart.STARTERS.app);
  const p = await page(onState, rig);
  await p.ok(p.c.connect());
  await p.ok(p.c.chooseRelease(releaseFile()));
  return p;
}

// A scope on the original firmware (USB id 5345:1234; V8.8.2, or the answer `idn` to *IDN?), connected: no loader runs yet.
async function stockPage(idn) {
  const rig = await newUnit();
  rig.startsFromStock(idn && {idn: new TextEncoder().encode(idn)});
  const p = await page(undefined, rig);
  await p.ok(p.c.connect());
  return p;
}

// The page from the web on a scope with the original firmware (`opts` as StockPort), connected; the release has a Scope-<model>.upp for each model of the board.
async function webStockPage(opts) {
  const rig = await newUnit(), models = ["HDS307S", "HDS272S", "HDS272", "HDS242S", "HDS242"];
  rig.startsFromStock(opts);
  const p = await page(undefined, rig);
  await p.ok(p.c.loadRelease(releaseServer({parallel: releaseBytes()}, Object.fromEntries(models.map((model) => [model, ["parallel", blob(300, 7)]]))).get));
  await p.ok(p.c.connect());
  return p;
}
// The same page after a start of the loader that failed.
async function failedStartPage(opts) {
  const p = await webStockPage(opts);
  if ((await p.rig.run(p.c.startLoader())).ok) throw new Error("the start was meant to fail");
  return p.c.state;
}

// A scope with the original firmware (`change` as in originalUnit), its backup proven, the release file chosen and the risk confirmed.
async function firstInstallPage(onState, folder = new MemDir(), change = undefined) {
  const p = await page(onState, await originalUnit(change));
  await p.ok(p.c.connect()); await p.ok(p.c.backupFolder(folder));
  await p.ok(p.c.chooseRelease(releaseFile()));
  p.c.setBootConfirmed(true);
  return p;
}

// For originalUnit: a scope with this model tag, version and original FPGA image.
const scopeOf = (tag, version, crc) => (internal, fpga) => {
  internal.set(tagField(tag), RLSession.TAG_AT);
  internal.set(tagField(version), RLSession.VERSION_AT);
  setOriginalImage(RL, fpga, crc);
};
// The backup of such a scope is proven and no release file is chosen: the page names the one of its board.
async function backupOf(...scope) {
  const p = await page(undefined, await originalUnit(scopeOf(...scope)));
  await p.ok(p.c.connect()); await p.ok(p.c.backupFolder(new MemDir()));
  return p.c.state;
}

// The first install, cut in the app behind the bootloader.
async function cutBehindTheBootloader() {
  const p = await firstInstallPage();
  await unit.fault("cut_in_write", {offset: 0});
  await unit.fault("reopen_fails", {value: true});
  if ((await p.rig.run(p.c.install())).ok || p.c.state.unwritten !== "app") throw new Error("the install was meant to stop behind the bootloader");
  return p;
}

// The way back of a scope the page installed: the loader started again from the app, a new backup proven, the original one chosen and the risk
// confirmed. `change` as in originalUnit.
async function wayBackPage(onState, change) {
  const original = Object.assign(new MemDir(), {name: "scope-before-reowon"});
  const p = await firstInstallPage(onState, original, change), {c, rig, ok} = p;
  await ok(c.install());
  await unit.call({op: "restart"});
  rig.serial.replug(); rig.startsFrom(RLStart.STARTERS.app);
  await ok(c.connect());
  await ok(c.chooseRelease(releaseFile()));
  await ok(c.startLoader());
  await ok(c.backupFolder(new MemDir()));
  await ok(c.chooseOriginalFolder(original));
  c.setRestoreConfirmed(true);
  return p;
}

// The way back, its link lost in the write of `area` behind the piece at `offset`.
async function wayBackCutIn(area, offset) {
  let cutSet = false;
  const p = await wayBackPage((s) => {
    const at = s.busy === "restore" && s.progress;
    if (cutSet || !at || at.what !== "check" || at.area !== area || at.done !== at.total) return;
    cutSet = true; unit.fault("cut_in_write", {offset}); unit.fault("reopen_fails", {value: true});
  });
  if ((await p.rig.run(p.c.restoreOriginal())).ok || !p.c.state.restore.begun) throw new Error(`the way back was meant to stop in ${area}`);
  return p;
}

// A scope whose program is the loader itself behind an unknown bootloader, connected; `ready`: its backup proven and OWON's file chosen.
async function rescuePage(ready, onState) {
  const p = await page(onState, await originalUnit(loaderForAnApp(program), UNKNOWN_BOOTLOADER));
  await p.ok(p.c.connect());
  if (!ready) return p;
  await p.ok(p.c.backupFolder(new MemDir()));
  await p.ok(p.c.chooseRescueFile(fileOf("Scope.upp", owonFiles(madeUpOriginalApp(RL)).good)));
  return p;
}
// The same scope on the page loaded again.
async function rescuePageAgain({rig}) {
  rig.serial.replug();
  const p = await page(undefined, rig);
  await p.ok(p.c.connect());
  return p.c.state;
}
// The first state of the write of the original app that `wanted` takes.
async function rescueWriting(wanted) {
  let shown = null;
  const p = await rescuePage(true, (s) => { if (!shown && s.busy === "rescue" && s.progress && s.progress.what === "write" && wanted(s.progress)) shown = snapshot(s); });
  await p.ok(p.c.rescue());
  return shown;
}

const BUILDERS = {
  "1_first_view": async () => (await page()).c.state,
  "2_connected_no_backup": async () => { const p = await page(); await p.ok(p.c.connect()); return p.c.state; },
  "3_backup_proven": async () => (await proven()).c.state,
  "other_board": async () => (await firstInstallPage(undefined, undefined, scopeOf("HDS2202_LS", "V2.5.1", 0x1A8279E0))).c.state,
  "backup_of_hds307s": () => backupOf("HDS272SE_1", "V8.8.2", 0x62732C27),
  "backup_of_hds2102s": () => backupOf("HDS2102S_LS", "V4.7.1", 0x6B9C037A),
  "backup_of_hds2202s": () => backupOf("HDS2202S_LS", "V2.5.1", 0x1A8279E0),
  "4_writing": async () => {
    let shown = null;
    const p = await proven((s) => { if (!shown && s.busy === "install" && s.progress && s.progress.what === "write" && s.progress.done >= 0.45 * s.progress.total) shown = snapshot(s); });
    await p.ok(p.c.chooseRelease(releaseFile()));
    p.c.setBootConfirmed(true);
    await p.ok(p.c.install());
    return shown;
  },
  "5_link_lost_in_write": async () => {
    const p = await proven();
    await p.ok(p.c.chooseRelease(releaseFile()));
    p.c.setBootConfirmed(true);
    await unit.fault("cut_in_write", {offset: 70 * PIECE});
    await unit.fault("reopen_fails", {value: true});
    const r = await p.rig.run(p.c.install());
    if (r.ok) throw new Error("the write was meant to lose its link");
    return p.c.state;
  },
  "6_bootloader_confirmation": async () => {
    const p = await proven();
    await p.ok(p.c.chooseRelease(releaseFile()));
    return p.c.state;
  },
  "7_after_an_error": async () => {
    const p = await proven();
    await p.ok(p.c.chooseRelease(releaseFile()));
    p.c.setBootConfirmed(true);
    await unit.call({op: "unit", set: {battery_mv: 3000}});
    const r = await p.rig.run(p.c.install());
    if (r.ok) throw new Error("the write was meant to be refused for the battery");
    return p.c.state;
  },
  "9_installed_with_the_bootloader": async () => {
    const p = await proven();
    await p.ok(p.c.chooseRelease(releaseFile()));
    p.c.setBootConfirmed(true);
    await p.ok(p.c.install());
    return p.c.state;
  },
  "10_loader_needed": async () => {
    const rig = await newUnit();
    rig.startsFrom(RLStart.STARTERS.app);
    const p = await page(undefined, rig);
    await p.ok(p.c.connect());
    return p.c.state;
  },
  "11_waiting_for_the_loader": async () => {
    let shown = null;
    const p = await starterPage((s) => { if (!shown && s.progress && s.progress.what === "loader-wait") shown = snapshot(s); });
    await p.ok(p.c.startLoader());
    return shown;
  },
  "12_second_click": async () => { const p = await starterPage(); await p.ok(p.c.startLoader()); return p.c.state; },
  "13_original_found": async () => { const p = await page(undefined, await originalUnit()); await p.ok(p.c.connect()); return p.c.state; },
  "original_older": async () => { const p = await stockPage("OWON,HDS307S,1,V8.5.0"); await p.ok(p.c.checkUpdate(fileOf("Scope.upp", new Uint8Array(300)))); return p.c.state; },
  "own_update_older": async () => (await webStockPage({idn: new TextEncoder().encode("OWON,HDS307S,1,V8.5.0")})).c.state,
  "own_update_failed_start": () => failedStartPage({failAfter: 3}),
  "own_update_model_not_named": () => failedStartPage({idn: new Uint8Array(0)}),
  "original_newer": async () => (await stockPage("OWON,HDS307S,1,V9.0.0")).c.state,
  "original_without_a_way": async () => (await stockPage("OWON,HDS2102S,1,V3.0.1")).c.state,
  "24_stock_firmware_connected": async () => (await stockPage()).c.state,
  "27_file_chosen": async () => { const p = await stockPage(); await p.ok(p.c.chooseRelease(releaseFile())); return p.c.state; },
  "28_file_refused": async () => {
    const p = await stockPage();
    if ((await p.rig.run(p.c.chooseRelease(releaseFile({loader: makeImage(332)})))).ok) throw new Error("the file was meant to be refused");
    return p.c.state;
  },
  "14_first_install_ready": async () => (await firstInstallPage()).c.state,
  "32_display_not_tested": async () => {
    const p = await page(undefined, await originalUnit((internal) => internal.set([0, 1], RL.DISPLAY_AT.type1)));
    await p.ok(p.c.connect()); await p.ok(p.c.backupFolder(new MemDir())); await p.ok(p.c.chooseRelease(releaseFile()));
    return p.c.state;
  },
  "original_image_not_known": async () => (await firstInstallPage(undefined, undefined, (_, fpga) => { fpga[5000] ^= 1; })).c.state,
  "15_writing_bootloader": async () => {
    let shown = null;
    const p = await firstInstallPage((s) => { if (!shown && s.progress && s.progress.what === "commit") shown = snapshot(s); });
    await p.ok(p.c.install());
    return shown;
  },
  "16_after_bootloader_failed": async () => (await cutBehindTheBootloader()).c.state,
  "17_after_bootloader_failed_connected": async () => {
    const p = await cutBehindTheBootloader();
    await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false});
    await p.ok(p.c.connect());
    return p.c.state;
  },
  "29_bootloader_cut_at_its_confirmation": async () => {
    const p = await firstInstallPage();
    await unit.call({op: "model", set: {hang_after_commit: true}});
    if ((await p.rig.run(p.c.install())).ok || !p.c.state.afterCommit || p.c.state.link !== "lost") throw new Error("the install was meant to stop at the confirmation");
    return p.c.state;
  },
  "30_no_answer_after_the_cut": async () => {
    const p = await firstInstallPage();
    await unit.call({op: "model", set: {hang_after_commit: true}});
    await p.rig.run(p.c.install()); await p.rig.run(p.c.connect());
    if (!p.c.state.connectFailed || p.c.state.link !== "lost") throw new Error("the Connect was meant to get no answer");
    return p.c.state;
  },
  "18_unknown_flash": async () => {
    const p = await page(undefined, await originalUnit((internal) => { internal[0x4000] ^= 1; }));
    await p.ok(p.c.connect());
    return p.c.state;
  },
  "19_original_ready": async () => (await wayBackPage()).c.state,
  "original_needs_owons_file": async () => (await wayBackPage(undefined, loaderPackageOf("HDS307S"))).c.state,
  "loader_on_another_model": async () => {
    const p = await page(undefined, await originalUnit(loaderPackageOf("HDS272S")));
    await p.ok(p.c.connect()); await p.ok(p.c.backupFolder(new MemDir()));
    return p.c.state;
  },
  "20_original_running": async () => {
    let shown = null;
    const p = await wayBackPage((s) => {
      if (!shown && s.busy === "restore" && s.progress && s.progress.what === "write" && s.progress.done >= 0.45 * s.progress.total) shown = snapshot(s);
    });
    await p.ok(p.c.restoreOriginal());
    return shown;
  },
  "21_original_written": async () => { const p = await wayBackPage(); await p.ok(p.c.restoreOriginal()); return p.c.state; },
  "22_original_cut_in_slot_a": async () => (await wayBackCutIn("fpga_a", 0x12000)).c.state,
  "23_original_cut_in_bootloader": async () => (await wayBackCutIn("boot", 0x2000)).c.state,
  "31_original_no_answer_after_the_cut": async () => {
    const p = await wayBackCutIn("boot", 0x2000);
    await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false}); await unit.fault("cut_at_request_of", {kind: "HELLO"});
    await p.rig.run(p.c.connect());
    if (!p.c.state.connectFailed || p.c.state.link !== "lost") throw new Error("the Connect was meant to get no answer");
    return p.c.state;
  },
  "25_installed_without_an_app": async () => {
    const {rig} = await cutBehindTheBootloader();
    await unit.fault("no_hook"); await unit.fault("reopen_fails", {value: false});
    const p = await page(undefined, rig);         // the page loaded again: it asks for no app before it writes
    await p.ok(p.c.connect());
    await p.ok(p.c.backupFolder(new MemDir()));
    await p.ok(p.c.chooseFile("drive", fileOf("drive.bin", blob(150000, 4))));
    await p.ok(p.c.install());
    if (p.c.state.unwritten !== "app") throw new Error("the app was meant to be missing");
    return p.c.state;
  },
  "26_installed_not_restarted": async () => {
    const p = await proven();
    await p.ok(p.c.chooseFile("drive", fileOf("drive.bin", blob(150000, 4))));
    await unit.fault("reply_lost_of", {kind: "STATUS"});
    await p.ok(p.c.install());
    if (p.c.state.link !== "lost") throw new Error("the scope was meant not to restart");
    return p.c.state;
  },
  "rescue_connected": async () => (await rescuePage(false)).c.state,
  "rescue_ready": async () => (await rescuePage(true)).c.state,
  "rescue_writing": () => rescueWriting(({done, total}) => done >= 0.45 * total),
  "rescue_last_piece": () => rescueWriting(({done, total}) => done < total && total - done <= PIECE),
  "rescue_last_step_stopped": async () => {
    const p = await rescuePage(true);
    await unit.call({op: "unit", set: {page_fault: LAST_STEP_PAGE}});
    if ((await p.rig.run(p.c.rescue())).ok) throw new Error("the write was meant to stop in its last step");
    return rescuePageAgain(p);
  },
  "rescue_done": async () => { const p = await rescuePage(true); await p.ok(p.c.rescue()); return p.c.state; },
  "rescue_whole": async () => { const p = await rescuePage(true); await p.ok(p.c.rescue()); return rescuePageAgain(p); },
};
const unknown = only.filter((name) => !(name in BUILDERS));
if (unknown.length) { console.error(`no such state: ${unknown.join(", ")}; the states: ${Object.keys(BUILDERS).join(" ")}`); process.exit(1); }

// ---------------------------------------------------------------- Chrome
// Headless Chrome keeps a layout width of at least 500 px in --dump-dom, so the height of a page at 400 px is measured in an iframe of that
// width. The value of preferredColorScheme that gives the dark scheme is read from the page itself (matchMedia), not assumed.
const FLAGS = ["--headless=new", "--no-sandbox", "--disable-gpu", "--hide-scrollbars", "--enable-logging=stderr", "--v=0", "--allow-file-access-from-files"];

// Runs Chrome; a console message of level error or an uncaught error fails the run.
function chromeCall(args) {
  const r = spawnSync(chrome, [...FLAGS, ...args], {encoding: "utf8", timeout: 60000, maxBuffer: 1 << 26});
  if (r.status !== 0) throw new Error(`chrome: ${r.status} ${r.stderr.slice(-300)}`);
  const errors = r.stderr.split("\n").filter((l) => /CONSOLE/.test(l) && /(ERROR|Uncaught)/i.test(l));
  if (errors.length) throw new Error(`console error: ${errors.join(" | ")}`);
  return r.stdout;
}

const DARK_QUERY = "matchMedia('(prefers-color-scheme: dark)').matches";
const measure = (width, target) => `<iframe id="f" src="file://${target}" style="width:${width}px;height:1000px;border:0"></iframe><script>
  document.getElementById("f").onload = () => { const w = document.getElementById("f").contentWindow;
    document.title = JSON.stringify({h: Math.ceil(w.document.documentElement.scrollHeight), w: w.document.documentElement.scrollWidth, dark: w.${DARK_QUERY}}); };</script>`;
const unquote = (out) => JSON.parse(/<title>(.*?)<\/title>/.exec(out)[1].replace(/&quot;/g, '"'));

function shoot(name, state, width, dark) {
  const tag = `${name}_${width}_${dark ? "dark" : "light"}`, page = join(scratch, `${tag}.html`), meter = join(scratch, `${tag}_measure.html`);
  writeFileSync(page, html.replace("</body>", `<script>RLPage.draw(${JSON.stringify(state)});</script></body>`));
  writeFileSync(meter, measure(width, page));
  const scheme = `--blink-settings=preferredColorScheme=${dark ? DARK : 1 - DARK}`;
  const info = unquote(chromeCall([scheme, "--virtual-time-budget=3000", `--window-size=${width},1000`, "--dump-dom", `file://${meter}`]));
  if (info.dark !== dark) throw new Error(`${name}: the colour scheme asked for is not the one the page got`);
  if (info.w > width) throw new Error(`${name}: the page is ${info.w} px wide at ${width} px, it scrolls sideways`);
  const png = join(outDir, `${tag}.png`);
  chromeCall([scheme, `--window-size=${width},${info.h}`, `--screenshot=${png}`, `file://${page}`]);
  return png;
}

mkdirSync(outDir, {recursive: true});
mkdirSync(scratch, {recursive: true});
let DARK = 0;                                   // the Blink value of the dark scheme; found below
for (const v of [0, 1]) {
  const probe = join(scratch, `probe${v}.html`);
  writeFileSync(probe, `<script>document.title = JSON.stringify({dark: ${DARK_QUERY}});</script>`);
  if (unquote(chromeCall([`--blink-settings=preferredColorScheme=${v}`, "--dump-dom", `file://${probe}`])).dark) DARK = v;
}
const written = [];
for (const name of only.length ? only : Object.keys(BUILDERS)) {
  const state = await BUILDERS[name]();
  if (!state) throw new Error(`${name}: the state did not come up`);
  for (const [width, dark] of [[1400, false], [400, false], [1400, true], [400, true]]) written.push(shoot(name, state, width, dark));
  writeFileSync(join(scratch, `${name}.json`), JSON.stringify(state, null, 1));
}
console.log(written.join("\n"));
await unit.close();
