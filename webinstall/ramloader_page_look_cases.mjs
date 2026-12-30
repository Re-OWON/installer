// Cases of the page tests: what the user sees: the colours, the buttons that are on, the leave warning, the next step, the sentences.
// Run by ramloader_page_test.mjs.
import assert from "node:assert/strict";
import RL from "./rl_page_state.js";
import {plain, test, same, NO_FIRMWARE, REST_LEFT, unit, html} from "./ramloader_page_harness.mjs";

// ---- the colours of the page: every text colour on every background it is drawn on, at least 4.5:1 (WCAG AA), light and dark
function luminance(hexColor) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hexColor.slice(i, i + 2), 16) / 255).map((c) => c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a, b) => { const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
const colourVars = (block) => Object.fromEntries([...block.matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)].map((m) => [m[1], m[2]]));

test("colours: every text colour on every background it is drawn on has a contrast of at least 4.5:1, light and dark", () => {
  const css = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  const light = colourVars(/:root \{([^}]*)\}/.exec(css)[1]);
  const dark = colourVars(/@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}/.exec(css)[1]);
  const names = Object.keys(light);
  assert.ok(names.length >= 12 && JSON.stringify(Object.keys(dark)) === JSON.stringify(names), "both schemes define the same variables");
  const PAIRS = [["text", "bg"], ["text", "card"], ["muted", "bg"], ["muted", "card"], ["text", "accent-soft"], ["muted", "accent-soft"],
    ["accent-text", "card"], ["accent-text", "bg"], ["accent-text", "accent-soft"], ["on-accent", "accent"], ["on-danger", "danger"], ["danger", "card"],
    ["danger", "danger-soft"], ["text", "danger-soft"], ["muted", "danger-soft"], ["on-off", "off"]];
  for (const [scheme, vars] of [["light", light], ["dark", dark]]) {
    for (const [fg, bg] of PAIRS) {
      assert.ok(vars[fg] && vars[bg], `${scheme}: --${fg} or --${bg} is not defined`);
      assert.ok(contrast(vars[fg], vars[bg]) >= 4.5, `${scheme}: --${fg} ${vars[fg]} on --${bg} ${vars[bg]} is ${contrast(vars[fg], vars[bg]).toFixed(2)}:1`);
    }
  }
  assert.ok(Math.abs(contrast("#000000", "#ffffff") - 21) < 1e-9 && Math.abs(contrast("#777777", "#ffffff") - 4.48) < 0.01, "the ratio is the WCAG formula");
});

// ---- what the page allows (gates, allowedActions, blockedBy, leaveWarning, nextStep: pure functions of the state)
const baseState = (patch = {}) => ({serialSupported: true, folderSupported: true, link: "none", busy: null, afterCommit: false, connectFailed: false, backup: "none",
  unfreeze: false, bootConfirmed: false, files: {}, release: null, web: null, board: null, unit: null, status: null, progress: null, message: null, error: null, written: [],
  unwritten: null, ended: null, fileProblem: null, flash: null,
  restore: {original: null, confirmed: false, begun: false, bootBegun: false}, ...patch});
const FILE = {name: "x.bin", length: 100};
const ready = (patch = {}) => baseState({link: "connected", backup: "proven", ...patch});

test("allowed actions: no write before a proven backup, in every state of the backup", () => {
  const files = {app: FILE};
  assert.equal(RL.allowedActions(ready({files})).install, true);
  for (const backup of ["none", "saved", "stale"]) {
    const s = ready({files, backup});
    assert.equal(RL.allowedActions(s).install, false, backup);
    assert.equal(RL.blockedBy(s, "install"), RL.BACKUP_SENTENCE[backup]);
    plain(RL.blockedBy(s, "install"));
  }
  assert.equal(RL.allowedActions(ready({files, link: "lost", backup: "none"})).install, false);
  assert.ok(RL.blockedBy(ready({files, link: "lost"}), "install").includes("link to the scope is lost"));
  assert.ok(RL.blockedBy(ready({link: "none"}), "install").includes("not connected"));
  assert.equal(RL.blockedBy(ready(), "install"), "No release file is chosen: choose the release file for your model in step 1.");
});

test("allowed actions: no bootloader write without its confirmation; slot B only with its switch", () => {
  const boot = ready({files: {boot: FILE}});
  assert.equal(RL.allowedActions(boot).install, false);
  assert.ok(RL.blockedBy(boot, "install").includes("risk of writing the bootloader"));
  assert.equal(RL.allowedActions({...boot, bootConfirmed: true}).install, true);
  assert.equal(RL.allowedActions({...boot, bootConfirmed: true, backup: "stale"}).install, false);
  assert.equal(RL.allowedActions({...boot, bootConfirmed: true, files: {}}).install, false);
  const slotB = ready({files: {fpga_b: FILE}});
  assert.equal(RL.allowedActions(slotB).install, false);
  assert.equal(RL.blockedBy(slotB, "install"), "FPGA slot B is the frozen fallback: a file of its own is written only when its switch is on.");
  assert.equal(RL.allowedActions(ready({files: {fpga_b: {...FILE, release: true}}})).install, true);
  assert.equal(RL.allowedActions({...slotB, unfreeze: true}).install, true);
  const problem = ready({files: {app: FILE}, fileProblem: "The file is no good."});
  assert.equal(RL.blockedBy(problem, "install"), "The file is no good.");
  for (const s of [boot, slotB, problem, baseState(), ready({files: {app: FILE}})]) {
    for (const action of Object.keys(RL.gates(s))) {
      const why = RL.blockedBy(s, action);
      assert.equal(why === null, RL.allowedActions(s)[action], action);
      if (why !== null) plain(why);
    }
  }
  assert.throws(() => RL.blockedBy(baseState(), "format"), /no such action/);
});

test("allowed actions: connecting, the folder and a running step", () => {
  assert.equal(RL.allowedActions(baseState()).connect, true);
  assert.equal(RL.allowedActions(baseState({link: "lost"})).connect, true);
  assert.equal(RL.allowedActions(ready()).connect, false);
  assert.equal(RL.blockedBy(baseState({serialSupported: false}), "connect"), RL.NO_SERIAL);
  const noFolder = ready({folderSupported: false});
  assert.equal(RL.allowedActions(noFolder).backupFolder, false);
  assert.equal(RL.allowedActions(noFolder).backupDownload, true);
  assert.equal(RL.allowedActions(noFolder).loadFolder, false);
  const busy = ready({busy: "install", files: {app: FILE}});
  for (const [action, allowed] of Object.entries(RL.allowedActions(busy))) assert.equal(allowed, false, `${action} while a step runs`);
  assert.equal(RL.blockedBy(busy, "install"), "Another step is still running: wait until it has finished.");
  assert.equal(RL.allowedActions(baseState()).chooseFile, true);
  assert.equal(RL.allowedActions(baseState()).backupFolder, false);
});

const BOOT_CUT = "A scope that is switched off now may then not start. Keep it on USB power and leave this page open: it checks the bootloader at the " +
  "next Connect.";

test("leave warning: a write, the bootloader write and the time after COMMIT; nothing else", () => {
  assert.equal(RL.leaveWarning(baseState()), null);
  assert.equal(RL.leaveWarning(ready({busy: "backupFolder"})), null);
  assert.ok(plain(RL.leaveWarning(ready({busy: "install", files: {app: FILE}}))).includes("unfinished"));
  assert.ok(plain(RL.leaveWarning(ready({busy: "install", files: {app: FILE, boot: FILE}}))).includes("bootloader"));
  assert.equal(plain(RL.leaveWarning(ready({afterCommit: true, link: "lost"}))), BOOT_CUT);
  assert.ok(plain(RL.leaveWarning(ready({afterCommit: true, link: "connected"}))).includes("unable to start"));
  assert.equal(plain(RL.leaveWarning(ready({unwritten: "app"}))), NO_FIRMWARE);
  assert.equal(RL.leaveWarning(ready({busy: "install", files: {app: FILE}, unwritten: "app"})),
    "A write is running: leaving now, or unplugging the scope, leaves an area of the flash unfinished.");
  assert.equal(RL.leaveWarning(ready({busy: "install", written: [{area: "boot"}]})), null, "all is written, only the restart is awaited");
  assert.equal(RL.leaveWarning(ready({unwritten: "rest", files: {drive: FILE}})), null);
});

test("leave warning: its heading keeps the scope on exactly where the sentence does not say that it may be switched off", () => {
  const KEEP = "Do not unplug the scope and do not close this page.", OFF = "The firmware on the scope is not complete.",
    STAY_ON = "Do not switch the scope off.", SILENT = "The loader does not answer.", silent = {afterCommit: true, link: "lost", connectFailed: true};
  const flash = (boot, sentence) => ({fpga_a: "original", app: "none", boot, sentence}), begun = {original: null, confirmed: false, begun: true, bootBegun: false}, inBoot = {...begun, bootBegun: true};
  for (const [patch, heading] of [[{unwritten: "app"}, OFF], [{unwritten: "app", busy: "install", files: {app: FILE}}, KEEP], [{unwritten: "app", afterCommit: true}, KEEP],
    [{busy: "restore"}, KEEP], [{restore: begun, flash: null}, OFF], [{restore: inBoot, flash: null}, STAY_ON], [{restore: inBoot, flash: null, link: "lost", connectFailed: true}, SILENT], [{restore: begun, flash: null, afterCommit: true}, KEEP],
    [{restore: begun, flash: null, busy: "connect"}, OFF], [{restore: inBoot, flash: null, busy: "connect"}, STAY_ON], [{afterCommit: true, link: "lost"}, STAY_ON], [{afterCommit: true, link: "lost", busy: "connect"}, STAY_ON],
    [{afterCommit: true, link: "lost", busy: "install", files: {boot: FILE}}, KEEP],
    [silent, SILENT], [{...silent, busy: "connect"}, SILENT], [{...silent, restore: begun}, SILENT], [{...silent, link: "app"}, STAY_ON],
    [{...silent, link: "connected"}, KEEP], [{...silent, busy: "install", files: {boot: FILE}}, KEEP],
    [{restore: begun, flash: flash("ours", "the scope may be switched off")}, OFF],
    [{unwritten: "app", busy: "backupFolder"}, OFF], [{restore: begun, flash: flash("ours", "the scope may be switched off"), busy: "backupFolder"}, OFF],
    [{restore: begun, flash: flash("ours", "the scope may be switched off"), busy: "install", files: {app: FILE}}, KEEP],
    [{restore: begun, flash: flash("ours", "the scope may be switched off"), afterCommit: true}, KEEP],
    [{flash: flash("none", "do not switch the scope off"), busy: "install", files: {app: FILE}}, KEEP],
    [{restore: begun, flash: flash("none", "do not switch the scope off")}, KEEP], [{flash: flash("none", "do not switch the scope off")}, KEEP]]) {
    const s = ready(patch);
    assert.ok(RL.leaveWarning(s));
    assert.equal(RL.leaveHeading(s), heading, JSON.stringify(patch));
    assert.equal(RL.leaveWarning(s).includes("may be switched off"), heading === OFF, JSON.stringify(patch));
  }
});

test("next step: one plain sentence for every state of the page, in the order of the work", () => {
  const next = (patch) => RL.nextStep(baseState(patch));
  assert.equal(next({serialSupported: false}).id, "unsupported");
  assert.equal(next({busy: "install", link: "connected"}).id, "wait");
  assert.equal(next({afterCommit: true, busy: "install", link: "connected"}).id, "wait");
  assert.equal(next({afterCommit: true, link: "lost"}).id, "connect");
  assert.ok(next({afterCommit: true, link: "lost"}).text.includes("do not switch the scope off") || next({afterCommit: true, link: "lost"}).text.includes("Do not switch the scope off"));
  const begun = {original: null, confirmed: false, begun: true};
  same(next({afterCommit: true, link: "lost", restore: begun}), next({afterCommit: true, link: "lost"}));
  assert.ok(next({link: "lost", restore: begun, flash: null}).text.startsWith("The way back is not finished"));
  assert.equal(next({}).id, "connect");
  assert.ok(next({link: "lost"}).text.includes("link to the scope is lost"));
  const on = {link: "connected"};
  assert.equal(next({...on}).id, "backup");
  assert.equal(next({...on, backup: "saved"}).id, "loadFiles");
  assert.equal(next({...on, backup: "stale"}).id, "backup");
  assert.equal(next({...on, backup: "proven"}).id, "chooseFiles");
  assert.equal(next({...on, backup: "proven", files: {fpga_b: FILE}}).id, "switch");
  assert.equal(next({...on, backup: "proven", files: {app: FILE}, fileProblem: "Bad file."}).id, "fixFiles");
  assert.equal(next({...on, backup: "proven", files: {app: FILE}}).id, "install");
  assert.equal(next({...on, backup: "proven", files: {boot: FILE}}).id, "confirmBoot");
  assert.equal(next({...on, backup: "proven", files: {boot: FILE}, bootConfirmed: true}).id, "install");
  assert.equal(next({...on, backup: "stale", written: [{area: "app"}], ended: "Installed."}).id, "done");
  assert.equal(next({backup: "stale", written: [{area: "boot"}], ended: "Installed."}).id, "done");
  assert.equal(next({...on, unit: {layout: "unknown"}, backup: "proven", files: {app: FILE}}).id, "unknown");
  assert.equal(next({...on, backup: "proven", files: {boot: FILE}, fileProblem: "Bad file."}).id, "fixFiles");
  assert.equal(next({...on, backup: "stale", unwritten: "app", files: {app: FILE}}).text, REST_LEFT);
  same(next({...on, backup: "proven", unwritten: "app", files: {drive: FILE}}),
    {id: "chooseFiles", text: "The scope has no complete firmware: choose the release file for your model in step 1."});
  for (const s of [{}, {link: "lost"}, on, {...on, backup: "saved"}, {...on, backup: "proven", files: {boot: FILE}}]) plain(next(s).text);
});

test("next step: after an unfinished bootloader write every link state says do not switch off", () => {
  for (const link of ["lost", "app", "rescue", "started", "connected"]) {
    assert.match(plain(RL.nextStep(baseState({afterCommit: true, link})).text), /do not switch the scope off/i, link);
  }
  for (const link of ["app", "rescue", "started"]) assert.doesNotMatch(RL.nextStep(baseState({link})).text, /switch the scope off/i, link);
});

test("next step: after a refusal for the battery the scope is charged first; an owed bootloader write keeps its warning in front", () => {
  const low = (patch) => plain(RL.nextStep(ready({batteryLow: true, files: {app: FILE}, ...patch})).text);
  const charge = "The battery was too low to write flash: leave the scope connected until it is charged.";
  assert.equal(low({}), `${charge} Then press Install again.`);
  assert.equal(RL.allowedActions(ready({batteryLow: true, files: {app: FILE}})).install, true);
  assert.equal(low({files: {boot: FILE}}), `${charge} Confirm the risk of writing the bootloader, then press Install again.`);
  assert.equal(low({backup: "stale"}), `${charge} Take a new backup into another folder, then press Install again.`);
  const chosen = {original: {name: "before"}, confirmed: false, begun: false};
  assert.equal(low({backup: "stale", restore: chosen}), `${charge} Take a new backup into another folder, then press Write the original firmware.`);
  assert.equal(low({backup: "stale", restore: chosen, files: {drive: FILE}}), `${charge} Take a new backup into another folder, then press Install again.`);
  const owed = low({afterCommit: true, files: {boot: FILE}, bootConfirmed: true});
  assert.equal(owed, `The bootloader on the scope is not the file's, it may be half written: do not switch the scope off. ${charge} Then press Install again.`);
  assert.doesNotMatch(low({link: "lost"}), /battery/, "a lost link is told alone");
  assert.doesNotMatch(low({link: "lost", restore: {...chosen, begun: true}}), /battery/, "also while a way back is not finished");
  assert.doesNotMatch(low({unit: {layout: "unknown"}}), /battery/, "nothing can be installed on that unit");
});

test("unfinished: the areas of the loader, and what the page knows after the loader restarted", () => {
  const text = (unfinished, patch = {}) => RL.unfinishedText(ready({unit: {unfinished}, ...patch}));
  assert.equal(text([]), "nothing");
  assert.equal(text(["fpga_a"]), RL.AREA_LABEL.fpga_a);
  assert.equal(text([], {unwritten: "app"}), RL.AREA_LABEL.app);
  assert.equal(text(["app"], {unwritten: "app"}), RL.AREA_LABEL.app, "named once");
  assert.equal(text([], {unwritten: "rest"}), "nothing");
  assert.equal(text([], {afterCommit: true}), RL.AREA_LABEL.boot);
  assert.equal(text(null), "not read", "the list of the loader did not come");
  assert.equal(text(null, {afterCommit: true, unwritten: "app"}), "the bootloader, the app; the other areas were not read");
  assert.ok(html.includes('set(text("unfinished", c), RL.unfinishedText(s));'));
});

test("battery: the row shows volts, and no value when the last reading did not come", () => {
  const volts = new Function(`${/const volts = .*;/.exec(html)[0]} return volts;`)();
  assert.deepEqual([volts(3000), volts(4004), volts(null)], ["3.00 V", "4.00 V", "not read"]);
  assert.ok(html.includes('set(text("battery", c), volts(s.unit.batteryMv));'));
});

test("single files: the files of the closed Single files are named in one line, those of the other rows are not", () => {
  const file = (name) => ({name, length: 100});
  const line = (files, release = null) => RL.singleFilesLine(ready({files, release}));
  for (const s of [line({}), line({boot: file("boot.bin")}), line({app: file("R.UPP"), fpga_b: {...file("R.UPP"), release: true}, fpga_a: file("R.UPP")}, file("R.UPP"))]) assert.equal(s, null);
  assert.equal(plain(line({fpga_b: file("b.bin"), drive: file("drive.bin"), app: file("R.UPP")})), "Install writes these single files: the drive (drive.bin), FPGA slot B (b.bin).");
  assert.equal(line({app: file("R.UPP"), drive: file("drive.bin")}, file("R.UPP")), "Install writes these single files: the drive (drive.bin).");
  // the page draws it right behind the details, where its style hides it while they are open
  assert.match(html, /areaRow\("fpga_b", .*\[slotBSwitch\]\)\)\),\n +el\("p", \{class: "small when-closed", "data-id": "singleFiles"\}\),/);
  assert.ok(html.includes("details[open] + .when-closed { display: none; }"));
  assert.match(html, /const single = RL\.singleFilesLine\(s\);\n +set\(text\("singleFiles", card\), single \|\| ""\); show\(text\("singleFiles", card\), !!single\);/);
});

// ---- the sentences of the page itself
test("sentences: the title, the lead and the card Install", () => {
  for (const sentence of ["<title>Re:OWON installer</title>", "<h1>Re:OWON installer</h1>",
    "Install or update the Re:OWON firmware on the scope, over the USB cable. This page runs on your computer and sends nothing anywhere.",
    "Install writes the bootloader, the app and both FPGA slots of the release file in one go and reads them back. A bootloader that the scope has already is not written again.",
    "The bootloader starts everything else. If the cable or the battery fails while it is written, the scope may not start again.",
    "I understand that the scope may not start again if this step is interrupted."]) assert.equal(html.split(sentence).length, 2, sentence);
});
