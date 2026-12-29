"use strict";
/* The one table of original-firmware versions this installer can launch our RAM loader on: each row is the *IDN? answer and the launch
   module in installer/common/ that fits it (its addresses belong to one firmware), plus the version-neutral USB product id of a scope on
   the original firmware. Both the command line tool (rl_start_node.mjs) and the web page (rl_page_start.js) ask identifyStock for that
   module before any loader byte; no other file tests a version.
   Add a version V: write installer/common/stock_vV.js (its own addresses, like stock_v8_8_2.js, setting its own browser global),
   add one row {version, idn, module, global} to VERSIONS below, and add its <script> tag to installer/webinstall/install.html. */
const RLStock = ((wire) => {
const {Failure} = wire;

const STOCK_PRODUCT = 0x1234;     // the USB product id of a scope on the original firmware, the same for every version
const STOCK_IDN_MS = 1500;        // a reply to *IDN? is expected within this

// *IDN? answer -> the launch module in installer/common/ that streams the RAM loader to that original firmware. One row today.
const VERSIONS = [
  {version: "V8.8.2", idn: /^OWON,HDS307S,[^,]*,V8\.8\.2$/, module: "stock_v8_8_2.js", global: "ReowonStockStream"},
];
const SUPPORTED = VERSIONS.map((row) => row.version).join(", ");

// The launch module of a row, from Node (require) or the browser (the global its <script> set).
function launchModule(row) {
  return typeof module === "object" ? require("./" + row.module)
    : (typeof window !== "undefined" ? window : globalThis)[row.global];
}

// Send *IDN? and return the launch module of the original firmware that answered, before any packet; a Failure in one sentence otherwise.
async function identifyStock(transport) {
  await transport.send(new TextEncoder().encode("*IDN?"));
  const reply = new TextDecoder().decode(await transport.receive(STOCK_IDN_MS)).trim();
  const row = VERSIONS.find((version) => version.idn.test(reply));
  if (row) return launchModule(row);
  throw new Failure(reply
    ? `The scope answered *IDN? with ${JSON.stringify(reply)}, which is not an original firmware this installer can launch (supported: ${SUPPORTED}); nothing was sent.`
    : `The scope did not answer *IDN? within ${STOCK_IDN_MS / 1000} s; it may not be the original firmware, and nothing was sent.`);
}

return {STOCK_PRODUCT, STOCK_IDN_MS, SUPPORTED, VERSIONS, identifyStock};
})(typeof module === "object" ? require("./rl_wire.js") : RLWire);
if (typeof module === "object") module.exports = RLStock;
