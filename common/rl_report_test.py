#!/usr/bin/env python3
"""Test of rl_report.js, without a scope: installGate and reportFiles on made-up backups.
  gate      an unknown bootloader, a begun install, our own bootloader, an unknown drive, a small and a silent FPGA flash: the reasons of
            each, which files lie beside the backup, and the ADC link in the report. A wrong answer writes to a scope that nobody knows, or stops a good install
  serial    neither file holds the serial number of the scope. Also on DUMP, the internal flash of a real HDS2102S with V3.0.1, where it is given;
            nothing of its serial number is printed
Reads DUMP, writes a temporary directory. Opens no serial port. Exit 0 passed, 1 failed.
Run: python3 -I common/rl_report_test.py [DUMP]"""
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import loader_on_pty as pty_loader  # noqa: E402

SERIAL_AT, SERIAL_BYTES = 0x7D828, 20                    # rl_restore.js SCOPE_NAME
MADE_UP_SERIAL = b"SN12345678"
CASES = r"""
const assert = require("node:assert/strict"), fs = require("node:fs"), [dir, folder, real] = process.argv.slice(1);
const {installGate, reportFiles} = require(dir + "/rl_report.js"), {AREAS} = require(dir + "/rl_wire.js"), {ORIGINAL} = require(dir + "/rl_restore.js"), {DISPLAY_AT} = require(dir + "/rl_session.js");
const [ours, original] = ["ours", "original"].map((name) => new Uint8Array(fs.readFileSync(`${folder}/${name}.bin`)));
const GOOD = {jedec_drive: "c22017", jedec_fpga: "c84015"}, SERIAL = [0x7D828, 20];

// The areas of a manifest: the access of those in `open`, 0 for the others.
const areas = (open) => Object.fromEntries(Object.keys(AREAS).map((name) => [name, {access: open[name] ?? 0}]));
const backup = (internal, open, record = {}) => ({"internal.bin": internal, "option.bin": Uint8Array.of(0, 2), "fpga.bin": new Uint8Array(1 << 21).fill(0xFF),
  "manifest.json": new TextEncoder().encode(JSON.stringify({...GOOD, ...record, areas: areas(open), files: {"fpga.bin": {}}}))});
function strange(internal) { const other = internal.slice(); other[0x4000] ^= 0xFF; return other; }
const ALL = {boot: 1, app: 1, fpga_a: 2, drive: 2, fpga_b: 3}, BOOT = {boot: 1}, NONE = {};

function holdsNoSerial(files, internal) {
  const field = Buffer.from(internal.subarray(SERIAL[0], SERIAL[0] + SERIAL[1])), end = field.indexOf(0), serial = end < 0 ? field : field.subarray(0, end);
  assert.ok(serial.length > 3, "the backup names no serial number: the test proves nothing");
  // assert.ok on a plain boolean: a failure must not print the bytes
  for (const [name, bytes] of files) assert.ok(!Buffer.from(bytes).includes(serial), `${name} holds the serial number`);
}

// `reasons`: a pattern for each reason in its order; `names`: the files beside the backup.
function check(what, layout, files, reasons, names, asked = null) {
  const gate = installGate(files, []), stored = reportFiles(layout, files, asked);
  assert.equal(gate.reasons.length, reasons.length, `${what}: ${gate.reasons.join(" | ")}`);
  reasons.forEach((pattern, i) => assert.match(gate.reasons[i], pattern, what));
  assert.equal(gate.stop === null, !reasons.length, what);
  assert.deepEqual(stored.map(([name]) => name), names, what);
  holdsNoSerial(stored, files["internal.bin"]);
  if (!names.length) return "";
  const text = new TextDecoder().decode(stored.at(-1)[1]);
  for (const reason of gate.reasons) assert.ok(text.includes(`Why nothing is installed: ${reason}\n`), what);
  // a report that says "nothing" and then names a question of the install contradicts itself
  const asks = gate.questions.map((question) => `An install stops once and asks first: ${question.text}.\n`);
  assert.equal(text.includes("Nothing speaks against an install."), !reasons.length && !asks.length, what);
  for (const line of asks) assert.equal(text.includes(line), !reasons.length, what);
  return text;
}

const REPORT = ["report.txt"], BOTH = ["bootloader.bin", "report.txt"], BOOTLOADER = /does not know the bootloader of this scope/;
check("known scope", "original", backup(original, BOOT), [], REPORT);
const unknown = backup(strange(original), NONE);
assert.match(check("unknown bootloader", "unknown", unknown, [BOOTLOADER], BOTH), /first 32772 bytes \(unknown\)/);
assert.deepEqual(Buffer.from(reportFiles("unknown", unknown, null)[0][1]), Buffer.from(unknown["internal.bin"].subarray(0, ORIGINAL.appAt)));
check("begun install", "original", backup(strange(original), BOOT), [], REPORT);
// the power went while slot A was written: an install that asks for the original image then sends an owner away who only has to repeat it
const asksForImage = (internal) => installGate(backup(internal, BOOT), []).questions.some(({about}) => about === "image");
assert.deepEqual([original, strange(original)].map(asksForImage), [true, false], "the question for an unknown image, before and in an install");
check("our own bootloader", "ours", backup(ours, ALL), [], []);
// the owner looks at Re:OWON on that display already, so an update that stops and asks guards nothing
const asksForDisplay = (internal) => { const type2 = internal.slice(); type2.set([0, 1], DISPLAY_AT.type1); return installGate(backup(type2, ALL), []).questions.some(({about}) => about === "display"); };
assert.deepEqual([original, ours].map(asksForDisplay), [true, false], "the question for an untried display, before the first install and at an update");
check("our firmware on a board without the ADC link", "ours", backup(ours, ALL), [], [], {link: null});
const LINK = {link: ["REG? 5 -> %REG 5 100", "REG? 6 -> no answer"]};
assert.ok(check("our firmware with the ADC link", "ours", backup(ours, ALL), [], REPORT, LINK).split("\nADC link: ")[1].endsWith(`\n${LINK.link.join("\n")}\n`));
check("unknown drive", "original", backup(original, BOOT, {jedec_drive: "ef4017"}), [/drive flash of this scope \(ID ef4017\)/], REPORT);
check("unknown drive behind our firmware", "ours", backup(ours, ALL, {jedec_drive: "ef4017"}), [/ID ef4017/], REPORT);
for (const id of ["c84014", "ffffff"]) {
  check(`FPGA flash ${id}`, "original", backup(original, BOOT, {jedec_fpga: id}), [new RegExp(`FPGA flash of this scope \\(ID ${id}\\)`)], REPORT);
}
if (real) {
  const dump = new Uint8Array(fs.readFileSync(real));
  const OTHER_BOARD = /original firmware V3\.0\.1, and Re:OWON is made only for the board with V4/;
  check("dump of a real scope", "original", backup(dump, BOOT), [OTHER_BOARD], REPORT);
  check("the same with an unknown bootloader", "unknown", backup(strange(dump), NONE), [OTHER_BOARD, BOOTLOADER], BOTH);
}
"""


def main(real):
    with tempfile.TemporaryDirectory() as folder:
        for layout in ("ours", "original"):
            flash = pty_loader.internal_flash(layout)
            flash[SERIAL_AT:SERIAL_AT + SERIAL_BYTES] = MADE_UP_SERIAL.ljust(SERIAL_BYTES, b"\0")
            with open(os.path.join(folder, layout + ".bin"), "wb") as f:
                f.write(flash)
        subprocess.run([pty_loader.NODE, "-e", CASES, HERE, folder, *([real] if real else [])], check=True, timeout=60)
    print("rl_report_test: gate and serial passed")


if __name__ == "__main__":
    if len(sys.argv) > 2 or sys.argv[1:] and not os.path.isfile(sys.argv[1]):
        sys.exit("rl_report_test.py takes one file at most, the flash dump of a real scope")
    main(sys.argv[1] if sys.argv[1:] else None)
