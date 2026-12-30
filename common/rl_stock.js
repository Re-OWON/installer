"use strict";
/* What this installer knows of the versions of the original firmware: VERSIONS, the one table of those it can launch our RAM loader on (the
   launch module in installer/common/ holds addresses that belong to one firmware), what an *IDN? answer means (classifyIdn; no other
   file reads a version), and what the owner of another version is told. The command line tool (rl_start_node.mjs) and the web page
   (rl_page_start.js) ask identifyStock for the launch module before any loader byte.
   Add a version V: write installer/common/stock_vV.js (its own addresses, like stock_v8_8_2.js, setting its own browser global),
   add one row {version, module, global} to VERSIONS below, and add its <script> tag to installer/webinstall/install.html. */
const RLStock = ((wire, wayBack) => {
const {Failure, reasonOf, sha256Hex, view, LinkLost} = wire;

const STOCK_PRODUCT = 0x1234;     // the USB product id of a scope on the original firmware, seen on V8.8.2 only
const STOCK_IDN_MS = 1500;        // a reply to *IDN? is expected within this
const MODEL = "HDS307S";

// The versions whose original firmware takes the loader, each with its launch module. One row today.
const VERSIONS = [
  {version: "V8.8.2", module: "stock_v8_8_2.js", global: "ReowonStockStream"},
];
const SUPPORTED = VERSIONS.map((row) => row.version).join(", ");

// The version that the maker's update file brings. The scope's own update takes a file with the same first number that is not older.
const UPDATE = {first: 8, second: 8, third: 2};

// What the owner of an older version does: the file, the steps on the scope (key labels of the user manual), and what the check of a file answers.
const UPDATE_GUIDE = {
  file: "V8.8.2 update for the HDS307S",
  url: "https://en.owon.com.cn/download.html",
  steps: [
    "Connect the charger. A power loss during the update can leave a scope that needs a repair with a debug probe.",
    "On the scope: System key, F4, USB: MSC. A drive appears on the PC.",
    "Copy the file to the drive as Scope.upp.",
    "On the scope: System key, System, 1/2, Upgrade.",
    "After the update, connect again.",
  ],
  right: "This is the maker's V8.8.2 update.",
  wrong: "This is not the maker's V8.8.2 update: do not copy it to the scope.",
};

/* An *IDN? answer -> {kind, model, version}. kind: "start" (the loader starts from it), "older" (the scope's own update leads to V8.8.2),
   "noWay" (it does not), "otherModel", "unknown" (an answer of another form), "silent". */
function classifyIdn(reply) {
  if (!reply) return {kind: "silent", model: null, version: null};
  const found = /^OWON,([^,]+),[^,]*,(V(\d+)\.(\d+)\.(\d+))$/.exec(reply);
  if (!found) return {kind: "unknown", model: null, version: null};
  const [, model, version] = found, [first, second, third] = found.slice(3).map(Number);
  const older = first === UPDATE.first && (second < UPDATE.second || (second === UPDATE.second && third < UPDATE.third));
  const kind = model !== MODEL ? "otherModel" : VERSIONS.some((row) => row.version === version) ? "start" : older ? "older" : "noWay";
  return {kind, model, version};
}

// Why the loader cannot be started on a scope of this case, or null: it can, or the scope gave no answer that names a version.
function stopSentence({kind, model, version}) {
  const runs = `The scope runs the original firmware ${version}. The loader starts only from ${SUPPORTED}`;
  return {
    older: `${runs}: update the scope to it first.`,
    noWay: `${runs}, and the scope's own update does not lead there: Re:OWON cannot be installed on this scope yet.`,
    otherModel: `The scope answers as ${model}. Re:OWON is only for the ${MODEL}.`,
  }[kind] || null;
}

// The guide for "older" in one line, for a caller that has no page to draw it on.
const guideLine = () => `The file: ${UPDATE_GUIDE.file} (${UPDATE_GUIDE.url}). ${UPDATE_GUIDE.steps.map((step, i) => `${i + 1}. ${step}`).join(" ")}`;

// The launch module of a row, from Node (require) or the browser (the global its <script> set).
function launchModule(row) {
  return typeof module === "object" ? require("./" + row.module)
    : (typeof window !== "undefined" ? window : globalThis)[row.global];
}

// Sends *IDN? and nothing else: the answer as text.
async function askIdn(transport) {
  await transport.send(new TextEncoder().encode("*IDN?"));
  return new TextDecoder().decode(await transport.receive(STOCK_IDN_MS)).trim();
}

// Which case the scope on `transport` is, for a caller that starts nothing yet.
async function askStock(transport) {
  try { return classifyIdn(await askIdn(transport)); } catch (err) {
    throw new LinkLost(`The scope could not be asked for its version (${reasonOf(err)})`, "check the cable.");
  }
}

// Send *IDN? and return the launch module of the original firmware that answered, before any packet; a Failure in one line otherwise.
async function identifyStock(transport) {
  const reply = await askIdn(transport), found = classifyIdn(reply);
  if (found.kind === "start") return launchModule(VERSIONS.find((row) => row.version === found.version));
  const stop = stopSentence(found);
  if (stop) throw new Failure(found.kind === "older" ? `${stop} ${guideLine()}` : stop);
  throw new Failure(reply
    ? `The scope answered *IDN? with ${JSON.stringify(reply)}, which is not an original firmware this installer can launch (supported: ${SUPPORTED}); nothing was sent.`
    : `The scope did not answer *IDN? within ${STOCK_IDN_MS / 1000} s; it may not be the original firmware, and nothing was sent.`);
}

/* The maker's update file: each byte is stored with KEY added; at TABLE two sections of ENTRY bytes {u32 type, u32 offset, u32 size}, type
   APP_TYPE is the app. */
const MAKER_FILE = {KEY: [0x94, 0x94, 0x90, 0xA1, 0x91, 0x89, 0x91, 0x92], TABLE: 0x20, ENTRY: 0x40, HEADER: 0xC8, APP_TYPE: 1};

// Whether `blob` is the maker's V8.8.2 update file, by the hash of its app section.
async function isMakerUpdate(blob) {
  if (blob.length < MAKER_FILE.HEADER) return false;
  const plain = blob.map((byte, i) => byte - MAKER_FILE.KEY[i % MAKER_FILE.KEY.length]), fields = view(plain);
  for (const at of [MAKER_FILE.TABLE, MAKER_FILE.TABLE + MAKER_FILE.ENTRY]) {
    const [type, offset, size] = [0, 4, 8].map((field) => fields.getUint32(at + field, true));
    if (type === MAKER_FILE.APP_TYPE && await sha256Hex(plain.subarray(offset, offset + size)) === wayBack.MAKER_APP_SHA256) return true;
  }
  return false;
}

// What the owner is told of a file before he copies it to the scope.
const updateFileText = async (blob) => (await isMakerUpdate(blob) ? UPDATE_GUIDE.right : UPDATE_GUIDE.wrong);

return {STOCK_PRODUCT, STOCK_IDN_MS, SUPPORTED, VERSIONS, UPDATE_GUIDE, classifyIdn, stopSentence, askStock, identifyStock, updateFileText};
})(typeof module === "object" ? require("./rl_wire.js") : RLWire, typeof module === "object" ? require("./rl_restore.js") : RLRestore);
if (typeof module === "object") module.exports = RLStock;
