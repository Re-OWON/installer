#!/usr/bin/env python3
"""Test of rl_report.js, without a scope: installGate and reportFiles on made-up backups.
  gate      an unknown bootloader, a begun install, our own bootloader, an unknown drive, a small and a silent FPGA flash: the reasons of
            each, which files lie beside the backup, and the ADC link in the report. A wrong answer writes to a scope that nobody knows, or stops a good install
  serial    neither file holds the serial number of the scope. Also on the flash dump of a real scope, work/hds-re/dump/cpu.bin of the
            main checkout, where there is one; nothing of its serial number is printed
Reads those files, writes a temporary directory. Opens no serial port. Run: python3 -I installer/common/rl_report_test.py (cwd hds307s/)."""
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
const {installGate, reportFiles} = require(dir + "/rl_report.js"), {AREAS} = require(dir + "/rl_wire.js");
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
assert.deepEqual(Buffer.from(reportFiles("unknown", unknown, null)[0][1]), Buffer.from(unknown["internal.bin"].subarray(0, 0xC800)));
check("begun install", "original", backup(strange(original), BOOT), [], REPORT);
check("our own bootloader", "ours", backup(ours, ALL), [], []);
check("our firmware on a board without the ADC link", "ours", backup(ours, ALL), [], [], {link: null});
const LINK = {link: ["REG? 5 -> %REG 5 100", "REG? 6 -> no answer"]};
assert.ok(check("our firmware with the ADC link", "ours", backup(ours, ALL), [], REPORT, LINK).split("\nADC link: ")[1].endsWith(`\n${LINK.link.join("\n")}\n`));
check("unknown drive", "original", backup(original, BOOT, {jedec_drive: "ef4017"}), [/drive flash of this scope \(ID ef4017\)/], REPORT);
check("unknown drive behind our firmware", "ours", backup(ours, ALL, {jedec_drive: "ef4017"}), [/ID ef4017/], REPORT);
for (const id of ["c84014", "ffffff"]) {
  check(`FPGA flash ${id}`, "original", backup(original, BOOT, {jedec_fpga: id}), [new RegExp(`FPGA flash of this scope \\(ID ${id}\\)`)], REPORT);
}
if (real) {
  const dump = new Uint8Array(fs.readFileSync(real)), BOARD = /^There is no Re:OWON image for the board of the HDS2102S yet/;
  check("dump of a real scope", "original", backup(dump, BOOT), [BOARD], REPORT);
  check("the same with an unknown bootloader", "unknown", backup(strange(dump), NONE), [BOARD, BOOTLOADER], BOTH);
}
"""


def real_dump():
    """The path of the dump in the main checkout, or None."""
    git = subprocess.run(["git", "-C", HERE, "rev-parse", "--path-format=absolute", "--git-common-dir"], stdout=subprocess.PIPE,
                         stderr=subprocess.DEVNULL, text=True, check=False)
    path = os.path.join(os.path.dirname(git.stdout.strip()), "work", "hds-re", "dump", "cpu.bin")
    return path if git.returncode == 0 and os.path.isfile(path) else None


def main():
    real = real_dump()
    with tempfile.TemporaryDirectory() as folder:
        for layout in ("ours", "original"):
            flash = pty_loader.internal_flash(layout)
            flash[SERIAL_AT:SERIAL_AT + SERIAL_BYTES] = MADE_UP_SERIAL.ljust(SERIAL_BYTES, b"\0")
            with open(os.path.join(folder, layout + ".bin"), "wb") as f:
                f.write(flash)
        subprocess.run([pty_loader.NODE, "-e", CASES, HERE, folder, *([real] if real else [])], check=True, timeout=60)
    print("rl_report_test: gate and serial passed%s" % ("" if real else "; SKIPPED the dump of a real scope: work/hds-re/dump/cpu.bin is not there"))


if __name__ == "__main__":
    if sys.argv[1:]:
        sys.exit("rl_report_test.py takes no argument")
    main()
