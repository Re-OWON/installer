"use strict";
/* The Web Serial adapter of the web page: WebSerialTransport for the bytes, WebSerialPort for choosing, opening and reopening the port of the
   scope. Loaded after rl_wire.js and rl_page_start.js, before rl_page_state.js. */
const RLPagePort = ((wire, pageStart) => {
const {TOOL, EMPTY, concat, reasonOf, Failure, LinkLost, NOT_RUNNING, parsePin} = wire;
const {SERIAL_FILTERS, loaderPorts} = pageStart;

const NO_SERIAL = "This browser cannot use a serial port: open this page in a current desktop browser that offers Web Serial.";

const browserClock = {
  now: () => performance.now() / 1000,
  timer(seconds) {
    let handle;
    const promise = new Promise((resolve) => { handle = setTimeout(resolve, seconds * 1000); });
    return {promise, cancel: () => clearTimeout(handle)};
  },
};

// A port that is cut refuses to be closed in the usual order; every step is tried on its own.
async function ignoringErrors(step) { try { await step(); } catch (err) { /* the port is gone already */ } }

/* The {send, receive} transport of the tools on the streams of a Web Serial port (the same two calls as in stock_web_transport.js).
   receive(ms) waits the whole ms and returns what arrived. A read that is pending at the end is kept (a read cannot be taken back); its
   bytes reach the next receive. `clock` has timer(seconds) -> {promise, cancel}. */
class WebSerialTransport {
  constructor(clock) { this.clock = clock; this.reader = this.writer = null; this.pending = null; }

  attach(reader, writer) { this.reader = reader; this.writer = writer; this.pending = null; }

  // The streams are let go in the order that works on a port that is cut; every step is tried on its own.
  async detach() {
    const {reader, writer} = this;
    this.reader = this.writer = this.pending = null;
    if (reader) { await ignoringErrors(() => reader.cancel()); await ignoringErrors(() => reader.releaseLock()); }
    if (writer) await ignoringErrors(() => writer.releaseLock());
  }

  async send(bytes) {
    try { await this.writer.write(bytes); } catch (err) { throw new LinkLost(`The serial port refused the data (${reasonOf(err)})`, "check the cable."); }
  }

  async receive(ms) {
    const timer = this.clock.timer(ms / 1000), chunks = [];
    for (;;) {
      if (this.pending === null) {
        if (!this.reader) { timer.cancel(); throw new LinkLost("The serial port is not open", "check the cable."); }
        this.pending = this.reader.read().then((r) => r, (err) => ({done: true, err}));
      }
      const winner = await Promise.race([this.pending, timer.promise.then(() => null)]);
      if (winner === null) return chunks.length ? concat(...chunks) : EMPTY;
      this.pending = null;
      if (winner.done) {
        timer.cancel();
        throw new LinkLost(`The serial port was closed by the browser or the scope (${winner.err ? reasonOf(winner.err) : "no more data"})`, "check the cable.");
      }
      chunks.push(winner.value);
    }
  }
}

/* The host of a Session on a Web Serial port: choosing, opening and reopening the port, the clock and the pinned image. `serial` is
   navigator.serial, `clock` has now() and timer(seconds), `pin` is the pin line (null: none, nothing is written).
   The bytes go through `transport`. */
class WebSerialPort {
  constructor(serial, clock, pin = null) {
    this.serial = serial; this.clock = clock; this.pin = pin; this.port = null; this.transport = new WebSerialTransport(clock);
  }

  loaderPin() { return parsePin(this.pin); }

  async choose() {
    if (!this.serial) throw new Failure(NO_SERIAL);
    try { this.port = await this.serial.requestPort({filters: SERIAL_FILTERS}); } catch (err) {
      if (err && err.name === "NotFoundError") throw new Failure(NOT_RUNNING);
      throw new Failure(`The browser did not offer a serial port (${reasonOf(err)}).`);
    }
  }

  async open() {
    try {
      await this.port.open({baudRate: TOOL.BAUD});
      this.transport.attach(this.port.readable.getReader(), this.port.writable.getWriter());
    } catch (err) {
      await this.close();
      throw new LinkLost(`The serial port cannot be opened (${reasonOf(err)}).`);
    }
  }

  // A scope on the original firmware: open the port but take neither the reader nor the writer, so stock_web_transport.js can use a fresh
  // writer per send (one send = one USB transfer). Nothing is sent here; the link is told by the USB id alone.
  async openStock() {
    try { await this.port.open({baudRate: TOOL.BAUD}); } catch (err) {
      await this.close();
      throw new LinkLost(`The serial port cannot be opened (${reasonOf(err)}).`);
    }
  }

  async close() {
    await this.transport.detach();
    if (this.port) await ignoringErrors(() => this.port.close());
  }

  // The unit was unplugged and plugged in again, or the loader restarted: close, find the unit among the ports the user allowed, open.
  async reopen() {
    await this.close();
    let listed = [];
    try { listed = await loaderPorts(this.serial); } catch (err) { /* none listed */ }
    if (!listed.length) throw new LinkLost("The scope is not found on the serial ports any more", "check the cable.");
    if (!listed.includes(this.port)) this.port = listed[0];
    await this.open();
  }

  now() { return this.clock.now(); }
  sleep(seconds) { return this.clock.timer(seconds).promise; }
}

return {NO_SERIAL, browserClock, ignoringErrors, WebSerialTransport, WebSerialPort};
})(typeof module === "object" ? require("../common/rl_wire.js") : RLWire, typeof module === "object" ? require("./rl_page_start.js") : RLPageStart);
if (typeof module === "object") module.exports = RLPagePort;
