"""A Session of the JavaScript core (rl_session.js) on the program ramloader-host, for rl_session_test.py. The Session runs in a Node
process; its port is in this process (LoaderPort, a virtual clock) and leads to the protocol and the write engine of the loader image over
chip files (loader_on_pty.py builds and runs them). Reads: the core, ramloader/. Writes: temporary directories. A library."""
import functools
import json
import os
import random
import shutil
import struct
import subprocess
import sys
import tempfile
import threading

HERE = os.path.dirname(os.path.abspath(__file__))
INSTALLER = os.path.dirname(HERE)
sys.path[:0] = [HERE] + [os.path.join(HERE, "..", "firmware", "toolchain", tool) for tool in ("flash", "package")]
import flashmap  # noqa: E402
import loader_on_pty as L  # noqa: E402
import update_file  # noqa: E402
from loader_on_pty import made_up_app, made_up_bootloader, made_up_fpga  # noqa: E402

NODE = shutil.which("node")
NODE_SECONDS = 60
CORE_FILES = ("common/rl_wire.js", "common/rl_boards.js", "common/rl_session.js", "cli/rl_node.mjs")      # below the directory `core`
# ramloader/README.md "Data piece": area, flags, start, offset, total length and CRC-32;
# the data follows
PIECE_HEAD = struct.Struct("<BBIIII")
# offset in bytes of a piece in the second block of an FPGA image
HALF = 70 * 1004


def made_up(n, seed=5):
    return random.Random(seed).randbytes(n)


# One JSON line per message. Python sends {op, args}; until the answer {done} or {error} comes, each
# {call, args} of the Session's port is answered with {value, clock}, or {lost, clock} for a port
# that does not open.
SESSION_JS = """
const [dir, pinJson] = process.argv.slice(1), pin = JSON.parse(pinJson);
const {createInterface} = await import("node:readline"), {readFileSync} = await import("node:fs");
const {DiskFolder, NodeSerialPort} = await import(dir + "/cli/rl_node.mjs");
const {default: W} = await import(dir + "/common/rl_wire.js"), {default: S} = await import(dir + "/common/rl_session.js");
const lines = createInterface({input: process.stdin})[Symbol.asyncIterator]();
const tell = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
let clock = 0;
const call = async (name, ...args) => {
  tell({call: name, args});
  const reply = JSON.parse((await lines.next()).value);
  clock = reply.clock;
  if (reply.lost) throw new W.LinkLost(reply.lost);
  return reply.value;
};
const port = {
  send: (bytes) => call("send", Buffer.from(bytes).toString("hex")),
  receive: async (ms) => new Uint8Array(Buffer.from(await call("receive", ms / 1000), "hex")),
  now: () => clock, sleep: (s) => call("sleep", s), reopen: () => call("reopen"), loaderPin: () => W.parsePin(pin),
};
const s = new S.Session(port, port), read = (path) => new Uint8Array(readFileSync(path));
const list = (files) => Object.entries(files).map(([area, path]) => ({area, name: path.split("/").at(-1), blob: read(path)}));
const nodePort = async (serial) => { const p = new NodeSerialPort({open: async () => serial}, "port"); await p.reopen(); return p; };
const gone = {write: async () => { throw new Error("gone"); }, read: async () => { throw new Error("gone"); }, close: async () => {}};
const ops = {
  // the message of each lost link of the tool's port, and what the sentence after a silent
  // confirmation makes of it
  lostLinks: () => Promise.all([async () => (await nodePort(gone)).send(new Uint8Array(1)), async () => (await nodePort(gone)).receive(100),
    async () => new NodeSerialPort({}).receive(100)].map((step) => step().catch((err) => [err.message, W.UNKNOWN_AFTER_COMMIT(err.fact)]))),
  constants: () => ({order: S.INSTALL_ORDER, access: S.INSTALLED_ACCESS, bootloaderMax: S.BOOTLOADER_MAX, record: S.APP_RECORD, ram: S.RAM,
    names: S.BACKUP_NAMES, fpgaHeld: S.FPGA_HELD, readOnly: W.ACCESS.READ_ONLY}),
  ownFpgaImages: (heads) => heads.map((head) => S.isOwnFpgaImage(new Uint8Array(Buffer.from(head, "hex")))),
  connect: async () => { await s.connect(); },
  ask: async (kind, payload) => { await s.ask(kind, new Uint8Array(Buffer.from(payload, "hex"))); },
  image: () => s.link.image(),
  look: async (area, offset, length) => ({data: Buffer.from(await s.read(area, offset, length)).toString("hex"),
    crc: await s.crc(area, offset, length), phase: (await s.status()).phase}),
  backup: (folder) => s.backup(new DiskFolder(folder)),
  prove: async (folder) => s.prove(await S.verifyBackup(await new DiskFolder(folder).readAll(), s.hello, folder)),
  plan: (files, unfreeze) => s.planUpdate(list(files), unfreeze).map((item) => item.area),
  update: (files, unfreeze) => s.update(s.planUpdate(list(files), unfreeze)),
  updateUnplanned: (files) => s.update(list(files).map(({area, blob}) => ({area, data: blob}))),
  uppAreas: (path) => S.updateFileAreas(path.split("/").at(-1), read(path)),
  boot: (path) => s.bootImage(read(path)),
  write: (area, path) => s.writeArea(area, read(path)),
  stream: (command, area, path) => s.stream(command, area, 0, 0, read(path)),
  // whether the loader takes each head as the start of an image for slot A
  checked: async (heads) => {
    const taken = [];
    for (const head of heads) {
      try { await s.stream("CHECK", "fpga_a", 0, 0, new Uint8Array(Buffer.from(head, "hex"))); taken.push(true); } catch (err) {
        if (!(err instanceof W.Refused)) throw err;
        taken.push(false);
      }
    }
    return taken;
  },
  setInstalled: (value) => { s.installed = value; },
  state: () => ({layout: s.layout(), helloLayout: s.hello.layout(), installed: s.installed, proof: s.proofCrc,
    unfinished: s.hello.unfinishedNames(), access: Object.fromEntries(Object.values(s.hello.areas).map((r) => [W.AREA_NAMES[r.code], r.access]))}),
};
for (;;) {
  const line = await lines.next();
  if (line.done) break;
  const {op, args} = JSON.parse(line.value);
  try { tell({done: (await ops[op](...args)) ?? null}); } catch (err) {
    const kinds = [];
    for (let k = err.constructor; k && k.name; k = Object.getPrototypeOf(k)) kinds.push(k.name);
    tell({error: {kinds, message: err.message}});
  }
}
"""


class CoreError(Exception):
    """What the core threw; `kinds`: its class and the classes above it."""

    def __init__(self, kinds, message):
        super().__init__(message)
        self.kinds = kinds


def refusal(frame, reason, detail=0):
    """The refusal of the request that `frame` is, or is the reply to."""
    code = {name: code for code, name in L.wire().REASONS.items()}[reason]
    at, kind = len(L.wire().SYNC), L.kind_code(frame) & ~L.wire().REPLY_FLAG
    return L.with_payload(frame[:at] + bytes([L.wire().ERROR_KIND]) + frame[at + 1:], struct.pack("<BBI", code, kind, detail))


class LoaderPort(L.LoaderOnPty):
    """The loader of `unit` behind the port of the Session, with a virtual clock instead of a terminal. `on_request(kind name, frame)` gives
    the frame that reaches the loader, None for a lost one; `on_reply`: see PtyPort. `seconds(kind name, changes)`: how long the loader works
    at a request that made these changes of the flash. `down`: nothing passes until the port is opened again (`reopened` counts it), which
    `reopen_fails` refuses. A loader whose power went in a COMMIT is started again at once."""

    def __init__(self, unit):
        super().__init__(unit)
        self.unplug()
        self.on_request, self.seconds = lambda name, frame: frame, lambda name, changes: 0.0
        self.clock, self.busy_until, self.waiting = 0.0, 0.0, []
        self.down, self.reopen_fails, self.reopened = False, False, 0

    def send(self, frame):
        frame = None if self.down else self.on_request(L.wire().KIND_NAMES[L.kind_code(frame)], frame)
        if frame is None:
            return
        if L.with_payload(frame, L.payload_of(frame)) != frame:
            assert self.unit.deliver(frame) == b"", "a reply to a damaged request"
            return
        repeated, self.changes_before = frame == self.previous, len(self.unit.changes)
        self.busy_until = max(self.clock, self.busy_until)
        self.works = not repeated
        self.answer(frame)
        if self.unit.end == "power cut":
            self.unit.restart()

    def reply(self, frame):
        name = self.kinds[-1]
        if self.works:
            self.busy_until += self.seconds(name, self.unit.changes[self.changes_before:])
        frame = self.on_reply(name, frame, self.kinds.count(name))
        if frame is not None:
            self.waiting.append((self.busy_until, frame))
        return True

    def refuse(self, request, reason, detail=0):
        """Answers `request` in the place of the loader, which never sees it; for `on_request`."""
        self.waiting.append((self.clock, refusal(request, reason, detail)))

    def receive(self, seconds):
        until = self.clock + seconds
        if self.waiting and self.waiting[0][0] <= until:
            ready, frame = self.waiting.pop(0)
            self.clock = max(self.clock, ready)
            return frame
        self.clock = until
        return b""

    def sleep(self, seconds):
        self.clock += seconds

    def reopen(self):
        if self.reopen_fails:
            raise OSError("the port is not there")
        self.down, self.waiting = False, []
        self.reopened += 1


def changed_unit(layout="ours", chip_id=None, **bytes_at):
    """A unit with one other byte at each `area=offset`, or with another chip id."""
    unit = L.EngineUnit(layout)
    for area, at in bytes_at.items():
        unit.put(area, at, bytes([unit.bytes_of(area, at, 1)[0] ^ 1]))
    if chip_id is not None:
        unit.set(chip_id="0x%08X" % chip_id)
    return unit


def unit_of(layout):
    """"unknown": the original bootloader with one other byte."""
    return changed_unit("original", boot=0x200) if layout == "unknown" else L.EngineUnit(layout)


@functools.cache
def backup_of(layout):
    """The backup of a unit of this layout as it is at its start: every such unit has the same contents."""
    directory = tempfile.TemporaryDirectory()
    with Core(layout) as core:
        core.backup(os.path.join(directory.name, "b"))
    return directory


def copy_core(directory):
    """The CORE_FILES at their places below `directory`, for a case that changes one of them."""
    for file in CORE_FILES:
        os.makedirs(os.path.dirname(os.path.join(directory, file)), exist_ok=True)
        shutil.copy(os.path.join(INSTALLER, file), os.path.join(directory, file))


class Core:
    """A Session of the CORE_FILES in directory `core` on a unit, connected; `core.update(...)` runs that op of SESSION_JS. `unit`: a layout, or
    a unit, which ends with the Session unless `keep_unit`. `pin`: the pin line the Session
    goes by, that of the running image unless it is changed before the start; None: no pin."""

    def __init__(self, unit="ours", core=INSTALLER, keep_unit=False):
        self.unit = unit_of(unit) if isinstance(unit, str) else unit
        self.start_layout = self.unit.layout()
        self.port = LoaderPort(self.unit)
        self.core, self.keep_unit = core, keep_unit
        self.pin = json.dumps(L.loader_pin(L.build_program()))

    def __enter__(self):
        self.node = subprocess.Popen([NODE, "--input-type=module", "-e", SESSION_JS, self.core, json.dumps(self.pin)], stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, text=True)
        self.watchdog = threading.Timer(NODE_SECONDS, self.node.kill)
        self.watchdog.start()
        self.connect()
        return self

    def __exit__(self, *_exc):
        self.node.stdin.close()
        self.node.wait(NODE_SECONDS)
        self.watchdog.cancel()
        self.node.stdout.close()
        if not self.keep_unit:
            self.unit.close()

    def __getattr__(self, op):
        return lambda *args: self.run(op, args)

    def tell(self, message):
        self.node.stdin.write(json.dumps(message) + "\n")
        self.node.stdin.flush()

    def run(self, op, args):
        self.tell({"op": op, "args": args})
        while True:
            line = self.node.stdout.readline()
            assert line, "the Node process ended in %s" % op
            message = json.loads(line)
            if "call" not in message:
                break
            self.tell(self.serve(message["call"], *message["args"]) | {"clock": self.port.clock})
        if "error" in message:
            raise CoreError(message["error"]["kinds"], message["error"]["message"])
        return message["done"]

    def serve(self, name, *args):
        if name == "send":
            self.port.send(bytes.fromhex(args[0]))
        elif name == "receive":
            return {"value": self.port.receive(args[0]).hex()}
        elif name == "sleep":
            self.port.sleep(args[0])
        else:
            try:
                self.port.reopen()
            except OSError as err:
                return {"lost": "The serial port cannot be opened (%s)." % err}
        return {"value": None}

    def proven(self):
        """The loader has the proof of a backup of the unit as it was made."""
        self.prove(os.path.join(backup_of(self.start_layout).name, "b"))
        return self

    def ran(self, *kinds):
        return [self.port.executed[kind] for kind in kinds]


def raises(kind, fn, *words):
    """The exception `fn` raises must be `kind`, one line long, and hold every word."""
    try:
        fn()
    except kind as err:
        text = str(err)
        assert "\n" not in text and text.endswith("."), "not one plain sentence: %r" % text
        for word in words:
            assert word in text, "%r not in %r" % (word, text)
        return err
    raise AssertionError("no %s" % kind.__name__)


def refused(fn, *words, kind="Failure"):
    err = raises(CoreError, fn, *words)
    assert kind in err.kinds, (err.kinds, str(err))
    return err


def save(tmp, **files):
    """Writes the bytes of each area to a file of its own in `tmp`; answers area -> path in the order given."""
    paths = {}
    for area, data in files.items():
        paths[area] = os.path.join(tmp, area + ".bin")
        with open(paths[area], "wb") as f:
            f.write(data)
    return paths


def content(path):
    with open(path, "rb") as f:
        return f.read()


def small_install(tmp, seed):
    return save(tmp, boot=made_up_bootloader(5000, seed), app=made_up_app(3000, seed + 1))


def make_upp(tmp, name="REOWON.UPP", load_address=flashmap.APP_BASE, app=made_up_app(3000, 21), loader=made_up(900, 23), board="parallel"):
    """An update file for the scopes with `board`: its path, app and FPGA image."""
    image = made_up_fpga(70000, 22)
    path = os.path.join(tmp, name)
    with open(path, "wb") as f:
        f.write(update_file.build(update_file.Package("0123456789abcdef" * 2 + "01234567", load_address, loader, made_up_bootloader(5000, 5),
                                                      app, update_file.Fpga(image, 0x1234, 3), made_up_fpga(30000, 24), board)))
    return path, app, image


# ---- faults of the link
def offset_of(frame):
    """Where in its stream the piece `frame` begins."""
    return PIECE_HEAD.unpack_from(L.payload_of(frame))[3]


def cut_in_write(port, offset=HALF):
    """The link goes at the first piece of a WRITE at `offset` or behind it: the loader does not get that piece. Once."""
    cuts = []

    def request(name, frame):
        if name == "WRITE" and offset_of(frame) >= offset and not cuts:
            cuts.append(frame)
            port.down = True
            return None
        return frame
    port.on_request = request


def wrong_byte(port, kind, offset):
    """The piece of a `kind` stream at `offset` reaches the loader as a good frame with one other data byte. Once."""
    done = []

    def request(name, frame):
        if name == kind and offset_of(frame) == offset and not done:
            done.append(frame)
            data = bytearray(L.payload_of(frame))
            data[PIECE_HEAD.size] ^= 1
            return L.with_payload(frame, bytes(data))
        return frame
    port.on_request = request


def flip_bit(frame):
    """A damaged frame: a bit of its payload, so its CRC-32 is wrong."""
    at = L.wire().HEADER_LEN
    return frame[:at] + bytes([frame[at] ^ 1]) + frame[at + 1:]


def battery_after_commit(core, reading):
    def reply(name, frame, _count):
        if name == "COMMIT":
            core.unit.set(battery_mv=reading)
        return frame
    core.port.on_reply = reply


def erased(unit, chip):
    return [at for what, where, at, _length in unit.changes if (what, where) == ("erase", chip)]
