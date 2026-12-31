/* Installs a release on a scope through the real page (install.html) in a Chrome of its own, without a hand on the PC.

     node webinstall/web_install.mjs SITE RELEASE PORT --dry|--live [--out DIR]

   SITE: the output of site_make.py. RELEASE: the directory with manifest.json and the update files, served as /firmware/. PORT: the serial
   port of the scope (/dev/serial/by-id/...): only its USB numbers are read, the page opens it. --dry ends once the page names the program on
   the scope: nothing is started or written. --live goes to the end of the install. DIR must not exist (default: a new directory in the
   temporary one); it takes the profile of Chrome and the backup files of the scope.
   Prints one line a step with the text of the page, last VERDICT web_install PASS|FAIL. Exit 0 = PASS, 1 = FAIL, 2 = wrong usage.
   While the page writes the scope, Chrome is not closed: SIGINT, SIGTERM and SIGHUP wait for the end of the install.

   Web Serial's list of ports takes no answer from a script: the DevTools domain DeviceAccess reports no prompt for it. So the new profile
   holds the permission that a choice in that list leaves, for this scope and this server alone, and requestPort answers with the permitted
   port. Everything else is the page as its users have it. */
import {spawn} from "node:child_process";
import {existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync} from "node:fs";
import {createServer} from "node:http";
import {tmpdir} from "node:os";
import {basename, extname, join, resolve, sep} from "node:path";
import {parseArgs} from "node:util";

const CHROME = "/usr/bin/google-chrome";
const LOADER_USB = {name: "Re:OWON loader", vendor_id: 0x5345, product_id: 0x1236, serial_number: "LOADER"};   // ramloader/src/cdc/descriptors.rs
const POLL_MS = 100, PAGE_LOADS_WITHIN_S = 60, STEP_WITHIN_S = 1800, DOWNLOADS_SETTLE_MS = 1000, CHROME_ENDS_WITHIN_MS = 5000;
const TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json", ".txt": "text/plain; charset=utf-8"};
const sleep = (ms) => new Promise((done) => { setTimeout(done, ms); });
/** A sleep that does not keep the program alive once all else has ended: the limit of a wait. */
const limit = (ms) => new Promise((done) => { setTimeout(done, ms).unref(); });

class StepFailed extends Error {}

// ---------------------------------------------------------------- the server and the browser
/** Serves `site` as / and `release` as /firmware/, as the web server of the page does, to this PC alone. */
async function serve(site, release) {
  const roots = [["/firmware/", resolve(release)], ["/", resolve(site)]];
  const server = createServer((request, response) => {
    let path;
    try { path = decodeURIComponent(new URL(request.url, "http://localhost").pathname); } catch { response.writeHead(400).end(); return; }
    const [prefix, root] = roots.find(([start]) => path.startsWith(start)), file = resolve(root, path.slice(prefix.length));
    if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) { response.writeHead(404).end(); return; }
    response.writeHead(200, {"content-type": TYPES[extname(file)] ?? "application/octet-stream"}).end(readFileSync(file));
  });
  await new Promise((done, failed) => { server.once("error", failed); server.listen(0, "localhost", done); });
  return {origin: `http://localhost:${server.address().port}`, close: () => { server.closeAllConnections(); server.close(); }};
}

/** What Chrome keeps of a serial port that the user has chosen: its USB numbers. A port without a serial number is not kept. */
function permissionFor(path) {
  const tty = basename(realpathSync(path)), usb = join(realpathSync(join("/sys/class/tty", tty, "device")), "..");
  const read = (name) => readFileSync(join(usb, name), "latin1").trim();
  return {name: read("product"), vendor_id: parseInt(read("idVendor"), 16), product_id: parseInt(read("idProduct"), 16), serial_number: read("serial")};
}

function writeProfile(directory, origin, ports) {
  mkdirSync(join(directory, "Default"), {recursive: true});
  const chosen = ports.length ? {serial_chooser_data: {[`${origin},*`]: {setting: {"chosen-objects": ports}}}} : {};
  writeFileSync(join(directory, "Default", "Preferences"), JSON.stringify({profile: {
    content_settings: {exceptions: chosen}, default_content_setting_values: {automatic_downloads: 1}}}));      // the backup is many files
}

// Runs in the page before its scripts: requestPort answers with the one permitted port that is plugged in, or as a list that was closed.
function choosePermittedPort() {
  const {serial} = navigator;
  serial.requestPort = async ({filters}) => {
    const fits = (info) => filters.some((f) => f.usbVendorId === info.usbVendorId && f.usbProductId === info.usbProductId);
    const ports = (await serial.getPorts()).filter((port) => fits(port.getInfo()));
    if (ports.length !== 1) throw new DOMException(`${ports.length} permitted ports are plugged in.`, "NotFoundError");
    return ports[0];
  };
}

/** A Chrome of our own with one page, driven over the DevTools protocol on a pipe. */
class Browser {
  constructor(profile) {
    // detached: a Ctrl-C in the terminal does not reach Chrome while the page writes; the plain password store: no question of the desktop's keyring
    this.child = spawn(CHROME, [`--user-data-dir=${profile}`, "--headless=new", "--remote-debugging-pipe", "--no-first-run", "--no-default-browser-check",
      "--password-store=basic", "--disable-background-timer-throttling", "about:blank"], {detached: true, stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"]});
    this.calls = new Map(); this.listeners = new Map(); this.next = 0; this.gone = false;
    this.ended = new Promise((done) => { this.child.once("close", done); this.child.once("error", done); });
    this.ended.then(() => { this.gone = true; for (const {failed} of this.calls.values()) failed(new StepFailed("Chrome ended")); this.calls.clear(); });
    this.child.stdio[3].on("error", () => {});                    // Chrome ended: told above
    this.child.stdio[4].on("error", () => {});
    let rest = Buffer.alloc(0);
    this.child.stdio[4].on("data", (data) => {
      rest = Buffer.concat([rest, data]);
      for (let end; (end = rest.indexOf(0)) >= 0; rest = rest.subarray(end + 1)) this.take(JSON.parse(rest.subarray(0, end)));
    });
  }

  take({id, method, params, result, error}) {
    if (!id) { this.listeners.get(method)?.(params); return; }
    const call = this.calls.get(id);
    this.calls.delete(id);
    if (error) call.failed(new StepFailed(`${call.method}: ${error.message}`)); else call.done(result);
  }

  on(event, listener) { this.listeners.set(event, listener); }

  call(method, params = {}, sessionId = this.page) {
    if (this.gone) return Promise.reject(new StepFailed("Chrome ended"));
    return new Promise((done, failed) => {
      this.calls.set(++this.next, {method, done, failed});
      this.child.stdio[3].write(`${JSON.stringify({id: this.next, method, params, sessionId})}\0`);
    });
  }

  async openPage() {
    const {targetId} = await this.call("Target.createTarget", {url: "about:blank"});
    this.page = (await this.call("Target.attachToTarget", {targetId, flatten: true})).sessionId;
    await this.call("Page.enable");
  }

  runBeforePage(source) { return this.call("Page.addScriptToEvaluateOnNewDocument", {source}); }

  async goTo(url) {
    const loaded = new Promise((done) => { this.on("Page.loadEventFired", () => done(true)); });
    const {errorText} = await this.call("Page.navigate", {url});
    if (errorText) throw new StepFailed(`${url}: ${errorText}`);
    if (!await Promise.race([loaded, limit(PAGE_LOADS_WITHIN_S * 1000)])) throw new StepFailed(`${url} did not load`);
  }

  /** Runs `code(...args)` in the page as a click of the user would, and gives its result. */
  async run(code, ...args) {
    const {result, exceptionDetails} = await this.call("Runtime.evaluate",
      {expression: `(${code})(...${JSON.stringify(args)})`, userGesture: true, awaitPromise: true, returnByValue: true});
    if (exceptionDetails) throw new StepFailed(`in the page: ${exceptionDetails.exception?.description ?? exceptionDetails.text}`);
    return result.value;
  }

  async close() {
    if (!this.gone) this.call("Browser.close", {}, undefined).catch(() => {});
    await Promise.race([this.ended, limit(CHROME_ENDS_WITHIN_MS)]);
    if (!this.gone) this.child.kill();
  }
}

// ---------------------------------------------------------------- the page
// Runs in the page: what it shows now. `end`: the scope runs the installed firmware, by the sentences of the page itself.
function shown() {
  const visible = (node) => !!node && !node.closest("[hidden]"), words = (id) => document.querySelector(`[data-id="${id}"]`);
  const text = (id) => (visible(words(id)) ? words(id).textContent.trim() : "");
  const next = text("next"), {END_TEXT} = RLPageWords, {ENDS} = RLSession;
  return {
    busy: visible(document.getElementById("progress")), signal: visible(words("signal")), question: visible(words("question")),
    end: [ENDS.RESTARTED, ENDS.RESTARTED_NEW_IMAGE].some((end) => next.includes(END_TEXT[end])),
    error: [text("errorText"), text("errorNow"), text("errorTodo")].filter(Boolean).join(" "),
    lines: [text("link"), next, text("message"), text("display")].filter(Boolean),
  };
}

// Runs in the page: clicks a control as the user does. The reason of the page when it is off, else null.
function click(area, label) {
  const root = document.querySelector(area), fits = (node) => node.textContent.trim() === label;
  const control = label === null ? root : [...root.querySelectorAll("button")].find(fits);
  if (!control) return `the page has no button ${label}`;
  if (control.disabled) return document.getElementById(control.getAttribute("aria-describedby"))?.textContent || "this control is off";
  control.click();
  return null;
}

class Page {
  constructor(browser, say) { this.browser = browser; this.say = say; this.installing = this.stopped = false; }

  /** Waits until the page works on nothing and prints what it shows. An install has no limit here: the page has one for each answer of the scope. */
  async settled(step) {
    const end = Date.now() + STEP_WITHIN_S * 1000;
    for (;;) {
      const now = await this.browser.run(shown);
      if (!now.busy) {
        this.say(step, now.error ? `ERROR ${now.error}` : now.lines.join(" | "));
        if (now.error) throw new StepFailed(`${step}: the page shows an error`);
        return now;
      }
      if (now.signal) await this.press("#progress", "Go on without a signal");
      if (!this.installing && Date.now() > end) throw new StepFailed(`${step}: not done after ${STEP_WITHIN_S} s`);
      await sleep(POLL_MS);
    }
  }

  async press(area, label = null) {
    if (this.stopped) throw new StepFailed("stopped");             // Chrome is being closed: no Install behind a signal
    const refused = await this.browser.run(click, area, label);
    if (refused !== null) throw new StepFailed(`${label ?? area}: ${refused}`);
  }

  async step(name, area, label) { await this.press(area, label); return this.settled(name); }

  can(area, label) {
    return this.browser.run((where, text) => [...document.querySelectorAll(`${where} button`)].some((b) => b.textContent.trim() === text && !b.disabled), area, label);
  }

  async connect() {
    await this.step("connect", "#card-connect", "Connect");
    const loader = await this.can("#card-connect", "Read state");
    if (!loader && !await this.can("#card-connect", "Start the loader")) throw new StepFailed("connect: the page starts no loader on this scope");
    return loader;
  }

  /** The backup by downloads into `directory`: the folder dialog of the system takes no answer from a script. The same files, the same proof. */
  async backUp(directory) {
    const open = new Set();
    let last = 0, broken = null;
    this.browser.on("Browser.downloadWillBegin", ({guid}) => { open.add(guid); last = Date.now(); });
    this.browser.on("Browser.downloadProgress", ({guid, state}) => {
      if (state === "inProgress") return;
      open.delete(guid); last = Date.now();
      if (state !== "completed") broken = state;
    });
    await this.browser.call("Browser.setDownloadBehavior", {behavior: "allow", downloadPath: directory, eventsEnabled: true}, undefined);
    await this.step("back up", "#card-backup", "Download the backup files");
    for (const end = Date.now() + PAGE_LOADS_WITHIN_S * 1000; last === 0 || open.size || Date.now() - last < DOWNLOADS_SETTLE_MS;) {
      if (broken || Date.now() > end) throw new StepFailed(`back up: the downloads did not end (${broken ?? "still open"})`);
      await sleep(POLL_MS);
    }
    await this.browser.call("DOM.enable");
    const {root} = await this.browser.call("DOM.getDocument"), {nodeId} = await this.browser.call("DOM.querySelector", {nodeId: root.nodeId, selector: "#backup-files"});
    await this.browser.call("DOM.setFileInputFiles", {nodeId, files: readdirSync(directory).map((name) => join(directory, name))});
    return this.settled("compare the backup");
  }

  async install() {
    if (await this.browser.run(() => !document.querySelector("#confirm-boot").disabled && !document.querySelector("#confirm-boot").checked)) await this.press("#confirm-boot");
    this.installing = true;
    try { return await this.step("install", "#card-install", "Install"); } finally { this.installing = false; }
  }
}

/** The whole way of the user. `live`: false ends behind Connect. True: the page says that the scope runs the installed firmware (live), or names its program. */
async function drive(page, {live, backup}) {
  await page.settled("open");
  let loader = await page.connect();
  if (!live) return true;
  if (!loader) {
    await page.step("start the loader", "#card-connect", "Start the loader");
    loader = await page.can("#card-connect", "Read state") || await page.connect();
    if (!loader) throw new StepFailed("start the loader: the loader does not answer");
  }
  if ((await page.backUp(backup)).question) throw new StepFailed("the page asks whether to install on this scope at all: a person answers that");
  return (await page.install()).end;
}

/** One run. `ports`: the permissions of the profile. `beforePage(browser)`: runs before the page is loaded. True: PASS. */
export async function webInstall({site, release, live, out, ports, beforePage = () => {}, print = console.log}) {
  const began = Date.now(), say = (step, text) => print(`[${((Date.now() - began) / 1000).toFixed(1).padStart(6)} s] ${step}: ${text}`);
  mkdirSync(out, {recursive: true});
  const backup = join(out, "backup"), profile = join(out, "chrome");
  mkdirSync(backup);
  const server = await serve(site, release);
  writeProfile(profile, server.origin, ports);
  const browser = new Browser(profile), page = new Page(browser, say);
  let stop;
  const stopped = new Promise((_, failed) => { stop = (signal) => {
    if (page.installing) { say(signal, "the scope is being written, the run goes on to its end"); return; }
    page.stopped = true;
    failed(new StepFailed(signal));
  }; });
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.on(signal, stop);
  let passed = false;
  try {
    say("files", `backup and profile in ${out}`);
    const run = async () => {
      await browser.openPage();
      await beforePage(browser);
      await browser.runBeforePage(`(${choosePermittedPort})()`);
      await browser.goTo(`${server.origin}/install.html`);
      return drive(page, {live, backup});
    };
    passed = await Promise.race([run(), stopped]);
  } catch (err) {
    if (!(err instanceof StepFailed)) throw err;
    say("stopped", err.message);
  } finally {
    await browser.close();
    server.close();
    for (const signal of signals) process.off(signal, stop);
  }
  print(`VERDICT web_install ${passed ? "PASS" : "FAIL"}`);
  return passed;
}

const USAGE = "usage: node webinstall/web_install.mjs SITE RELEASE PORT --dry|--live [--out DIR]";

function readArguments(args) {
  const {values, positionals} = parseArgs({args, allowPositionals: true, options: {dry: {type: "boolean"}, live: {type: "boolean"}, out: {type: "string"}}});
  const [site, release, port] = positionals;
  if (positionals.length !== 3 || !!values.dry === !!values.live) throw new Error("three paths and one of --dry and --live");
  for (const file of [join(site, "install.html"), join(release, "manifest.json"), port]) if (!existsSync(file)) throw new Error(`${file} is not there`);
  if (values.out !== undefined && existsSync(values.out)) throw new Error(`${values.out} exists`);
  return {site, release, live: !!values.live, ports: [permissionFor(port), LOADER_USB], out: resolve(values.out ?? mkdtempSync(join(tmpdir(), "web_install.")))};
}

if (import.meta.main) {
  process.stdout.on("error", () => {});                           // a closed terminal or pipe does not end the run, which may write the scope
  let run = null;
  try { run = readArguments(process.argv.slice(2)); } catch (err) { console.error(`${err.message}\n${USAGE}`); process.exitCode = 2; }
  if (run) process.exitCode = await webInstall(run) ? 0 : 1;
}
