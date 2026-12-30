// Loads the RAM loader into the RAM of a scope on stock firmware V8.8.2 and starts it: builds the packets and runs the sequence.
// Input: the loader image as its build makes it (header "RLD"); the start code behind it in RAM comes from here.
// Used by the installer page (browser, Web Serial) and reowon.mjs (Node.js); knows neither: the port is a transport object, see launch().
// RAM only, no flash write.
(function (root) {
  "use strict";

  // ---- scalar addresses (from the owner's send-sequence and build scripts) ----
  var RES          = 0x200053D2;              // the loader image in the stream; the starter follows it
  var NOWIN_BASE   = 0x20002BD2;              // stream start address
  var NOWIN_WIN    = 0x200035D2;              // guaranteed window address
  var PRES_LO      = 0x2000C1D2;              // carried stock region start
  var PRES_HI      = 0x2000E848;              // carried stock region end / raw-mode flag byte
  var PRES_LEN     = PRES_HI - PRES_LO;       // 0x2676 = 9846
  var NOWIN_LEN    = PRES_HI - NOWIN_BASE + 1;// 0xBC77 = 48247
  var NOWIN_RES_MAX= PRES_LO - RES;           // 0x6E00 = 28160
  var DIVERTED     = ["DMM", "CLCG", "STARTCL"]; // stock-filter prefixes no packet may start with

  // ---- embedded binary constants (hex). NONE of these is the loader. ----
  // ARM  (64 B): ":DOWNload:TXT #49999" + 0x61*44
  var ARM_HEX   = "3a444f574e6c6f61643a545854202334393939396161616161616161616161616161616161616161616161616161616161616161616161616161616161616161";
  // START (60 B): the start packet (re-arm + chain arithmetic)
  var START_HEX = "3a444f574e6c6f61643a5458546161616161616161616161616161616161616111111111e424ef0ec19f010851515151525252521906010861233141";
  // PATCH2 (32 B): load-nowin entry-1 stub (assembled from the owner's patch2 source)
  var PATCH2_HEX= "05490020c8800138088040f25067c2f20007024b184700bf4ae8002041020308";
  // trampoline TEMPLATE (20 B, assembled from the owner's tramp source); word[16:20] = the address of the starter
  var TRAMP_TEMPLATE_HEX = "002002490860024b184700bf3c050020d3530020";
  // starter (108 B): stops interrupts and DMA, copies the loader image from RES to its link address 0x20002000 and enters it
  var STARTER_HEX = "72b641f21400c4f20200016841f003010160002140f20800c4f20200072201601430013afbd140f20840c4f20200052201601430013afbd145f2d230c2f20000" +
    "42f20001c2f20001026902f1030222f0030210f8013b01f8013b013af9d142f20000c2f20000c16808440047";
  var TXT_CMD_STR = ":DOWNload:TXT ON"; // stock command that starts the TXT handler

  function hexToBytes(h) {
    var n = h.length >> 1, out = new Uint8Array(n);
    for (var i = 0; i < n; i++) out[i] = parseInt(h.substr(i << 1, 2), 16);
    return out;
  }
  function asciiToBytes(s) {
    var out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xff;
    return out;
  }
  function concat(arrs) {
    var n = 0, i;
    for (i = 0; i < arrs.length; i++) n += arrs[i].length;
    var out = new Uint8Array(n), o = 0;
    for (i = 0; i < arrs.length; i++) { out.set(arrs[i], o); o += arrs[i].length; }
    return out;
  }
  function fillBytes(len, val) {
    var out = new Uint8Array(len);
    if (val) out.fill(val);
    return out;
  }
  function le32(v) {
    return new Uint8Array([v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]);
  }

  var ARM    = hexToBytes(ARM_HEX);        // 64 B
  var START  = hexToBytes(START_HEX);      // 60 B
  var PATCH2 = hexToBytes(PATCH2_HEX);     // 32 B
  var STARTER= hexToBytes(STARTER_HEX);    // 108 B
  var TXT_CMD= asciiToBytes(TXT_CMD_STR);  // 16 B
  var FILLER = fillBytes(64, 0x5a);        // 0x5A*64

  // tramp = template with bytes [16:20] = LE( (RES + loaderLen) | 1 ), the starter
  function patchTramp(loaderLen) {
    var t = hexToBytes(TRAMP_TEMPLATE_HEX).slice(); // 20 B
    var starterAddr = ((RES + loaderLen) | 1) >>> 0;
    t.set(le32(starterAddr), 16);
    return t;
  }

  // window_packet(code): 20 filler, 0xffff, code padded to 36 with 0xff, pointer word d5350020, 2 filler
  function windowPacket(code) {
    if (!(code.length > 0 && code.length <= 36)) throw new Error("stub must be 1..36 bytes, got " + code.length);
    var padded = new Uint8Array(36); padded.fill(0xff); padded.set(code, 0);
    return concat([fillBytes(20, 0x5a), new Uint8Array([0xff, 0xff]), padded,
                   new Uint8Array([0xd5, 0x35, 0x00, 0x20]), fillBytes(2, 0x5a)]); // 64 B
  }

  // nowin_head(): window_packet(tramp) with pointer word -> 0x200035D5, then bytes [20:] + 0x5A padding to 64
  function nowinHead(tramp) {
    var w = windowPacket(tramp);          // 64 B
    w.set(le32(0x200035D5), 58);          // replace pointer word (bytes 58:62); value is identical here
    var tail = w.slice(20);               // 44 B
    return concat([tail, fillBytes(64 - tail.length, 0x5a)]); // 64 B
  }

  // true if `data` starting at offset `b` begins with any diverted prefix
  function startsDiverted(data, b) {
    for (var k = 0; k < DIVERTED.length; k++) {
      var p = DIVERTED[k], ok = true;
      if (b + p.length > data.length) { ok = false; }
      else for (var j = 0; j < p.length; j++) if (data[b + j] !== p.charCodeAt(j)) { ok = false; break; }
      if (ok) return true;
    }
    return false;
  }

  // The file is a loader image: magic "RLD" at 0, its own length at 16, a multiple of 4 (the starter behind it is Thumb code).
  function checkLoader(loader) {
    if (loader.length < 20 || String.fromCharCode(loader[0], loader[1], loader[2]) !== "RLD")
      throw new Error("this file is not a RAM loader image");
    var length = (loader[16] | loader[17] << 8 | loader[18] << 16 | loader[19] << 24) >>> 0;
    if (length !== loader.length || length % 4)
      throw new Error("the RAM loader image is damaged: its header says " + length + " bytes, the file has " + loader.length);
    if (length + STARTER.length > NOWIN_RES_MAX)
      throw new Error("the RAM loader image is too long: " + length + " bytes, at most " + (NOWIN_RES_MAX - STARTER.length));
  }

  // nowinStream(loader, stock) -> {data, packets}
  function nowinStream(loader, stock, tramp) {
    checkLoader(loader);
    if (stock.length !== PRES_LEN)
      throw new Error("stock bytes must be exactly " + PRES_LEN + ", got " + stock.length);

    var data = fillBytes(NOWIN_LEN, 0x5a);
    data.set(nowinHead(tramp), NOWIN_WIN - NOWIN_BASE);   // window image at 0x200035D2
    data.set(loader,           RES      - NOWIN_BASE);    // loader image at 0x200053D2
    data.set(STARTER,          RES      - NOWIN_BASE + loader.length);
    data.set(stock,            PRES_LO  - NOWIN_BASE);    // carried stock bytes at 0x2000C1D2
    data[data.length - 1] = 0;                            // clear the raw-mode flag byte

    var bounds = [0];
    while (bounds[bounds.length - 1] + 64 < data.length) {
      var b = bounds[bounds.length - 1] + 64;
      while (startsDiverted(data, b)) {
        b -= 1;
        if (b <= bounds[bounds.length - 1]) throw new Error("cannot place a packet boundary");
      }
      bounds.push(b);
    }
    bounds.push(data.length);

    var pk = [];
    for (var i = 0; i < bounds.length - 1; i++) pk.push(data.slice(bounds[i], bounds[i + 1]));

    var tot = 0; for (i = 0; i < pk.length; i++) {
      tot += pk[i].length;
      if (startsDiverted(pk[i], 0) || pk[i].length === 0 || pk[i].length > 64) throw new Error("internal error building the stream");
    }
    if (tot !== data.length || pk[0].length !== 64) throw new Error("internal error building the stream");
    return { data: data, packets: pk };
  }

  // Full ordered write sequence, with the leading *IDN?.
  // Returns { ops, data, streamPackets, tramp, totalWrites }.
  function buildSequence(loader, stock) {
    var tramp = patchTramp(loader.length);
    var sr = nowinStream(loader, stock, tramp);
    var ops = [
      { kind: "idn" },                                           // *IDN? (write + read, expect OWON)
      { kind: "wait", ms: 200 },                                 // wait 0.2
      { kind: "write", name: "ARM",     bytes: ARM },
      { kind: "wait", ms: 500 },                                 // wait1 = 0.5
      { kind: "fill" },                                          // 39 x FILLER (39 writes)
      { kind: "write", name: "window",  bytes: windowPacket(PATCH2) },
      { kind: "wait", ms: 3 },                                   // wait2 = 0.003
      { kind: "write", name: "command", bytes: TXT_CMD },
      { kind: "write", name: "start",   bytes: START },          // entry-1 start
      { kind: "wait", ms: 300 },                                 // pause = 0.3
      { kind: "stream", packets: sr.packets },                   // 754 stream packets
      { kind: "write", name: "start",   bytes: START }           // the jump
    ];
    var writes = 1; // IDN
    for (var i = 0; i < ops.length; i++) {
      if (ops[i].kind === "fill") writes += 39;
      else if (ops[i].kind === "write") writes += 1;
      else if (ops[i].kind === "stream") writes += ops[i].packets.length;
    }
    return { ops: ops, data: sr.data, streamPackets: sr.packets, tramp: tramp, totalWrites: writes };
  }

  // Load the image `loader` into the RAM of the scope and start it, over a transport:
  //   send(bytes)   -> Promise, done when the bytes have LEFT the PC. One call = one USB transfer: the stock firmware reads a transfer
  //                    as one command, so two short packets in one transfer are lost.
  //   receive(ms)   -> Promise of a Uint8Array: everything that arrives within `ms`
  // report (optional): log(text), progress(sent, total).
  // Ends with {sent, total, last}: last = "sent", or the error text of the last packet, whose failure is normal (the program it starts
  // takes the USB port away). Any earlier failure rejects. The caller checks on the USB bus whether the program runs.
  async function launch(transport, loader, report) {
    var log = (report && report.log) || function () {}, progress = (report && report.progress) || function () {};
    var seq = buildSequence(loader, new Uint8Array(PRES_LEN)), sent = 0, total = seq.totalWrites, last = "sent";
    async function send(bytes) {
      try { await transport.send(bytes); }
      catch (e) { if (sent < total - 1) throw new Error("packet " + (sent + 1) + " of " + total + ": " + e.message); last = e.message; }
      progress(++sent, total);
    }
    for (const op of seq.ops) {
      if (op.kind === "idn") {
        await send(asciiToBytes("*IDN?"));
        var reply = String.fromCharCode.apply(null, await transport.receive(1000)).trim();
        log("*IDN? reply: " + JSON.stringify(reply));
        if (reply.indexOf("OWON") < 0) throw new Error("the scope did not answer *IDN?; nothing else was sent");
      } else if (op.kind === "wait") {
        await new Promise(function (resolve) { setTimeout(resolve, op.ms); });
      } else if (op.kind === "fill") {
        for (var i = 0; i < 39; i++) await send(FILLER);
        log("filler: 39 packets");
      } else if (op.kind === "stream") {
        for (const packet of op.packets) await send(packet);
        log("stream: " + op.packets.length + " packets");
      } else {
        await send(op.bytes);
        log(op.name + ": " + op.bytes.length + " bytes");
      }
    }
    return { sent: sent, total: total, last: last };
  }

  root.ReowonStockStream = {
    RES: RES, NOWIN_BASE: NOWIN_BASE, NOWIN_WIN: NOWIN_WIN, PRES_LO: PRES_LO, PRES_HI: PRES_HI,
    PRES_LEN: PRES_LEN, NOWIN_LEN: NOWIN_LEN, NOWIN_RES_MAX: NOWIN_RES_MAX, STARTER: STARTER,
    ARM: ARM, START: START, PATCH2: PATCH2, TXT_CMD: TXT_CMD, FILLER: FILLER,
    hexToBytes: hexToBytes, asciiToBytes: asciiToBytes, concat: concat, fillBytes: fillBytes, le32: le32,
    patchTramp: patchTramp, windowPacket: windowPacket, nowinHead: nowinHead,
    nowinStream: nowinStream, buildSequence: buildSequence, launch: launch,
    stockZero: function () { return new Uint8Array(PRES_LEN); } // the carried stock region is all zeros
  };

  if (typeof module !== "undefined" && module.exports) module.exports = root.ReowonStockStream;
})(typeof window !== "undefined" ? window : (typeof globalThis !== "undefined" ? globalThis : this));
