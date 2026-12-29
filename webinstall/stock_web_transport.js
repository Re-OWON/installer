"use strict";
/* The {send, receive} transport of the stock launch module on a Web Serial port: a writer per send, closed after it so one send leaves as one USB
   transfer (the original firmware reads one transfer as one command); a reader per receive, cancelled when the time is up. The web
   installer page uses it. `clock` has timer(seconds) -> {promise, cancel}; without one setTimeout is used (a
   real browser). A browser global (StockWebTransport) and a CommonJS module; loaded after stock_v8_8_2.js. */
const StockWebTransport = ((stream) => {
function StockWebTransport(port, clock) {
  const startTimer = (ms) => {
    if (clock) return clock.timer(ms / 1000);
    let handle;
    const promise = new Promise((resolve) => { handle = setTimeout(resolve, ms); });
    return {promise, cancel: () => clearTimeout(handle)};
  };
  return {
    // write() only hands the bytes to the browser; close() of the writer waits until they are sent (port.writable is a new stream after it).
    async send(bytes) { const writer = port.writable.getWriter(); await writer.write(bytes); await writer.close(); },
    // cancel() ends the pending read; port.readable is a new stream after it.
    async receive(ms) {
      const reader = port.readable.getReader(), chunks = [], timer = startTimer(ms);
      timer.promise.then(() => reader.cancel().catch(() => {}));
      try { for (;;) { const r = await reader.read(); if (r.done) break; chunks.push(r.value); } }
      finally { timer.cancel(); reader.releaseLock(); }
      return stream.concat(chunks);
    },
  };
}
return StockWebTransport;
})(typeof module === "object" ? require("../common/stock_v8_8_2.js") : ReowonStockStream);
if (typeof module === "object") module.exports = StockWebTransport;
