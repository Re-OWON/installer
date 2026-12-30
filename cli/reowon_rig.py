"""What the tests of the command line tool (reowon.mjs) share: a copy of the tool with a ramloader.pin of its own, and a release file whose
loader that pin names. A library; it writes only into the directories it is given and into one temporary directory per process."""
import atexit
import contextlib
import functools
import hashlib
import os
import re
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "common"))
sys.path.insert(0, os.path.join(HERE, "..", "firmware", "toolchain", "package"))
import ramloader_header as H  # noqa: E402
import ramloader_header_test as HT  # noqa: E402
import ramloader_pin as P  # noqa: E402
import update_file  # noqa: E402
from loader_on_pty import made_up_app  # noqa: E402
from rl_session_rig import make_upp  # noqa: E402


TOOL_FILE = re.compile(r"(adc_start|rl_|reowon|stock_).*\.m?js")


def loader_image(length=1000):
    return H.fill(HT.make_image(length=length))


LOADER = loader_image()


def pin_of(loader, image):
    """The pin line of the release with `loader`; `image`: the numbers of the loader that runs."""
    return P.pin_text(hashlib.sha256(loader).hexdigest(), image)


def tool_copy(directory, pin, change=None):
    """The files of the tool in a new directory below `directory`, with the text `pin` as ramloader.pin (None: no such file); gives the path
    of reowon.mjs. `change`: (file, text that stands in it once, text instead of it)."""
    top = tempfile.mkdtemp(prefix="tool.", dir=directory)
    place = {}
    for part in ("common", "cli"):
        os.mkdir(os.path.join(top, part))
        for name in os.listdir(os.path.join(HERE, "..", part)):
            if TOOL_FILE.fullmatch(name):
                place[name] = shutil.copy(os.path.join(HERE, "..", part, name), os.path.join(top, part))
    os.symlink(os.path.join(HERE, "node_modules"), os.path.join(top, "cli", "node_modules"))
    if pin is not None:
        with open(os.path.join(top, "common", "ramloader.pin"), "w", encoding="utf-8") as f:
            f.write(pin + "\n")
    if change is not None:
        name, good, bad = change
        with open(place[name], encoding="utf-8") as f:
            source = f.read()
        assert source.count(good) == 1, (name, good, source.count(good))
        with open(place[name], "w", encoding="utf-8") as f:
            f.write(source.replace(good, bad))
    return place["reowon.mjs"]


@contextlib.contextmanager
def changed_tool(name, good, bad, image):
    """A copy of the tool for LOADER and the running `image` in which the text `good` of the file `name` is `bad`."""
    with tempfile.TemporaryDirectory() as tmp:
        yield tool_copy(tmp, pin_of(LOADER, image), (name, good, bad))


@functools.cache
def pinned_tool(image):
    """The copy of the unchanged tool for LOADER and the running `image` that the cases of one process share."""
    directory = tempfile.TemporaryDirectory()
    atexit.register(directory.cleanup)
    return tool_copy(directory.name, pin_of(LOADER, image))


CORE = "../../installer/"      # how a script two directories below the tree names the directory that holds common/ and cli/


def script_beside_tool(image, script, good="", bad=""):
    """A copy of the file `script`, which imports the core from CORE, beside the copy of pinned_tool: it uses that core and pin. The text
    `good`, which stands in it once, is `bad`."""
    with open(script, encoding="utf-8") as f:
        source = f.read()
    assert not good or source.count(good) == 1, (script, good, source.count(good))
    assert CORE in source, (script, CORE)
    source = source.replace(CORE, "../")
    path = os.path.join(tempfile.mkdtemp(prefix="beside.", dir=os.path.dirname(os.path.dirname(pinned_tool(image)))), os.path.basename(script))
    with open(path, "w", encoding="utf-8") as f:
        f.write(source.replace(good, bad) if good else source)
    return path


def release(directory, name="REOWON.UPP", loader=LOADER, board="parallel", app_bytes=9000):
    """A release file with `loader` and an app of that length for the scopes with `board`: its path and {area: bytes} of what an install writes."""
    path, _app, _fpga = make_upp(directory, name, app=made_up_app(app_bytes, 32), loader=loader, board=board)
    with open(path, "rb") as f:
        parts = update_file.parse(f.read())
    return path, {"boot": parts.bootloader, "app": parts.app, "fpga_b": parts.restore, "fpga_a": parts.fpga.image}
