"use strict";
/* report.txt: what a scope that was started from the original firmware tells us about its model and board. reportText makes it from the files of
   a finished backup and the answers of rl_stock.js identifyStock; the tool and the page only store it beside the backup. No line holds the serial
   number. Loaded after rl_session.js and rl_restore.js, in the same two ways. */
const RLReport = ((wire, core, wayBack) => {
const {crc32, hex8} = wire;
const {ORIGINAL, identityOf} = wayBack;

const REPORT_NAME = "report.txt";
const FPGA_IMAGE_BYTES = 742437;                          // the length of an image of the original firmware at the start of fpga.bin
const NOT_ASKED = "not asked in this run";

const crcText = (bytes) => hex8(crc32(bytes)).toUpperCase();
const hexText = (n, digits) => n.toString(16).toUpperCase().padStart(digits, "0");

// The length of `bytes` without the erased bytes at its end.
function usedLength(bytes) {
  let length = bytes.length;
  while (length > 0 && bytes[length - 1] === 0xFF) length -= 1;
  return length;
}

/* `files`: name -> bytes of a whole backup. `asked`: {idn, tag, version} of identifyStock, or null when this run did not start the loader from the
   original firmware (a page that was loaded again, a backup of its own). */
function reportText(files, asked) {
  const internal = files["internal.bin"], fpga = files["fpga.bin"].subarray(0, FPGA_IMAGE_BYTES), {model, tag} = identityOf(internal);
  const manifest = JSON.parse(new TextDecoder().decode(files["manifest.json"]));
  const code = internal.subarray(0, ORIGINAL.codeBytes), known = ORIGINAL.codeCrcs.includes(crc32(code));
  return [
    "Report of a scope with the original firmware. It does not hold the serial number.",
    `*IDN?: ${asked ? asked.idn : NOT_ASKED}`,
    `:MODel?: ${asked && asked.tag !== null ? asked.tag : NOT_ASKED}`,
    `Version: ${asked ? asked.version : NOT_ASKED}`,
    `Model tag: ${tag ?? "not readable"}`,
    `Model text: ${model ?? "not readable"}`,
    `Bootloader: CRC-32 ${crcText(code)} of the first ${code.length} bytes (${known ? "known" : "unknown"}), used length ${usedLength(internal.subarray(0, ORIGINAL.appAt))} bytes`,
    `Display bytes: ${Object.values(core.DISPLAY_AT).map((at) => `0x${hexText(at, 5)}=${hexText(internal[at], 2)}`).join(" ")}`,
    `FPGA flash ID: ${manifest.jedec_fpga}`,
    `FPGA image: CRC-32 ${crcText(fpga)} of the first ${fpga.length} bytes`,
  ].join("\n") + "\n";
}

// The bytes of report.txt, or null for a scope that holds our firmware: `layout` is Session.layout().
const reportFor = (layout, files, asked) => layout === "ours" ? null : new TextEncoder().encode(reportText(files, asked));

return {REPORT_NAME, reportText, reportFor};
})(typeof module === "object" ? require("./rl_wire.js") : RLWire, typeof module === "object" ? require("./rl_session.js") : RLSession,
  typeof module === "object" ? require("./rl_restore.js") : RLRestore);
if (typeof module === "object") module.exports = RLReport;
