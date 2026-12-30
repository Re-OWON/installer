#!/usr/bin/env python3
"""The start of the RAM loader from the PC (rl_start.js, rl_start_node.mjs). rl_start_test.mjs holds the cases on fakes and is run here with
images, release files and what ramloader_header.py says of the images; then the command runs as a Node process with the real serial package
on pseudo terminals, behind which a small fake of the console rows and the program ramloader-host (loader_on_pty.py) answer.
Reads: the files named and the serial package (`npm ci` in installer/cli/; without it or without node the test FAILS, it never skips). Writes:
temporary directories, ramloader/target (the build of the program). Opens no port of a scope.
Exit 0 all passed, 1 not, 2 on an argument. Run: python3 -I installer/cli/rl_start_test.py"""
import json
import os
import pty
import select
import signal
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import tty

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "common"))
import ramloader_header as H  # noqa: E402
import ramloader_header_test as HT  # noqa: E402
from reowon_rig import (  # noqa: E402
    LOADER, loader_image, pin_of, release, tool_copy)
from loader_on_pty import (  # noqa: E402
    NODE, EngineUnit, LoaderOnPty, name_port, running_image, unname_port)
from reowon_test import node, one_sentence  # noqa: E402

# Runs startCommand (from `module`) with the real serial package; only the list of the ports is made here: [path, vendor id, product id] of
# the paths that exist. `module` is a copy of the tool, or a mutated one, so a case can show which check notices a defect.
RUN_JS = """
import {existsSync} from "node:fs";
const [module, dir, ports, ...argv] = process.argv.slice(1);
const {startCommand} = await import(module), {serialBinding} = await import(dir + "/rl_node.mjs");
const real = await serialBinding();
const list = async () => JSON.parse(ports).filter(([path]) => existsSync(path)).map(([path, vendorId, productId]) => ({path, vendorId, productId}));
process.exitCode = await startCommand(argv, {binding: {list, open: (options) => real.open(options)}});
"""

# The original firmware's *IDN? answer, a host-visible format (docs/history/16-usb-scpi.md).
STOCK_IDN = "OWON,HDS307S,12345678,V8.8.2"

# Computes the exact byte stream stock_v8_8_2.js sends for loader.bin, on a recording transport (as stock_v8_8_2_test.py does).
EXPECT_JS = """
const [dir, imagePath] = process.argv.slice(1);
const {default: S} = await import(dir + "/../common/stock_v8_8_2.js"), fs = await import("node:fs");
const image = new Uint8Array(fs.readFileSync(imagePath)), sent = [];
const rig = {send: async (b) => { sent.push(Buffer.from(b)); }, receive: async () => new TextEncoder().encode("OWON,HDS307S,0,V8.8.2")};
await S.launch(rig, image);
process.stdout.write(Buffer.concat(sent).toString("hex"));
"""


def expected_stream(directory):
    """The bytes stock_v8_8_2.js sends for the bare LOADER, written to loader.bin in `directory` (*IDN? of the stream, then all packets)."""
    path = os.path.join(directory, "loader.bin")
    with open(path, "wb") as f:
        f.write(LOADER)
    run = node("--input-type=module", "-e", EXPECT_JS, HERE, path)
    assert run.returncode == 0, run.stderr
    return bytes.fromhex(run.stdout.strip())


# (file, the check of the tool, what a mutant has instead)
NO_IMAGE_CHECK = ("rl_start_node.mjs", "  RLStart.checked(image); ", "  void image; ")
NO_IDN_CHECK = ("rl_start_node.mjs", "const {stream, asked} = await identifyStock(transport, say);",
                'const stream = (await import("../common/stock_v8_8_2.js")).default, asked = null;')


def said_of(data):
    try:
        H.check_loadable(data)
    except H.HeaderError as err:
        return str(err)
    return None


def oracle():
    other_link = bytearray(loader_image(300))
    other_link[8:12] = (0x2000_0000).to_bytes(4, "little")
    make = HT.make_image
    images = [loader_image(300), loader_image(H.MAX_LEN), loader_image(H.MAX_LEN + 4), H.fill(bytes(other_link)), make(), b"", bytes(31),
              make(magic=0x1234_5678), make(fmt=2), make(header_len=28), make(image_length=65), make(entry=0x20),
              make(entry=0x1F), make(entry=0x41), make(entry=0xFFFF_FFFF), make(entry=0)]
    return {"header": {"MAGIC": H.MAGIC, "FORMAT": H.FORMAT, "LINK_ADDR": H.LINK_ADDR, "CRC_AT": H.CRC_AT, "HEADER_LEN": H.LEN, "MAX_LEN": H.MAX_LEN},
            "images": [{"hex": data.hex(), "fault": said_of(data)} for data in images]}


class PtyStarter:
    """The console rows of a starter on a pseudo terminal. `rescue`: its answers name no row (mcu/boot/src/load.rs), else the app's
    (console_ram_loader of mcu/fw/src/console_cmd/ram_loader.rs). RAMLOADGO: `refusal` is answered, else `started()` is called; both
    times the terminal goes, as the port of a scope that restarts or runs the loader. `registers` {number: value}: those of `REG? <n>`, others
    read 0 and `REG <n> <value>` writes them (`reg` of mcu/console/src/reply/bus.rs).
    `heard(line)` is called before a line is answered."""

    def __init__(self, started, rescue=False, refusal=None, registers=None, heard=lambda line: None):
        self.started, self.rescue, self.refusal, self.registers, self.heard = started, rescue, refusal, registers, heard
        self.staged, self.length, self.commands, self.error = bytearray(), None, [], None
        self.master, self.slave = pty.openpty()
        tty.setraw(self.slave)
        self.path = name_port(self.slave)
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.serve, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.stop.set()
        self.thread.join(5)
        self.unplug()
        assert self.error is None, self.error

    def unplug(self):
        unname_port(self.path)
        for fd in (self.slave, self.master):
            if fd is not None:
                os.close(fd)
        self.slave = self.master = None

    def serve(self):
        try:
            pending = b""
            while not self.stop.is_set() and self.master is not None:
                if not select.select([self.master], [], [], 0.05)[0]:
                    continue
                pending += os.read(self.master, 4096)
                while b"\n" in pending and self.master is not None:
                    line, _, pending = pending.partition(b"\n")
                    self.take(line.decode())
        except Exception:  # noqa: BLE001     told by __exit__ in the thread of the test
            self.error = traceback.format_exc()

    def say(self, text):
        os.write(self.master, text.encode() + b"\r\n")

    def take(self, line):
        word, _, rest = line.partition(" ")
        self.commands.append(word)
        self.heard(line)
        if word == "RAMLOAD":
            self.staged, self.length = bytearray(), int(rest)
            self.say("RAMLOAD ok")
        elif word == "RAMLOADW":
            offset, _, data = rest.partition(" ")
            in_order = int(offset, 16) == len(self.staged)
            self.staged += bytes.fromhex(data) if in_order else b""
            self.say("RAMLOADW ok" if in_order else "ERR offset" if self.rescue else "ERR RAMLOADW offset")
        elif word == "RAMLOADGO" and self.refusal:
            self.say(self.refusal)
            time.sleep(0.05)          # REBOOT_DELAY_CYCLES of mcu/fw/src/console_cmd/device.rs: the answer goes out first
            self.unplug()
        elif word == "RAMLOADGO":
            assert len(self.staged) == self.length
            self.unplug()
            self.started()
        elif word == "REG?" and self.registers is not None:
            self.say("%%REG %x %x" % (int(rest), self.registers.get(int(rest), 0)))
        elif word == "REG" and self.registers is not None:
            number, value = map(int, rest.split(" "))
            self.registers[number] = value
            self.say("%%REG %x %x" % (number, value))
        elif word in PART_OFF and self.registers is not None:
            self.say(PART_OFF[word])
        else:
            self.say("ERR syntax")


# The answers of an app whose ADC link is off: mcu/console/src/reply/keys.rs `acq`, mcu/fw/src/console_cmd/adc_link_tests.rs.
PART_OFF = {"ACQ": "ACQ ERR adc sends no samples", "NOTE?": "NOTE - ADC data out of step"}


def start(directory, ports, *args, img=LOADER, change=None):
    """The command with a release file whose loader is `img`, by a copy of the tool whose pin names it; `change` as tool_copy takes it."""
    tool = tool_copy(directory, pin_of(img, running_image()), change)
    module = os.path.join(os.path.dirname(tool), "rl_start_node.mjs")
    return node("--input-type=module", "-e", RUN_JS, module, HERE, json.dumps(ports), "start", release(directory, loader=img)[0], *args)


def whole_tool_line(directory, ports, *args, img=LOADER, change=None):
    """The arguments of node for the command by reowon.mjs itself: the serial package of the copy opens real ports and lists `ports`, as a USB with these scopes would."""
    assert change is None
    listed = json.dumps([dict(zip(("path", "vendorId", "productId"), row)) for row in ports])
    lists = ("rl_node.mjs", "  return serial.autoDetect();",
             "  const real = serial.autoDetect();\n  return {open: (options) => real.open(options), list: async () => (%s).filter((p) => existsSync(p.path))};" % listed)
    tool = tool_copy(directory, pin_of(img, running_image()), lists)
    with open(os.path.join(os.path.dirname(tool), "rl_node.mjs"), "a", encoding="utf-8") as f:
        f.write('import {existsSync} from "node:fs";\n')
    return tool, "start", release(directory, loader=img)[0], *args


def whole_tool(*args, **options):
    return node(*whole_tool_line(*args, **options))


def test_the_cases_on_fakes():
    with tempfile.TemporaryDirectory() as tmp:
        path, good, bad = os.path.join(tmp, "oracle.json"), loader_image(300), bad_crc_image()
        pins = (pin_of(img, running_image()) for img in (good, bad))
        core, bad_core = (os.path.dirname(tool_copy(tmp, pin)) for pin in pins)
        files = {"good": release(tmp, "good.upp", good)[0], "bad": release(tmp, "bad.upp", bad)[0],
                 "toolOfBad": os.path.join(bad_core, "rl_start_node.mjs")}
        with open(path, "w", encoding="utf-8") as f:
            json.dump(oracle() | {"files": files}, f)
        run = node(os.path.join(core, "rl_start_test.mjs"), path)
        print(run.stdout, end="")
        assert run.returncode == 0, run.stderr


def running_unit():
    """A unit whose loader runs already, as on a scope whose loader port is there."""
    unit = EngineUnit()
    unit.start()
    return unit


def assert_one_hello(loader):
    """The tool may send the HELLO again when the reply is late; the loader executes it once and gets nothing else."""
    assert set(loader.kinds) == {"HELLO"} and loader.executed == {"HELLO": 1}, (loader.kinds, loader.executed)


def started_over_a_terminal(rescue, *, by_name):
    """One whole run: the ports found by their USB id, or named on the command line."""
    unit = running_unit()
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        port = os.path.join(tmp, "loader")          # the loader's port: there from the start of the loader on
        with PtyStarter(lambda: os.symlink(loader.path, port), rescue) as starter:
            ports = [] if by_name else [[starter.path, "5345", "1237" if rescue else "1235"], [port, "5345", "1236"]]
            run = start(tmp, ports, *(["--console", starter.path, "--port", port] if by_name else []))
            assert run.returncode == 0, run.stderr
            assert bytes(starter.staged) == LOADER
            assert starter.commands == ["RAMLOAD"] + ["RAMLOADW"] * 8 + ["RAMLOADGO"], starter.commands
        assert "Taking 1000 bytes in 8 lines." in run.stdout and "the %s hands over" % ("rescue" if rescue else "app") in run.stdout, run.stdout
        assert "The loader runs on %s: version" % port in run.stdout, run.stdout
        assert "battery %d mV, chip id %08x." % (unit.battery_mv, unit.chip_id) in run.stdout, run.stdout
        assert_one_hello(loader)


def test_the_rescue_is_found_by_its_usb_id_and_starts_the_loader():
    started_over_a_terminal(rescue=True, by_name=False)


def test_the_app_and_the_loader_on_named_ports():
    started_over_a_terminal(rescue=False, by_name=True)


def test_a_busy_app_whose_port_goes_after_the_answer():
    with tempfile.TemporaryDirectory() as tmp, PtyStarter(None, refusal="ERR RAMLOADGO busy") as starter:
        t0 = time.monotonic()
        run = start(tmp, [[starter.path, "5345", "1235"]])
        assert (run.returncode, run.stderr) == (1, "ERR RAMLOADGO busy\n"), (run.returncode, run.stderr)
        assert time.monotonic() - t0 < 5, "a refusal is told at once"
        assert starter.commands[-1] == "RAMLOADGO"
        starter.thread.join(5)          # ends when the port is gone, 50 ms after the answer
        one_sentence(start(tmp, [[starter.path, "5345", "1235"]]), "No console port of the app was found")       # the port is gone: the next run says so


MODEL_TAG = b"HDS2102S_LS"


class PtyStock:
    """A scope on the original firmware on a pseudo terminal. It answers *IDN? with `idn` (None = silent), records every byte it is sent, and
    when the host closes the port after the stream it hands over to the loader (started()). `fail_after`: leave the bus once this many bytes
    have been sent, so a send fails in the middle of the stream, as the port of a scope that leaves the bus."""

    def __init__(self, started, idn=STOCK_IDN, fail_after=None):
        self.started, self.idn, self.fail_after = started, idn, fail_after
        self.received, self.idn_queries, self.handed_off, self.error = bytearray(), 0, False, None
        self.master, self.slave = pty.openpty()
        tty.setraw(self.slave)
        self.path = name_port(self.slave)
        self.stop = threading.Event()
        self.thread = threading.Thread(target=self.serve, daemon=True)

    def __enter__(self):
        self.thread.start()
        return self

    def __exit__(self, *_exc):
        self.stop.set()
        self.thread.join(5)
        self.unplug()
        assert self.error is None, self.error

    def unplug(self):
        unname_port(self.path)
        for fd in (self.slave, self.master):
            if fd is not None:
                os.close(fd)
        self.slave = self.master = None

    def serve(self):
        try:
            while not self.stop.is_set() and self.master is not None:
                if not select.select([self.master], [], [], 0.05)[0]:
                    continue
                try:
                    data = os.read(self.master, 4096)
                except OSError:
                    break                 # the host closed the port after the stream
                if not data:
                    break
                if self.slave is not None:
                    os.close(self.slave)  # our own end: once the host holds the port, drop it so the host's close reaches the master as EOF
                    self.slave = None
                self.take(data)
        except Exception:  # noqa: BLE001     told by __exit__ in the thread of the test
            self.error = traceback.format_exc()
        self.handoff()

    def take(self, data):
        self.received += data
        if data == b"*IDN?":
            self.idn_queries += 1
            if self.idn is not None:
                os.write(self.master, self.idn.encode())
            return
        if data == b":MODel?":             # docs/reverse-engineering/devices/firmware.md: `:MODel?` answers the tag
            os.write(self.master, MODEL_TAG)
            return
        if self.fail_after is not None and len(self.received) >= self.fail_after:
            self.unplug()

    def handoff(self):
        if self.handed_off or self.stop.is_set():
            return
        self.handed_off = True
        self.unplug()
        self.started()


def run_stock(tmp, loader, *, idn=STOCK_IDN, fail_after=None, ports="id", img=LOADER, change=None, more=(), tool=start):
    """One whole `start` of a scope on the original firmware over a pty; returns the run, the fake scope, the loader's port. `ports`: "id" the starter and the
    loader are found by their USB id, "named" both named on the command line, "no-loader" the loader is never offered after the stream."""
    loader_port = os.path.join(tmp, "loader")
    reach = ports != "no-loader"
    started = (lambda: os.symlink(loader.path, loader_port)) if reach else (lambda: None)
    with PtyStock(started, idn=idn, fail_after=fail_after) as stock:
        stock_row, loader_row = [stock.path, "5345", "1234"], [loader_port, "5345", "1236"]
        if ports == "named":
            port_list, args = [stock_row], ["--console", stock.path, "--port", loader_port]
        else:
            port_list, args = [stock_row] + ([loader_row] if reach else []), []
        run = tool(tmp, port_list, *args, *more, img=img, change=change)
    return run, stock, loader_port


def assert_streamed_to_the_loader(run, stock, loader, unit, loader_port, tmp):
    assert run.returncode == 0, run.stderr
    assert stock.idn_queries == 2, stock.idn_queries                       # the check that picks the module, then the module's own
    assert bytes(stock.received) == b"*IDN?" + expected_stream(tmp), (len(stock.received), run.stderr)
    assert "The loader runs on %s: version" % loader_port in run.stdout, run.stdout
    assert "battery %d mV, chip id %08x." % (unit.battery_mv, unit.chip_id) in run.stdout, run.stdout
    assert_one_hello(loader)


def test_the_original_firmware_is_found_by_its_usb_id_and_streamed():
    unit = running_unit()
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        run, stock, port = run_stock(tmp, loader)
        assert_streamed_to_the_loader(run, stock, loader, unit, port, tmp)


def test_the_original_firmware_on_named_ports():
    unit = running_unit()
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(unit) as loader:
        run, stock, port = run_stock(tmp, loader, ports="named")
        assert_streamed_to_the_loader(run, stock, loader, unit, port, tmp)


def test_a_dry_run_names_the_original_firmware_and_opens_nothing():
    with tempfile.TemporaryDirectory() as tmp:
        port = os.path.join(tmp, "stock")
        open(port, "wb").close()
        run = start(tmp, [[port, "5345", "1234"]], "--dry")
        assert run.returncode == 0, run.stderr
        assert "Starter: the scope with the original firmware, port %s." % port in run.stdout, run.stdout


def test_a_model_that_was_not_tried_is_told_before_the_stream_and_started():
    """The fault: the owner of another model starts an untried run without a word, or a model with the same app is turned away."""
    lvds = "yet, so nothing is written to the scope. Take a backup: report.txt comes with it."
    for model, version, board in ("HDS242", "V8.8.2", False), ("HDS310S", "V4.7.1", True), ("HDS2202S", "V2.5.1", True):
        with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
            run, stock, _ = run_stock(tmp, loader, idn=f"OWON,{model},0001,{version}")
            assert run.returncode == 0, run.stderr
            note = run.stdout.index(f"This installer has not been tried on a real {model} yet.")
            assert note < run.stdout.index("stream: ") and (lvds in run.stdout) == board, run.stdout
            assert bytes(stock.received) == b"*IDN?:MODel?" + expected_stream(tmp), len(stock.received)


def test_a_start_with_a_backup_leaves_a_report_without_the_serial_number():
    """The fault: the owner sends a report that lacks what his scope answered, or one that tells his serial number."""
    serial = "88887777"
    for model, version, tag in ("HDS2102S", "V4.7.1", "HDS2102S_LS"), ("HDS307S", "V8.8.2", "not asked in this run"):
        with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit("original")) as loader:
            folder = os.path.join(tmp, "backup")
            run, stock, _ = run_stock(tmp, loader, idn=f"OWON,{model},{serial},{version}", more=("--backup", folder), tool=whole_tool)
            assert run.returncode == 0, run.stderr
            assert os.path.exists(os.path.join(folder, "manifest.json")) and "report.txt is beside them." in run.stdout, run.stdout
            with open(os.path.join(folder, "report.txt")) as f:
                report = f.read()
            assert f"*IDN?: OWON,{model},(serial number removed),{version}\n:MODel?: {tag}\nVersion: {version}\n" in report, report
            assert "\nBootloader: CRC-32 " in report and "\nFPGA image: CRC-32 " in report, report
            assert serial not in report, report
            assert f'*IDN? reply: "OWON,{model},(serial number removed),{version}"' in run.stdout and serial not in run.stdout + run.stderr, run.stdout


def test_a_start_with_a_backup_on_the_board_with_the_adc_link_reports_the_link():
    """The fault: the owner of a scope with a broken ADC link sends a report that does not say what the link does. Runs for about 50 s, the time of the reading."""
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(running_unit()) as loader:
        port, folder = os.path.join(tmp, "loader"), os.path.join(tmp, "backup")
        with PtyStarter(lambda: os.symlink(loader.path, port), registers={5: 0x0100, 225: 5}) as starter:
            run = whole_tool(tmp, [[starter.path, "5345", "1235"], [port, "5345", "1236"]], "--backup", folder)
        assert run.returncode == 0, run.stderr
        assert "Reading the link to the ADC for report.txt. This takes about 20 seconds." in run.stdout and "This takes about 40 seconds." in run.stdout, run.stdout
        with open(os.path.join(folder, "report.txt")) as f:
            section = f.read().split("\nADC link: ")[1]
        assert "\nREG? 5 -> %REG 5 100\n" in section and section.count("\nREG? 225 -> %REG e1 5") == 67, section
        assert "\nGood delays: none. Locked, but not good: 0, 1, 2, 3, 4, 5, 6, 7.\n" in section, section
        assert "\nlane 7 of group B: stuck at 0\n" in section and starter.registers[228] == 0x827D, section
        assert "\nState of the scope part: off.\n" in section and "SCReen" not in section, section


def test_a_stop_while_the_lanes_are_tested_puts_the_test_pattern_and_the_lane_pick_back():
    """The fault: Ctrl-C leaves the ADC with a pattern on which every start of its link fails. Runs for about 50 s, the time of the reading;
    the 9 starts of the ADC before the lane test are 83 lines each."""
    with tempfile.TemporaryDirectory() as tmp:
        tool, folder = [], os.path.join(tmp, "backup")
        registers = {5: 0x0100, 225: 5}
        with PtyStarter(lambda: None, registers=registers, heard=lambda line: line == "REG 228 52428" and tool[0].send_signal(signal.SIGINT)) as starter:
            line = whole_tool_line(tmp, [[starter.path, "5345", "1235"]], "--backup", folder)
            with subprocess.Popen([NODE, *line], stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True) as run:
                tool.append(run)
                try:
                    _, told = run.communicate(timeout=60)
                finally:
                    run.kill()
        assert (run.returncode, told) == (1, "Stopped: the loader was not started, the scope runs as before.\n"), (run.returncode, told)
        assert [registers[n] for n in (228, 229, 226)] == [0x827D, 0x370, 0], registers
        assert starter.commands.count("REG") < 9 * 83 + 30 and "RAMLOAD" not in starter.commands and not os.path.exists(folder), starter.commands


def test_an_older_original_firmware_is_told_the_way_before_any_packet():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        run, stock, _ = run_stock(tmp, loader, idn="OWON,HDS307S,0001,V8.5.0")
        one_sentence(run, "The scope runs the original firmware V8.5.0. The loader starts only from V8.8.2: update the scope to it first. The file: ",
                     "5. After the update, connect again.")
        assert bytes(stock.received) == b"*IDN?" and stock.idn_queries == 1, stock.received
        assert loader.kinds == [], loader.kinds


# The fault: the owner of a scope that the loader cannot start on is left without the way to tell us of it.
def test_an_original_firmware_without_a_way_is_told_before_any_packet():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        run, stock, _ = run_stock(tmp, loader, idn="OWON,HDS2102S,0001,V3.0.1")
        one_sentence(run, "The scope runs the original firmware V3.0.1. The loader starts only from V4.7.1, and there is no way to start it from this version: ",
                     "Please open an issue at https://github.com/Re-OWON/firmware/issues with the model, the version and a photo of the circuit board.")
        assert bytes(stock.received) == b"*IDN?" and loader.kinds == [], stock.received


def test_a_scope_that_does_not_answer_idn_is_told_before_any_packet():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        run, stock, _ = run_stock(tmp, loader, idn=None)
        one_sentence(run, "did not answer *IDN?")
        assert bytes(stock.received) == b"*IDN?" and loader.kinds == [], stock.received


def test_the_stock_port_that_goes_in_the_middle_ends_the_run():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        run, stock, _ = run_stock(tmp, loader, fail_after=2000)
        one_sentence(run, "stopped taking the loader stream")
        assert 2000 <= len(stock.received) < len(b"*IDN?" + expected_stream(tmp)), len(stock.received)
        assert loader.kinds == [], loader.kinds


def test_the_loader_is_not_seen_in_time():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        run, _, _ = run_stock(tmp, loader, ports="no-loader")
        one_sentence(run, "did not appear within 20 s", "switch the scope off and on again")


def bad_crc_image():
    """An image of the form (magic, length) that stock_v8_8_2.js takes, with a wrong CRC that RLStart.checked refuses."""
    data = bytearray(LOADER)
    data[H.CRC_AT] ^= 1
    return bytes(data)


def test_a_bad_image_is_refused_before_the_port_is_opened():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        run, stock, _ = run_stock(tmp, loader, img=bad_crc_image())
        one_sentence(run, "not a loader image")
        assert bytes(stock.received) == b"" and stock.idn_queries == 0 and loader.kinds == [], stock.received


def test_a_mutant_without_the_image_check_is_caught():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        run, stock, _ = run_stock(tmp, loader, img=bad_crc_image(), change=NO_IMAGE_CHECK)
        assert run.returncode == 0 and len(stock.received) > 100, (run.returncode, len(stock.received))  # streamed a bad image, as the check prevents


def test_a_mutant_without_the_idn_check_is_caught():
    with tempfile.TemporaryDirectory() as tmp, LoaderOnPty(EngineUnit()) as loader:
        run, stock, _ = run_stock(tmp, loader, idn="OWON,HDS307S,0001,Re:OWON-0.1", change=NO_IDN_CHECK)
        assert run.returncode == 0 and len(stock.received) > 100, (run.returncode, len(stock.received))  # streamed to the wrong firmware


def main():
    if len(sys.argv) > 1:
        print(__doc__, file=sys.stderr)
        return 2
    if NODE is None:
        print("FAIL: node is not installed; rl_start_test.py runs rl_start_node.mjs and never skips")
        return 1
    tests = [(name, fn) for name, fn in globals().items() if name.startswith("test_")]
    failed = 0
    for name, fn in tests:
        t0 = time.monotonic()
        try:
            fn()
            print("ok   %-75s %.2f s" % (name, time.monotonic() - t0))
        except Exception:  # noqa: BLE001     every case is run and told
            failed += 1
            print("FAIL %s\n%s" % (name, traceback.format_exc()))
    print("rl_start_test: %d of %d tests passed" % (len(tests) - failed, len(tests)))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
