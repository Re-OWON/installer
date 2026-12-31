"use strict";
/* What a finished backup says about its scope: installGate, the one place that decides whether an install may write to it, and report.txt, which tells
   us the same facts and reasons with the answers of rl_stock.js identifyStock, beside bootloader.bin when nobody knows the bootloader. The tool and the
   page only ask the gate and store what reportFiles gives beside the backup. Neither file holds the serial number. Loaded after rl_session.js and rl_restore.js, in the same two ways. */
const RLReport = ((wire, core, wayBack) => {
const {crc32, hex8} = wire;
const {ORIGINAL, identityOf, otherModel} = wayBack, {versionOf} = core;

const REPORT_NAME = "report.txt", BOOTLOADER_NAME = "bootloader.bin";
const FPGA_IMAGE_BYTES = 742437;                          // the length of an image of the original firmware at the start of fpga.bin
/* The flash chips that an install writes to (ramloader/src/spi_flash.rs chip_fits): the ids of the drive, and the bytes that the FPGA slots need, which
   are also what a backup holds of that chip. The
   third byte of an id is the size as a power of two. */
const DRIVE_IDS = ["c22017", "c84017"], FPGA_FLASH_BYTES = 0x200000;
const DRIVE_BYTES = 0x800000;                             // what a backup holds of a drive: ramloader/src/layout.rs, the area DRIVE
const SEND_REPORT = "nothing was written. You can send us report.txt: see INSTALL.md.";
const NOT_ASKED = "not asked in this run";
// What an install asks about before its first write, and goes on with a yes.
const ASKS = Object.freeze({DISPLAY: "display", IMAGE: "image"});
const UNKNOWN_IMAGE = (crc) => `This installer does not know the original FPGA image of this scope (CRC-32 ${crc}), so the scope may have another board than the ones Re:OWON is made for`;
const SEND_IMAGE = `If the backup has a ${REPORT_NAME}, you can send it to us: see INSTALL.md.`;
const LINK_HEADING = "ADC link: each line that was sent and the answer of the scope. The numbers behind %REG are hexadecimal.";

const crcText = (bytes) => hex8(crc32(bytes)).toUpperCase();
const hexText = (n, digits) => n.toString(16).toUpperCase().padStart(digits, "0");

const manifestOf = (files) => JSON.parse(new TextDecoder().decode(files["manifest.json"]));

const holdsOriginalCode = (internal) => ORIGINAL.codeCrcs.includes(crc32(internal.subarray(0, ORIGINAL.codeBytes)));

/* The CRC-32 of the bootloader is not in the list, and the loader opens no area for a write. It opens them all behind our own bootloader, and the one of the
   bootloader while a first install is not finished: in both cases it knows what is there. */
const bootloaderUnknown = (internal, areas) => !holdsOriginalCode(internal) && !Object.values(areas).some((row) => row.access);

// The size of a chip as its ID tells it; 0: the ID tells none.
function chipBytes(id) { const power = parseInt(id.slice(4), 16); return power < 32 ? 2 ** power : 0; }

const fpgaNotSaved = (manifest, why) => `The FPGA flash was not ${manifest.fpga_id_read === false ? "read" : "saved"}: ${why}.`;

// The flash of the processor in KB, as the chip tells it in its first half word of the option bytes file (0x1FFFF7E0).
const processorKb = (files) => files["option.bin"][0] | files["option.bin"][1] << 8;

/* What the whole backup `files` (name -> bytes) does not hold of its scope, one sentence each. A manifest of an older loader names nothing: that loader
   read every area or ended the backup. */
function notSaved(files) {
  const manifest = manifestOf(files), {jedec_drive: drive, jedec_fpga: fpga, unreadable = []} = manifest, unread = core.fpgaUnread(manifest, unreadable);
  const kb = processorKb(files), savedKb = files["internal.bin"].length / 1024;
  return [
    kb > savedKb ? `This processor has ${kb} KB of flash; the part above ${savedKb} KB was not saved.` : null,
    unreadable.includes("drive") ? `The drive was not saved: its flash chip (ID ${drive}) is too small or does not answer.`
      : chipBytes(drive) > DRIVE_BYTES ? "Only the first 8 MB of the drive were saved." : null,
    unread ? fpgaNotSaved(manifest, unread) : chipBytes(fpga) > FPGA_FLASH_BYTES ? "Only the first 2 MB of the FPGA flash were saved." : null,
  ].filter(Boolean);
}

function chipReasons(manifest) {
  const {jedec_drive: drive, jedec_fpga: fpga, unreadable} = manifest, unread = core.fpgaUnread(manifest, unreadable);
  const fits = chipBytes(fpga) >= FPGA_FLASH_BYTES;
  return [DRIVE_IDS.includes(drive) ? null : `The installer does not know the drive flash of this scope (ID ${drive}): ${SEND_REPORT}`,
    unread ? `${fpgaNotSaved(manifest, unread)} So ${SEND_REPORT}` : fits ? null : `The FPGA flash of this scope (ID ${fpga}) is too small or of unknown size: ${SEND_REPORT}`];
}

/* The CRC-32 of the original image in FPGA slot A of the backup when ORIGINAL_IMAGES does not list it for the board of the scope, else null: an image of
   ours says nothing about the board, and without a board or an fpga.bin the install stops for that reason. */
function unknownImage(files) {
  const internal = files["internal.bin"], board = core.boardOf(core.tagOf(internal));
  if (board === null || !manifestOf(files).files["fpga.bin"]) return null;
  const image = files["fpga.bin"].subarray(0, FPGA_IMAGE_BYTES), crc = crcText(image);
  return core.isOwnFpgaImage(image) || (core.ORIGINAL_IMAGES[board] ?? []).includes(crc) ? null : crc;
}

/* An install writes the bootloader first: once that is no longer the original one in the backup, the questions were answered, and FPGA slot A may hold a
   part of our image after a power cut. */
function questionsOf(files, display) {
  if (!holdsOriginalCode(files["internal.bin"])) return [];
  const imageCrc = unknownImage(files);
  return [display.tested ? null : {about: ASKS.DISPLAY, text: core.UNTESTED_DISPLAY, help: ""},
    imageCrc === null ? null : {about: ASKS.IMAGE, text: UNKNOWN_IMAGE(imageCrc), help: ` ${SEND_IMAGE}`}].filter(Boolean);
}
// All `questions` of an install as one text; `end`: how the last of them ends.
const askedText = (questions, end) => `${questions.map(({text}) => text).join(". ")}${end}${questions.map(({help}) => help).join("")}`;

/* Whether an install may write to the scope of the whole backup `files` (name -> bytes); it needs no scope. `boards`: as in boardRefusal of rl_session.js.
   The answer: reasons = why not, one sentence each, none: it may; stop = the same as one text, or null; noWayBack = why the way back is closed too, or
   null; display = displayKind; questions = what an install asks first when there is no reason, {about: one of ASKS, text, help}. */
function installGate(files, boards) {
  const internal = files["internal.bin"], manifest = manifestOf(files), noWayBack = otherModel(internal);
  const bootloader = bootloaderUnknown(internal, manifest.areas) ? "The installer does not know the bootloader of this scope: nothing was written. " +
    `You can send us ${REPORT_NAME} and ${BOOTLOADER_NAME}: see INSTALL.md.` : null;
  const reasons = [noWayBack ?? core.boardRefusal(internal, boards), bootloader, ...chipReasons(manifest)].filter(Boolean);
  const display = core.displayKind(internal);
  return {reasons, stop: reasons.join(" ") || null, noWayBack, display, questions: questionsOf(files, display)};
}

// The length of `bytes` without the erased bytes at its end.
function usedLength(bytes) {
  let length = bytes.length;
  while (length > 0 && bytes[length - 1] === 0xFF) length -= 1;
  return length;
}

/* `files`: name -> bytes of a whole backup. `asked`: {idn, tag, version} of identifyStock, or null when this run did not start the loader from the
   original firmware (a page that was loaded again, a backup of its own), or {link} of our app: askLink of rl_start.js. `gate`: installGate of the files. */
function reportText(files, asked, {reasons, display, questions}) {
  const internal = files["internal.bin"], {model, tag} = identityOf(internal), manifest = manifestOf(files);
  const fpga = manifest.files["fpga.bin"] ? files["fpga.bin"].subarray(0, FPGA_IMAGE_BYTES) : null;       // a folder may hold a file of a broken backup
  const code = internal.subarray(0, ORIGINAL.codeBytes), known = !bootloaderUnknown(internal, manifest.areas);
  return [
    "Report of a scope, made with its backup. It does not hold the serial number.",
    `*IDN?: ${asked?.idn ?? NOT_ASKED}`,
    `:MODel?: ${asked?.tag ?? NOT_ASKED}`,
    `Version: ${asked?.version ?? NOT_ASKED}`,
    `Model tag: ${tag ?? "not readable"}`,
    `Model text: ${model ?? "not readable"}`,
    `Version text: ${versionOf(internal) ?? "not readable"}`,
    `Bootloader: CRC-32 ${crcText(code)} of the first ${code.length} bytes (${known ? "known" : "unknown"}), used length ${usedLength(internal.subarray(0, ORIGINAL.appAt))} bytes`,
    `Display bytes: ${Object.values(core.DISPLAY_AT).map((at) => `0x${hexText(at, 5)}=${hexText(internal[at], 2)}`).join(" ")}`,
    display.text,
    `Drive flash ID: ${manifest.jedec_drive}`,
    `FPGA flash ID: ${manifest.fpga_id_read === false ? "not read" : manifest.jedec_fpga}`,
    `FPGA image: ${fpga ? `CRC-32 ${crcText(fpga)} of the first ${fpga.length} bytes` : "not saved"}`,
    ...notSaved(files).filter((sentence) => !reasons.some((reason) => reason.startsWith(sentence))),
    ...(reasons.length ? reasons.map((reason) => `Why nothing is installed: ${reason}`) : questions.length
      ? questions.map(({text}) => `An install stops once and asks first: ${text}.`) : ["Nothing speaks against an install."]),
    ...(asked?.link ? [LINK_HEADING, ...asked.link] : []),
  ].join("\n") + "\n";
}

/* What is stored beside the backup, as [name, bytes], report.txt last; nothing for a scope with our firmware that an install may write to
   and that said nothing about its ADC link.
   `layout` is Session.layout(). */
function reportFiles(layout, files, asked) {
  const internal = files["internal.bin"], gate = installGate(files, []);
  if (layout === "ours" && !gate.reasons.length && !asked?.link) return [];
  const bootloader = bootloaderUnknown(internal, manifestOf(files).areas) ? [[BOOTLOADER_NAME, internal.slice(0, ORIGINAL.appAt)]] : [];
  return [...bootloader, [REPORT_NAME, new TextEncoder().encode(reportText(files, asked, gate))]];
}

return {ASKS, askedText, installGate, notSaved, reportFiles};
})(typeof module === "object" ? require("./rl_wire.js") : RLWire, typeof module === "object" ? require("./rl_session.js") : RLSession,
  typeof module === "object" ? require("./rl_restore.js") : RLRestore);
if (typeof module === "object") module.exports = RLReport;
