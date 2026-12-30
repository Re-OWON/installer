"use strict";
/* Which original firmware this installer can launch our RAM loader on: MODELS, the one table of the models and the version of each. The
   launch module in installer/common/ holds addresses that belong to one app; OWON ships the same app in the files of V8.8.2, V4.7.1 and
   V2.5.1. classifyIdn says what an *IDN? answer means (no other file reads a version), stopSentence what the owner of another scope is told.
   The command line tool (rl_start_node.mjs) and the web page (rl_page_start.js) ask identifyStock for the launch module before any loader byte.
   Whether Re:OWON is installed on a model is not said here: its tag has a board in BOARDS (rl_session.js), or it has none.
   Another app: write installer/common/stock_vV.js (its own addresses, like stock_v8_8_2.js, setting its own browser global), add its
   {module, global} and the rows of its models, and add its <script> tag to installer/webinstall/install.html. */
const RLStock = ((wire, core, wayBack) => {
const {Failure, reasonOf, LinkLost} = wire;

const STOCK_PRODUCT = 0x1234;     // the USB product id of a scope on the original firmware, seen on V8.8.2 only
const STOCK_IDN_MS = 1500;        // a reply to *IDN? is expected within this

const APP_V8_8_2 = {module: "stock_v8_8_2.js", global: "ReowonStockStream"};
/* model: its name in *IDN?; tag: the model tag in its flash and in OWON's update file; version: the original firmware that takes the loader;
   tried: the start was done on a real scope of this model. */
const MODELS = [
  {model: "HDS307S", tag: "HDS272SE_1", version: "V8.8.2", tried: true, app: APP_V8_8_2},
  {model: "HDS272S", tag: "HDS272S_1", version: "V8.8.2", tried: false, app: APP_V8_8_2},
  {model: "HDS272", tag: "HDS272_1", version: "V8.8.2", tried: false, app: APP_V8_8_2},
  {model: "HDS242S", tag: "HDS242S_1", version: "V8.8.2", tried: false, app: APP_V8_8_2},
  {model: "HDS242", tag: "HDS242_1", version: "V8.8.2", tried: false, app: APP_V8_8_2},
  {model: "HDS2102S", tag: "HDS2102S_LS", version: "V4.7.1", tried: false, app: APP_V8_8_2},
  {model: "HDS2102", tag: "HDS2102_LS", version: "V4.7.1", tried: false, app: APP_V8_8_2},
  {model: "HDS310S", tag: "HDS2102SE_LS", version: "V4.7.1", tried: false, app: APP_V8_8_2},
  {model: "HDS2202S", tag: "HDS2202S_LS", version: "V2.5.1", tried: false, app: APP_V8_8_2},
  {model: "HDS2202", tag: "HDS2202_LS", version: "V2.5.1", tried: false, app: APP_V8_8_2},
  {model: "HDS3202S", tag: "HDS2202SE_LS", version: "V2.5.1", tried: false, app: APP_V8_8_2},
];
const rowOf = (model) => MODELS.find((row) => row.model === model) ?? null;
const installs = (row) => core.hasImage(row.tag);
// The version of OWON's update file for the scope with this model tag, or null: no row names it.
const updateVersion = (tag) => MODELS.find((row) => row.tag === tag)?.version ?? null;
// The same of every model that Re:OWON is installed on, as "V1.2.3 for the MODEL, MODEL; V4.5.6 for the MODEL".
const updateVersionsText = () => [...new Set(MODELS.filter(installs).map((row) => row.version))]
  .map((version) => `${version} for the ${MODELS.filter((row) => installs(row) && row.version === version).map((row) => row.model).join(", ")}`).join("; ");

const ISSUES_URL = "https://github.com/Re-OWON/firmware/issues";
const UNTRIED = (model) => `This installer has not been tried on a real ${model} yet.`;
const NO_IMAGE = (model) => `${wayBack.noImageText(model)} The report helps us and does not hold the serial number. ` +
  "Keep the backup for yourself: it holds the original firmware and the serial number.";

// What the owner of an older version does: where the file is, the steps on the scope (key labels of the user manual).
const UPDATE_GUIDE = {
  url: "https://en.owon.com.cn/download.html",
  steps: [
    "Connect the charger. A power loss during the update can leave a scope that needs a repair with a debug probe.",
    "On the scope: System key, F4, USB: MSC. A drive appears on the PC.",
    "Copy the file to the drive as Scope.upp.",
    "On the scope: System key, System, 1/2, Upgrade.",
    "After the update, connect again.",
  ],
};
// The name of the update file for a scope that classifyIdn calls "older".
const updateFileName = (model) => `${rowOf(model).version} update for the ${model}`;

/* An *IDN? answer -> {kind, model, version, row}. kind: "start" (the loader starts from it), "older" (Re:OWON is made for the model and the
   scope's own update, which takes a file with the same first number that is not older, leads to the version of the row), "noWay" (another
   version, or no Re:OWON for the model: stopSentence says which), "otherModel" (no row: `row` is null), "unknown" (an answer of another form), "silent". */
function classifyIdn(reply) {
  const none = {model: null, version: null, row: null};
  if (!reply) return {kind: "silent", ...none};
  const found = /^OWON,([^,]+),[^,]*,(V\d+\.\d+\.\d+)$/.exec(reply);
  if (!found) return {kind: "unknown", ...none};
  const [, model, version] = found, row = rowOf(model);
  const kind = row === null ? "otherModel" : version === row.version ? "start" : updateLeads(version, row.version) && installs(row) ? "older" : "noWay";
  return {kind, model, version, row};
}

const numbersOf = (version) => version.slice(1).split(".").map(Number);
function isOlder(version, than) {
  const a = numbersOf(version), b = numbersOf(than), at = a.findIndex((number, i) => number !== b[i]);
  return at >= 0 && a[at] < b[at];
}
// Whether the scope's own update goes from the version `from` to `to`.
const updateLeads = (from, to) => numbersOf(from)[0] === numbersOf(to)[0] && isOlder(from, to);

// Why the loader cannot be started on a scope of this case, or null: it can, or the scope gave no answer that names a version.
function stopSentence({kind, model, version, row}) {
  if (kind === "otherModel") return `The scope answers as ${model}. Re:OWON is only for the ${MODELS.filter(installs).map((known) => known.model).join(", ")}.`;
  if (kind !== "older" && kind !== "noWay") return null;
  if (kind === "older") return `The scope runs the original firmware ${version}. The loader starts only from ${row.version}: update the scope to it first.`;
  const why = updateLeads(version, row.version)
    ? `there is no image of ours for its board, and OWON's update from ${version} to ${row.version} does not change that`
    : isOlder(version, row.version)
      ? `it runs the original firmware ${version}, and OWON's update does not lead from there to ${row.version}, the only version the loader starts from`
      : `we do not know its original firmware ${version}, which is newer than the ${row.version} the loader is made for, and OWON's update does not go back`;
  return `Re:OWON cannot be installed on this scope yet: ${why}. ` +
    `Please open an issue at ${ISSUES_URL} with the model, the version and a photo of the circuit board.`;
}

// What the owner is told before the start on a scope of the case "start", as one text; empty for a model that was tried.
const startNote = ({kind, model, row}) => kind !== "start" ? ""
  : [!row.tried && UNTRIED(model), !installs(row) && NO_IMAGE(model)].filter(Boolean).join(" ");

// The guide for "older" in one line, for a caller that has no page to draw it on.
const guideLine = (model) => `The file: ${updateFileName(model)} (${UPDATE_GUIDE.url}). ${UPDATE_GUIDE.steps.map((step, i) => `${i + 1}. ${step}`).join(" ")}`;

// The launch module of a row of MODELS, from Node (require) or the browser (the global its <script> set).
function launchModule({app}) {
  return typeof module === "object" ? require("./" + app.module)
    : (typeof window !== "undefined" ? window : globalThis)[app.global];
}

// `text` with an *IDN? answer in it, without the serial number: an owner passes on what the tool prints and report.txt.
const withoutSerial = (text) => text.replace(/(OWON,[^,]*,)[^,]*,/, "$1(serial number removed),");

// Sends one query and nothing else: the answer as text.
async function ask(transport, query) {
  await transport.send(new TextEncoder().encode(query));
  return new TextDecoder().decode(await transport.receive(STOCK_IDN_MS)).trim();
}

// Which case the scope on `transport` is, for a caller that starts nothing yet.
async function askStock(transport) {
  try { return classifyIdn(await ask(transport, "*IDN?")); } catch (err) {
    throw new LinkLost(`The scope could not be asked for its version (${reasonOf(err)})`, "check the cable.");
  }
}

// The answer to :MODel?, the model tag, as report.txt takes it: another answer is not repeated, it could be a late one with the serial number.
async function askTag(transport) {
  const reply = await ask(transport, ":MODel?");
  return /^HDS\w{1,17}$/.test(reply) ? reply : reply ? "an answer of another form" : "no answer";
}

/* Send *IDN? and return {stream, asked} for the original firmware that answered, before any packet; a Failure in one line otherwise. stream: its
   launch module; asked: what report.txt (rl_report.js) takes of the answers, {idn without the serial number, tag, version}, tag null for a model
   that was tried: it is not asked. `say` hears startNote before the start. */
async function identifyStock(transport, say = () => {}) {
  const reply = await ask(transport, "*IDN?"), found = classifyIdn(reply);
  if (found.kind === "start") {
    if (startNote(found)) say(startNote(found));
    const {version, row} = found, tag = row.tried ? null : await askTag(transport);
    return {stream: launchModule(row), asked: {idn: withoutSerial(reply), tag, version}};
  }
  const stop = stopSentence(found);
  if (stop) throw new Failure(found.kind === "older" ? `${stop} ${guideLine(found.model)}` : stop);
  throw new Failure(reply
    ? `The scope answered *IDN? with ${JSON.stringify(withoutSerial(reply))}, which is not an original firmware this installer can launch; nothing was sent.`
    : `The scope did not answer *IDN? within ${STOCK_IDN_MS / 1000} s; it may not be the original firmware, and nothing was sent.`);
}

// What the owner of a `model` that classifyIdn calls "older" is told of a file before he copies it to the scope.
async function updateFileText(blob, model) {
  const {tag, version} = rowOf(model);
  try { await wayBack.owonApp({name: updateFileName(model), blob}, {model, tag, version}); } catch (err) {
    if (err instanceof Failure) return `This is not OWON's ${version} update for the ${model}: do not copy it to the scope.`;
    throw err;
  }
  return `This is OWON's ${version} update for the ${model}.`;
}

return {STOCK_PRODUCT, STOCK_IDN_MS, MODELS, installs, updateVersion, updateVersionsText, UPDATE_GUIDE, updateFileName, classifyIdn, stopSentence, startNote, askStock, identifyStock, withoutSerial, updateFileText};
})(typeof module === "object" ? require("./rl_wire.js") : RLWire, typeof module === "object" ? require("./rl_session.js") : RLSession,
  typeof module === "object" ? require("./rl_restore.js") : RLRestore);
if (typeof module === "object") module.exports = RLStock;
