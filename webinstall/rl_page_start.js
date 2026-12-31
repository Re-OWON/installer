"use strict";
/* The start of the loader from the web page: which program is on a chosen port, the newest release on the server of the page, whether a
   chosen loader file is the one of the page, and rl_start.js run over a Web Serial port. Loaded after rl_wire.js, rl_session.js and rl_start.js, before rl_page_port.js and rl_page_state.js. */
const RLPageStart = ((wire, session, starter, stock, StockTransport) => {
const {USB, Failure, reasonOf, parsePin, sha256Hex} = wire;
const {START, STARTERS, checked, askLink, connectLoader, reachLoader, start} = starter;
const {STOCK_PRODUCT, UPDATE_GUIDE, updateFileName, stopSentence, askStock, identifyStock, updateFileText} = stock;

const WRONG_LOADER_FILE = "The loader in this file is not the one of this page: take the page and the file of the same release.";

// What the browser offers at Connect: the loader, the two programs that start it, and a scope on the original firmware.
const SERIAL_FILTERS = [{usbVendorId: USB.vendor, usbProductId: USB.product},
  ...Object.values(STARTERS).map(({usb}) => ({usbVendorId: usb.vendor, usbProductId: usb.product})),
  {usbVendorId: USB.vendor, usbProductId: STOCK_PRODUCT}];

// The program on a port of the browser: "original" (a scope on the original firmware), "app" or "rescue" (the keys of STARTERS), or "loader".
function programOn(port) {
  const {usbProductId} = port.getInfo();
  if (usbProductId === STOCK_PRODUCT) return "original";
  const found = Object.entries(STARTERS).find(([, {usb}]) => usb.product === usbProductId);
  return found ? found[0] : "loader";
}

// The loader ports that the user has allowed and that are plugged in now.
async function loaderPorts(serial) {
  return (await serial.getPorts()).filter((port) => port.getInfo().usbVendorId === USB.vendor && port.getInfo().usbProductId === USB.product);
}

// Why this file cannot be started by a page with the pin line `pin`, as a sentence, or null.
async function loaderFileFault(image, pin) {
  try {
    checked(image);
    parsePin(pin);
  } catch (err) {
    if (err instanceof Failure) return err.message;
    throw err;
  }
  return (await sha256Hex(image)) === JSON.parse(pin).sha256 ? null : WRONG_LOADER_FILE;
}

// Where the newest release lies on the server that the page came from: a browser loads no release file from github.com.
const RELEASE_FOLDER = "/firmware/";
const ANSWER_WITHIN_MS = 60000;                     // the page is busy meanwhile
const NOT_THE_RELEASE = "The release file from the web is damaged or not complete, so the page does not use it.";

// `get` is the fetch of the browser. Nothing is taken from its cache: an old copy of one file does not fit a new manifest.
async function loadedBytes(name, get) {
  try {
    const answer = await get(RELEASE_FOLDER + name, {cache: "no-store", signal: AbortSignal.timeout(ANSWER_WITHIN_MS)});
    if (!answer.ok) throw new Error(`${name}: error ${answer.status}`);
    return new Uint8Array(await answer.arrayBuffer());
  } catch (err) { throw new Failure(`The release file could not be loaded from the web (${reasonOf(err)}).`); }
}

// The rows of a list in the manifest, each with the board by its name in BOARDS.
const rowsOf = (list) => (Array.isArray(list) ? list : []).filter(Boolean).map((row) => ({...row, board: session.boardNamed(row.board)}));

/* The newest release as its manifest names it. `rows`: board -> the row of its file, {name, length, sha256}, for each board that BOARDS and
   the release both have, whatever the name of the file; two rows of one board are a Failure; `packages`: its list loader_packages, or none. A Failure when a manifest or a file does not come, or a file is not the one of the manifest. */
class WebRelease {
  static async open(get) {
    const text = new TextDecoder().decode(await loadedBytes("manifest.json", get));
    let manifest;
    try { manifest = JSON.parse(text); } catch { throw new Failure(NOT_THE_RELEASE); }
    const {app_build: version, files, loader_packages: packages} = manifest || {}, listed = rowsOf(files);
    const found = Object.keys(session.BOARDS).flatMap((board) => listed.filter((row) => row.board === board));
    const rows = Object.fromEntries(found.map((row) => [row.board, row]));
    if (!version || !found.length || found.length !== Object.keys(rows).length) throw new Failure(NOT_THE_RELEASE);
    return new WebRelease(get, version, rows, rowsOf(packages));
  }

  constructor(get, version, rows, packages) { Object.assign(this, {get, version, rows, packages, boards: Object.keys(rows), files: {}}); }

  // The file of a row of the manifest, once its length and its SHA-256 are those of the row.
  async bytes({name, length, sha256}) {
    const bytes = await loadedBytes(name, this.get);
    if (bytes.length !== length || (await sha256Hex(bytes)) !== sha256) throw new Failure(NOT_THE_RELEASE);
    return bytes;
  }

  // The file for `board`, like one that the user chose; it is loaded once.
  async file(board) {
    const row = this.rows[board];
    return (this.files[board] ??= new File([await this.bytes(row)], row.name));
  }
}

const LISTED_WITHIN_S = 3, LIST_POLL_S = 0.1;       // the browser lists an allowed port only once the loader is on the USB

// The browser does not list the loader's port: it gives a new port only after a click of the user.
class NeedsClick extends Error {}

// The original firmware stopped taking the loader stream part way (a Failure the page shows): its "what to do" differs, so the page tells it apart.
class StreamStopped extends Failure {}

// The one loader port that the browser lists, asked for again until LISTED_WITHIN_S after the port of the starter is closed.
async function listedLoader(port) {
  const end = port.now() + LISTED_WITHIN_S;
  for (;;) {
    const ports = await loaderPorts(port.serial);
    if (ports.length === 1) return ports;
    if (port.now() >= end) throw new NeedsClick();
    await port.sleep(LIST_POLL_S);
  }
}

/* Sends `image` to the program `name` ("app" or "rescue") on the open `port` (a WebSerialPort) and starts it. True: the loader's port was
   listed, it is open and has said HELLO. False: it is not listed, the user must choose it. A Failure says why nothing was started.
   `onLine(done, total)` hears every line that is sent, `onWait()` that the port of the loader is waited for, `onLink(seconds)` that the link to
   the ADC is read and how long that takes, `onSignal()` that the user is asked for a signal (askLink), `onAsked({link})` what the app said about it, for report.txt. */
async function startLoader(port, name, image, {onLine, onWait, onLink, onSignal, onAsked}) {
  const total = checked(image).length;
  if (name === "app") onAsked({link: await askLink({transport: port.transport, clock: port, onRead: onLink, onSignal})});
  const transport = {
    receive: (ms) => port.transport.receive(ms),
    send: (bytes) => {
      const line = /^RAMLOADW ([0-9a-f]+) /.exec(new TextDecoder().decode(bytes));
      if (line) onLine(parseInt(line[1], 16) / START.LINE_BYTES + 1, total);
      return port.transport.send(bytes);
    },
  };
  const loader = {
    release: () => port.close(),
    find: () => { onWait(); return listedLoader(port); },
    connect: () => connectLoader(port, port.transport),
  };
  try { await start(image, STARTERS[name], {transport, clock: port, say() {}, loader}); } catch (err) {
    if (err instanceof NeedsClick) return false;
    throw err;
  }
  return true;
}

// The case (classifyIdn of rl_stock.js) of the scope on the original firmware on the open `port`.
const stockCase = (port) => askStock(StockTransport(port.port, port.clock));

/* Sends `image` to a scope on the original firmware on the open `port` (a WebSerialPort opened by openStock, its reader and writer not taken)
   and starts it through the launch module its *IDN? picks (rl_stock.js): the version is checked first, so only a supported one gets the stream. True/false/Failure as startLoader; the P4
   sentence for a stream that stops differs from the tool's. `onLine(sent, total)` hears the stream's progress, `onWait()` the port wait,
   `onAsked(asked)` the answers for report.txt. */
async function startLoaderStock(port, image, {onLine, onWait, onAsked}) {
  checked(image);                                               // a bad loader image is refused before anything is sent
  const transport = StockTransport(port.port, port.clock);
  const {stream, asked} = await identifyStock(transport);
  onAsked(asked);
  try {
    await stream.launch(transport, image, {progress: (sent, total) => onLine(sent, total)});
  } catch (err) {
    throw new StreamStopped(`The scope stopped taking the loader stream (${reasonOf(err)}).`);
  }
  const loader = {
    release: () => port.close(),
    find: () => { onWait(); return listedLoader(port); },
    connect: () => connectLoader(port, port.transport),
  };
  try { await reachLoader({clock: port, say() {}, loader}); } catch (err) {
    if (err instanceof NeedsClick) return false;
    throw err;
  }
  return true;
}

return {WRONG_LOADER_FILE, StreamStopped, SERIAL_FILTERS, programOn, loaderPorts, loaderFileFault, WebRelease, startLoader, startLoaderStock, stockCase,
  UPDATE_GUIDE, updateFileName, updateVersion: stock.updateVersion, stopSentence, updateFileText, updateVersionsText: stock.updateVersionsText};
})(typeof module === "object" ? require("../common/rl_wire.js") : RLWire, typeof module === "object" ? require("../common/rl_session.js") : RLSession,
  typeof module === "object" ? require("../common/rl_start.js") : RLStart,
  typeof module === "object" ? require("../common/rl_stock.js") : RLStock,
  typeof module === "object" ? require("./stock_web_transport.js") : StockWebTransport);
if (typeof module === "object") module.exports = RLPageStart;
