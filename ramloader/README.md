# ramloader - the RAM loader of the HDS307S

A program that runs from RAM with its own USB serial port and reads, checks and writes the flash areas
of the unit on the request of a host.
It is a workspace of its own beside `mcu/`: own `Cargo.toml`, `Cargo.lock`, toolchain file and target directory. It uses
no code of the app, and of the bootloader only the memory functions (`../mcu/memloops/src/loops.rs`, taken as a module);
the direct dependencies are `gd32f3` and `cortex-m`. Where it must agree with
them (flash map, app record, FPGA header, CRC-32, battery floor, image header) it holds its own copy, and the host tests
of `../agreement` compare each copy with the original.
The library half has no hardware: `no_std`, no allocation, `forbid(unsafe_code)`. The binary half is the start-up code,
the chip and the USB port; the image starts with the header of `src/image_header.rs`. Which file is in which half: "Code".
The binary also holds the memory functions (crate `memloops`: `memcpy`, `memmove`, `memset`, `memcmp`, the ARM
`__aeabi_*` names), short volatile loops in place of the 2.4 KB of `compiler_builtins`; their host tests are
in that crate.
`src/cdc.rs` is a USB serial device for the loader: endpoint 0 and one CDC-ACM function, every descriptor in the one
table of `src/cdc/descriptors.rs`. It has no data buffer: a received packet stays in its endpoint (NAK) until `read` takes
it. A request it does not know is refused with STALL. `src/usb.rs` below it drives the chip's USB block by polling, with
three fixed endpoints; `src/run/usb_registers.rs` is its access to the chip. `../agreement/tests/cdc/` runs both on
a register model and compares them with `usb-device` + `usbd-serial`, the reference.
Build: `cargo build --release` in `ramloader/`. Host tests, same directory: `cargo test --target
x86_64-unknown-linux-gnu`; the test run of `mcu/` does not include them.

State: two read-only runs (HELLO, STATUS, READ, CRC) on a scope with the original firmware passed: all
ten areas, 11,534,384 B, every CRC-32 of the bytes read equal to the loader's. First installs, the way back to the original firmware and
updates from our app have run on it too. What has not run is listed at the end of `docs/developer/17-dualboot-mcu.md`.

The host asks, the loader answers, one request at a time. The port is a plain serial port: a system
service may send AT text to it, bytes arrive in any split, the browser may reopen the port in the middle
of a frame. Everything below is written so that none of this can start a command by accident.

## Frame

All numbers are little endian. One frame, request or reply:

| offset | size | field | |
|---|---|---|---|
| 0 | 4 | start word | `D5 A5 52 4C` (the first byte has the top bit set: no 7-bit text holds it) |
| 4 | 1 | kind | request: the command (below); reply: the request's kind or'ed with `0x80`; error reply: `0xFF` |
| 5 | 2 | sequence | see "Sequence numbers" |
| 7 | 2 | length | payload bytes, at most 1024 |
| 9 | length | payload | layout per kind |
| 9+length | 4 | CRC-32 | over bytes 0 to 8+length (start word to the last payload byte) |

The CRC-32 is the zlib one (reflected, polynomial 0xEDB88320, start and end value all ones; Python
`zlib.crc32`), computed in software by `SoftUnit` (`src/crc.rs`); the CRC unit of the
chip works for the areas. The longest frame is 1037 bytes. Examples (checked by the tests `hello_frame_has_the_documented_bytes` and
`read_frame_has_the_documented_bytes`):

```
HELLO, seq 0x0102, protocol 1:      D5 A5 52 4C 01 02 01 01 00 01 6F BD CC 1F
READ drive 0x1000, 0x400 bytes, seq 7:
  D5 A5 52 4C 03 07 00 09 00 | 07 00 10 00 00 00 04 00 00 | 8E 0A 3B 67
```

## Receiving (the loader's parser)

The parser keeps the bytes of one frame in progress (1037 bytes) and nothing else; bytes before a start
word are dropped. A frame is handed on only if the start word, the length (at most 1024) and the CRC-32
are right. If they are not, one byte is dropped and the bytes held are searched again, because the next
real frame may begin inside a false one. So garbage never moves the loader out of step, two frames in one
read are both found, and one byte per read gives the same replies as one read.

A false frame with a long length field would hold the bytes of the next frame until its own end. Two
things end the wait:
- the loader calls `Link::idle` after every `IDLE_MS` (100 ms) without a byte. Held bytes are then
  an incomplete frame (a complete one is answered at once): the first held byte is dropped and the
  rest searched again, which finds a real frame held behind it. With no byte held it does nothing;
- the port was closed or reopened (`Link::reset`): the held bytes are forgotten.

Host rules that follow: send every frame in one write or in writes less than 100 ms apart; if no reply
came within 250 ms, wait that long before sending again (a half-sent frame of the previous attempt is
given up by then), then send the same frame again with the same sequence number; after opening the port,
start with HELLO. Never send a frame for an answer you did not ask for.

## Sequence numbers

The host numbers its requests; the reply carries the number of its request.
- HELLO is taken with any number; the next expected one is then that number plus 1 (16 bits, wrapping).
  A host starts at any value, e.g. 0, and a reconnecting host starts again with HELLO.
- Any other request must carry the expected number. It is answered once and the expected number
  advances. This holds also when the answer is an error reply (an unknown kind, a bad payload, a refusal
  of the command): the number is used up.
- A request with the number of the last answered one (expected minus 1) gets that reply again, byte
  for byte, and is not executed again: the host did not see the reply. Resend with the same number.
- Any other number, and any request before the first HELLO, gets an error reply `BadSequence` (detail =
  the expected number) or `NeedHello`; nothing else happens and that reply is not repeated later.

A frame that fails the start word, length or CRC check is not answered at all.

## Commands

Request kind, payload, and the reply payload. `u8/u16/u32` little endian. An area is the code of the table
below; an offset counts from the start of the area. A payload longer or shorter than its layout is
refused with `BadPayload`.

| kind | command | request payload | reply payload |
|---|---|---|---|
| 1 | HELLO | protocol u8 (= 1) | protocol u8, loader_version u16, battery_mv u16, chip_id u32, jedec_drive 3 B, jedec_fpga 3 B, unfinished u16 (area set), count u8, then `count` rows of 14 B: area u8, access u8, start u32, length u32, unit_bytes u32; behind the rows the trailer (below): unreadable u16 (area set), fpga_id_read u8, own_copy u8, own_copy_app 12 B |
| 2 | CRC | area u8, offset u32, length u32 (length >= 1, offset+length no overflow) | crc u32: the CRC-32 the loader computes over those bytes of the area |
| 3 | READ | area u8, offset u32, length u32 (1 to 1024) | the bytes (the payload is exactly `length` long) |
| 4 | CHECK | data piece | progress |
| 5 | WRITE | data piece | progress |
| 6 | BOOT | data piece, area = 2 (BOOT) | progress |
| 7 | COMMIT | length u32, crc u32 of the BOOT image once more | empty |
| 11 | PROOF | crc u32: the CRC-32 the host read over the whole internal flash | empty: the proof was accepted |
| 8 | STATUS | empty | phase u8, area u8 (0 = none), next_offset u32, battery_mv u16, unfinished u16, jump_record u8 (below) |
| 9 | RESET | empty | empty, sent before the loader resets |
| 10 | OFF | empty | empty, sent before the loader switches the unit off |
| 12 | IMAGE | empty | image_length u32, header_crc u32, read_only_length u32, read_only_crc u32: which loader image runs (below) |

Areas (`area u8`): 1 INTERNAL (the whole internal flash, read only: the backup and its CRC proof), 2 BOOT,
3 APP, 4 STATUS, 5 CAL, 6 OPT, 7 DRIVE, 8 FPGA_A, 9 GAP, 10 FPGA_B. What each is, where it lies and what may
be done to it is the loader's area table; HELLO lists it. `access` in a row: 0 read only,
1 written whole only, 2 written in erase units, 3 written in erase units and only with the unfreeze flag.
`start` is a bus address for the internal flash and a byte offset in the chip for the two SPI flashes.
The `unfinished` set has bit n for area code n.

**Trailer** (HELLO): 16 bytes at 18 + 14 * `count`; new fields come behind them.

| offset | field | |
|---|---|---|
| 0 | unreadable u16 | the areas whose flash chip the loader does not read: a backup leaves them out |
| 2 | fpga_id_read u8 | 1: `jedec_fpga` is what the flash of the FPGA answered; 0: the SPI1 bus was busy, so nobody asked it and `jedec_fpga` is `FF FF FF` |
| 3 | own_copy u8 | 0: closed. 1: the app in the flash is this loader itself, and the original app may take its place ("Over the loader's own copy"). 2: that write stopped in its last step: nothing starts, the host repeats it before the scope loses its power |
| 4 | own_copy_app 3 x u32 | the one stream taken then: start in the area APP (`0x6800`), length (458684), CRC-32 (`0x42DB5015`); zeros while own_copy is 0 |

The drive is in `unreadable` when the third byte of its ID names less than 8 MB or no size (`0x17` to `0x1F` are read).
The areas of the FPGA flash are in it when no chip answers or the bus was busy; the next HELLO looks at the bus again.
A host that does not know the trailer ignores it: it sees the same reply as before, on a busy bus with the ID `FF FF FF`, and a
read of an area in `unreadable` is refused with `FlashFault`.

**jump_record** (STATUS): what the last finished WRITE of FPGA_B found at 0x0D0000, where the FPGA looks for the
record that leads it to slot B when slot A does not load. 0 no such WRITE since the loader started; 1 written: the
bytes were erased or held a part of the record (a power cut in its program), the loader programmed the record and
read it back; 2 present: the record stood there; 3 foreign: other bytes, nothing written. The loader writes the record by itself, from a constant; no command writes or erases
that block. A record that does not read back is refused with `FlashFault` (detail 0x0D0000); slot B is whole then.

**Data piece** (CHECK, WRITE, BOOT): area u8, flags u8, start u32, offset u32, total_length u32,
total_crc u32, then 1 to 1006 data bytes (a host sends 1004; the payload stays within 1024). Every piece
repeats what the whole stream is (area, stream start, total length, total CRC-32), so a piece of another
stream is told apart. A stream covers the area bytes `[start, start + total_length)`, so it need not begin
at 0: a part of the drive can be written. `offset` counts from `start`; `offset + data length` must not
pass `total_length`, and `start + total_length` must not overflow the area address space. `flags` bit 0 is
the unfreeze flag the host sets to write the frozen FPGA slot B; it is ignored on every other area. Bit 1 is the
original flag: the stream is a part of the unit's own backup of the original firmware ("Way back" below). A WRITE
needs a CHECK with the same flag, no piece changes it, and on DRIVE and FPGA_B it is refused (`ReadOnly`). No other bit is allowed (`BadPayload`). The host sends the pieces of a stream in order from offset 0; a piece
that is not the next one is refused with `BadOffset` (detail = the offset expected) and changes nothing. The
reply to a piece is the **progress**: next_offset u32 (where the next piece must start, counted from
`start`), stage u8 (0 more, 1 done).
`done` after the last piece means: CHECK, the CRC-32 of all data equals `total_crc`; WRITE, every unit is
written and read back and the CRC-32 equals `total_crc`; BOOT, the whole image is in RAM and its CRC-32
equals `total_crc`. A wrong CRC-32 gives `CrcMismatch` (detail = the one the loader computed). That CHECK
must pass before WRITE of the same (area, offset, length, CRC) is accepted, and the rules of each area, are
the flash engine's: the protocol carries them as the reasons below.

**COMMIT** is a separate frame that repeats the length and CRC-32 of the BOOT image, so one damaged data
frame cannot start the write of the bootloader. Its reply is sent, then the loader writes (see "Bootloader write").

**PROOF** carries the CRC-32 the host read over the whole internal flash (512 KB). The loader computes the
same CRC itself and accepts the proof only when the two are equal (else `CrcMismatch`, detail = the one the
loader computed); it is the host's proof that it read a backup. No WRITE of any area erases a byte before a
proof was accepted in this session (`NotReady` otherwise), with one exception: the repeat in "Over the loader's own copy". A session starts at HELLO, which forgets the
proof, a passed CHECK and an open stream; the `unfinished` set stays. A write of the internal flash changes
its CRC-32, so a session after an APP write needs a new backup. READ, CRC and CHECK do not need it, so a backup
is always possible first.

**IMAGE** names the loader image that runs. `image_length` is the count of loaded bytes and `header_crc` the CRC-32
word of the header (offset 28), as they are in RAM. `read_only_crc` is the CRC-32 the loader computes at the request
over the first `read_only_length` bytes of the image: header, vectors, code and constants, up to `.data`. Nothing writes
those bytes after the start, so every run of one image file gives the same four numbers, and the host computes them from
the file. Not covered: `.data` (its load values count only in `header_crc`, which a starter checked before the branch),
`.bss`, the buffers and the stack. While a CHECK or WRITE stream is open the answer is `WrongPhase`.
The loader takes the same CRC-32 at its start and again before it accepts a COMMIT; a difference is `ImageChanged`.

## Write engine

CHECK and WRITE of an area are run by `src/engine` over traits (memories, battery, watchdog, the quiet
SPI1 bus, the CRC unit), so the same state machine runs on the unit and on flash doubles in the host tests.
The rules:

- WRITE is refused unless a CHECK of the **same** `(area, start, total_length, total_crc)` passed in this
  session (`NotChecked`), the battery reading is at or above the flash floor (`BatteryLow`), the backup
  proof was accepted (`NotReady`), the chip answers (`FlashFault`), the SPI1 bus is quiet (`BusBusy`) and the flash chip
  that the area lies in fits (the areas of the internal flash ask neither, so a scope with a dead drive still takes an app): the third byte of the FPGA flash id names a size of 2 MB or more (`0x15` to `0x1F`), and the drive is a chip the loader
  writes (`C22017`, `C84017`); else `FlashFault` with the chip and its id. COMMIT asks for both chips, so a scope with another
  chip is refused before its bootloader is replaced. A drive of another type is read when it is large enough (`unreadable` above); one that is not fails every read, with the same detail.
  The area rule, range and unfreeze flag are the area table's (`ReadOnly`, `OutOfRange`). A WRITE consumes
  its CHECK: a second WRITE of the same stream needs its own CHECK first (no CHECK outlives a WRITE
  or an accepted COMMIT).
- CHECK streams the whole range once, computes its CRC-32 and compares it to `total_crc` (`CrcMismatch`);
  it writes nothing. For an APP stream it checks the image form (stack pointer, reset vector, length) and
  for an FPGA stream the image header (not with the original flag); it records, per erase unit, whether that unit already equals the
  flash, so WRITE can skip it.
- A re-flash of the same image touches no flash: when every unit already equals the flash **and** the
  validity mark is already valid for this very length and CRC (APP, the record's magic, length and CRC;
  FPGA, the held bytes, which are among the compared ones), the WRITE erases and programs nothing — not even
  the mark — and answers `done`.
- Otherwise the old validity mark is erased first of all (the APP record page, FPGA block 0), so a cut can
  never leave an old valid mark over a half-new image; the area enters the `unfinished` set before that
  first erase. WRITE then erases and programs only the units that CHECK found different; an equal unit is
  skipped. Each window is confirmed against the CHECK pass by the low 16 bits of its running CRC. An app page
  or a drive sector that differs is caught so before its erase; an FPGA block is erased before its later
  windows arrive (see "RAM and the confirm-before-erase promise" below).
  Each erase and each program is retried up to 5 times; a unit that still fails stops the stream with
  `FlashFault` (detail = the address). A 64 KB FPGA block is erased only when one of the windows the image
  covers in it differs; windows behind the image's end in an equal last block are not compared.
- A stream need not end at the end of an erase unit; the last unit is erased whole. On the drive the bytes
  of that sector behind the stream keep their old value: they are read before the erase, programmed again and
  compared (a stream starts at a sector, else `OutOfRange`). Behind an APP or FPGA image the rest of the last
  page or 64 KB block reads `0xFF` when that unit was erased; in an equal FPGA block, which is skipped, it
  keeps its old value. Pages and blocks after it are not touched.
- After the last unit the whole range is read back and its CRC-32 must equal `total_crc`; only then the
  validity mark is written last (APP, the record, its magic last; FPGA, the held bytes 0x180..0x1FF of the slot). The
  mark is then read back and confirmed, because `program` does not verify that bytes landed; a mark that
  does not read back is a `FlashFault` and the area stays `unfinished`.
- The held bytes of an FPGA image lie in the data of its first configuration frame. Block 0 is erased first, its page 0
  (preamble and header) is programmed directly after that and the rest follows in stream order: so a cut write leaves a
  slot whose first frame fails its CRC, and the FPGA goes on to slot B, which it does not do from a slot without a
  preamble. Only a cut between that erase and the program of page 0 leaves such a slot. A valid header therefore does
  not say that the slot is whole. An FPGA image has at least 0x200 bytes, else `OutOfRange`.
- An area whose WRITE has erased a unit and whose mark is not yet written is in the `unfinished` set
  (HELLO and STATUS). After a lost link the host reconnects with HELLO, sends PROOF, repeats CHECK (the written units
  now equal the flash and are skipped) and WRITE, which writes only the units still missing and, with them,
  the unit of the validity mark: the APP record page and FPGA block 0 are erased again. An error
  inside a WRITE piece ends the stream: a continuing piece is then refused (`WrongPhase`) and a fresh
  CHECK or WRITE starts clean.

RAM and the confirm-before-erase promise: the loader has one 4 KB block plus the 22 KB BOOT buffer. The
drive erase unit (4 KB) and an app page (2 KB) fit, so such a unit is held whole in RAM and compared to
the flash before its erase. The FPGA erase unit is 64 KB and does not fit; a 64 KB block that CHECK found
different is erased before all of its new bytes are in hand. The promise there rests not on RAM but on the
CHECK pass (the whole new image arrived and its CRC matched once), the validity mark written last (a
part-written slot is never a valid image) and the failsafe slot, and the read-back CRC after the write.
This is weaker than "the whole unit in RAM before its erase" and is stated so on purpose.

**Bootloader write** (`src/engine/commit.rs`). The whole image arrives in RAM (`bootwrite::BOOT_BUFFER`, 22 KB); a
longer one is `OutOfRange`, off our layout BOOT is `ReadOnly`, except over a known original
bootloader (CRC-32 of its code, `formats::is_original`): HELLO then lists BOOT as whole and all else read only, and a
COMMIT replaces it ("Over the original bootloader" below).

- The end of BOOT also checks the form: stack pointer in RAM, odd reset vector inside the image, the marker of our
  bootloader. Any other file is `NotReady` and nothing is left to commit.
- COMMIT is refused without a whole image or while a stream is open (`WrongPhase`), with another length or CRC-32
  (`CrcMismatch`), without the backup proof, while another area is unfinished or the app is not valid by its record
  (`NotReady`), below the battery floor (`BatteryLow`), with either flash chip wrong or a busy SPI1 bus, and when the loader's own code in RAM is not the one of its start
  (`ImageChanged`).
- After the reply `swap` writes: page 0 first gets the vectors of the app, then the pages that differ, page 0
  last. A power cut leaves the old bootloader, a page 0 that starts the app, or the new bootloader; nothing starts
  only from an erase of page 0 until its reset vector is written, twice in a write. An equal image writes no page.
- Each page has five tries. After a fault the BOOT bit of `unfinished` is set (HELLO, STATUS), the image stays in RAM and
  the same COMMIT can be sent again: BOOT itself does not count as an unfinished area. After a HELLO, BOOT comes first.
- Over the original bootloader the app above has no record, so COMMIT asks for its vectors only: a stack pointer in RAM
  and an odd reset vector inside the app region, else `NotReady`. Page 0 first gets a small start code (`app_start`: PA1
  high, VTOR, jump) that starts that app, then the other pages are written, then all of them are read back and compared, and
  page 0 is written last. A page that differs keeps the start code and is a fault. A power cut leaves the original
  bootloader, the start of the original app, or the new bootloader; nothing starts only inside the two writes of page 0. After
  a fault, a HELLO or a new start of the loader the layout still counts as the original one, so BOOT and COMMIT can be
  sent again. The finished write makes the layout ours: the APP WRITE may follow in the same session.
- Before the first erase of page 0 that COMMIT puts the sign ("The sign" below). With it BOOT and COMMIT, and the way back
  too, go on after a cut that left a page 0 nobody can tell from a foreign bootloader. The sign stays behind the finished
  COMMIT until an APP WRITE that reaches its page takes the page; on our own layout it means nothing while
  page 0 starts something, and a COMMIT there puts none.
- That page must be free: blank, or a sign, whole or in part. With any other bytes in it COMMIT is `NotReady` (detail =
  0x0800C000) and nothing is erased; such a unit keeps its original firmware. A cut while COMMIT puts the sign leaves
  the original firmware whole and starting. The same install goes on; the way back has nothing to repair then, and its stream 3 is `ReadOnly`
  if a part of a sign is in the page.

**The sign** (`src/engine/sign.rs`). The start code of the original app (`app_start`) in the page at 0x0800C000, the last one below
that app. An erase of page 0 that the power cuts can leave a page with a reset vector and without our marker; the sign tells it
from a foreign bootloader. Both writes that replace a bootloader put it before they erase page 0: COMMIT over the original one
and stream 3 of the way back. Only a whole sign counts.
- A cut in the last write of page 0 can also leave our marker without a reset vector: the layout counts as ours then, and our app
  has no record yet. While page 0 starts nothing, a whole sign stands and the vectors of the original app are good, COMMIT and its
  write take the way over the original bootloader, whatever marker page 0 holds. Our marker without one of the three, and without
  a valid app of ours, is `NotReady`.
- The loader stays alive after the write and never restarts by itself; RESET and OFF are the host's.
- While no bootloader starts (page 0 starts the app itself, or is erased) and the app is valid, a WRITE of the APP is
  `NotReady`: a cut in it would leave nothing that starts. COMMIT first. With an invalid app the WRITE passes.

**Way back** (`src/engine/stream.rs`). The original firmware returns as three CHECK and WRITE streams with the
original flag, in this order; each is cut from the backup of that same unit, and the loader holds no byte of it.

| | stream | area, start, length | written last |
|---|---|---|---|
| 1 | image of FPGA slot A | FPGA_A, 0, the whole slot (0xC0000 bytes) as the host sends it; the loader takes any length from 0x200 bytes up to the slot | its held bytes 0x180..0x1FF (block 0 is erased first) |
| 2 | app | APP, 0x6800 (= 0x0800C800), up to our record at 0x0807CFF0 | its stack pointer, then its reset vector |
| 3 | bootloader and all below the app | BOOT, 0, 0xC800 exactly | page 0, its reset vector last |

- Stream 1 has no header of ours, so its form is not checked: a wrong image costs a slot the loader writes again.
- Stream 2 goes behind a bootloader only (`NotReady` while page 0 starts our app itself). Our record is erased first and
  stays erased: the 16 bytes at 0x0807CFF0 are not restored, also when a backup holds bytes there. The first page is
  always written. Its vectors must be those of an app at 0x0800C800 (`NotReady`).
- Stream 3 is the backup from the flash base to the app, the bytes behind the code included. Any other start or length
  is `OutOfRange`. Its first 0x8004 bytes must have the CRC-32 of a known original bootloader, else the CHECK
  ends with `CrcMismatch` (detail = the CRC-32 found). Its WRITE is `NotReady` unless a WRITE of stream 2 has finished
  since this loader started and no APP write erased anything since, and while another area is unfinished; it is
  `ImageChanged` when the loader's code is not the one of its start. The host therefore always sends 1, 2, 3.
  It replaces our bootloader, or goes on where its own write stopped: page 0 holds the start code or starts nothing, the
  sign is there (next point), or all pages behind page 0 equal the stream and page 0 is what an erase leaves of the start code;
  over any other bootloader, the original one included, a stream that would change a byte is `ReadOnly`.
- The WRITE of stream 3 first puts the sign into the page at 0x0800C000, which lies in our app area and is free then: our app
  is gone. HELLO lists BOOT as whole while the sign stands. The same stream gives the page the bytes of the backup, as the
  last one before the read-back. After the sign page 0 gets the start code
  (`app_start`, as COMMIT does over the original bootloader). Then each page that differs is written: below 0x08006000 through `swap` (compared at once), up to
  0x0800C800 as a page of the app area. Then the whole range is read back with the new page 0 from RAM, and page 0 is
  written last. A fault leaves the start code (after a failed last page 0 it is written again), BOOT `unfinished`, and
  the same CHECK and WRITE can be sent again.
- A stream whose bytes are all in the flash already writes nothing and passes on any layout; it opens no area of a
  layout that is not ours. So after a power cut
  anywhere the host starts the loader again and sends 1, 2, 3 once more: what is there costs no write, the rest is done.
  One state is refused (`ReadOnly`): the power went inside the program of the very last word, the reset vector of the
  original bootloader, and left another address inside the bootloader there. The flash does not tell it from a changed bootloader.

**Over the loader's own copy** (`src/engine/own_copy.rs`). An update file of ours makes the original bootloader write a start code
and this loader to 0x0800C800, in place of the original app. On a bootloader the loader does not know every area is read only, so
such a scope would keep the loader for ever. One write is open there, and `own_copy` in HELLO says so:

- The rule holds while the flash at 0x0800C880, 128 bytes behind the start of the original app, has the very image that runs (length
  and header CRC-32), the image and its start code fit the 24 KB of the last step, the layout is not ours and no bootloader write is
  begun. The start code itself is not judged, so an update file may bring another one of 128 bytes. Beside an
  original app the rule never holds. The rows of HELLO stay as they are: APP is `read only` there, and only this stream passes.
- The stream is stream 2 of the way back: CHECK, then WRITE, with the original flag, area APP, start, length and CRC-32 of
  `own_copy_app`. Any other content is `ReadOnly`. The backup proof and the battery floor hold as for every WRITE, except for the
  repeat of the last step (below); no flash chip and no SPI1 bus is asked, because none is touched.
- The first 24 KB wait in RAM (the bootloader buffer and half of the window). Each page behind them is written and read back. Then
  the CRC-32 over RAM and flash must be that of the app, and only then the last step replaces the 12 pages of the copy, from RAM, without
  the host: from the last page to the first, in the first one the reset vector last. Pages behind the app are not touched.
- A power cut before the last step starts the loader again, and the rule still holds. From the first erase of the last step to its last word
  nothing starts, whatever the order: the copy is broken and the app is not whole. The page of the vectors goes last, so the start
  code switches the scope off and no half of an app runs. The two vector words are written only when the rest of their page reads back
  right, so a word the flash took wrong without an error leaves a page that starts nothing, and own_copy is 2.
- **The host waits 3 minutes for the reply to the last piece.** The loader answers nothing on USB until the last step ends. The step is 12
  pages with up to 5 tries each, so at most 60 tries. The driver waits up to 1000 ms for an erase and as long for each word
  (`BUSY_TIMEOUT_MS` in `src/fmc.rs`), and the first operation that fails ends the try: at most one slow erase and one word that times
  out, 2 s a try, 120 s in all. The up to 512 words of each try add 31 s at 1 ms a word; measured is less than 0.15 ms (an app write
  of 225 pages with 114,625 words took 15 s). That is 151 s; the page written before the step and the read-back fit in the rest. A
  page that takes its content needs one try, so a good chip is done in seconds. A host that gives up earlier reports a failure while
  the loader still writes, and a scope that is switched off then does not start again.
- After a fault in the last step own_copy is 2 as long as the loader runs, it does not switch the scope off when idle, and the same CHECK and
  WRITE go again. This one stream (area, start, length, CRC-32) then passes without the battery floor and without PROOF, also after a
  HELLO: nothing in the flash starts until it is done, so a refusal would cost the scope. Every other WRITE keeps both. Pages that are
  right already are not written again.

What a power cut leaves in the way back:

| cut in | a reset starts |
|---|---|
| stream 1 | our bootloader and our app; slot A has no image until the stream is sent again |
| stream 2 | our bootloader, which finds no app and waits |
| stream 3, before the first erase of page 0 (the sign is written) | our bootloader, which finds no app and waits |
| stream 3, from the first erase of page 0 until the reset vector of the start code is written (1 erase and 15 words) | nothing |
| stream 3, while the pages behind page 0 are written and read back | the original app, by the start code |
| stream 3, from the second erase of page 0 until its reset vector is written (1 erase and at most 512 words) | nothing |
| after stream 3 | the original bootloader |

In the two spans without a start nothing starts the loader: the unit needs an SWD probe (docs/17, window W1); they are the
two spans of a COMMIT.

**phase** (STATUS): 0 idle, 1 a CHECK or BOOT stream is open, 2 a CHECK passed, 3 a WRITE is running, 4 the BOOT
image is whole in RAM and confirmed (COMMIT may follow).

## Error reply

Kind `0xFF`, payload: reason u8, request_kind u8 (the kind byte of the request, as received), detail u32.

| reason | name | meaning, detail |
|---|---|---|
| 1 | UnknownKind | the kind byte is no command |
| 2 | BadPayload | payload too short / long, a length of 0 or above its limit, a piece past its total |
| 3 | NoSuchArea | the area code is none |
| 4 | BadSequence | detail = the sequence number expected |
| 5 | NeedHello | a request other than HELLO before the first HELLO |
| 6 | ReadOnly | the area, or the way asked for, is not writable |
| 7 | OutOfRange | offset or length outside the area, or not whole units |
| 8 | NotChecked | WRITE without a passed CHECK of the same stream |
| 9 | CrcMismatch | detail = the CRC-32 the loader computed |
| 10 | BatteryLow | the battery is below the floor of the command |
| 11 | WrongPhase | the command does not fit the state of the session |
| 12 | FlashFault | detail = the address; a flash chip that does not fit: `0xF0` (FPGA flash) or `0xD0` (drive) in the high byte, the id of the chip below it |
| 13 | BadOffset | a piece that is not the next one; detail = the offset expected |
| 14 | NotReady | a condition of the command is not met (no backup proof; BOOT: not our bootloader; COMMIT: an area unfinished, no valid app, detail 0x0800C000 = other bytes in the page of the sign; APP WRITE: "Bootloader write") |
| 15 | Internal | the loader could not build its reply |
| 16 | ImageChanged | COMMIT: the read-only bytes of the running loader changed; detail = their CRC-32 now |
| 17 | BusBusy | WRITE, COMMIT: another master drives the SPI1 bus; the host says: switch off, then on with Save held |

A request that is refused by an error reply changes no state of the loader (the sequence number is used up,
nothing else).

## Code

Library (`src/lib.rs`), host-tested. Files are below `src/`.

| file | what |
|---|---|
| `protocol/frame.rs` | `SYNC`, `encode`, `Parser` (`push`, `poll`, `idle`, `reset`), `IDLE_MS` |
| `protocol/request.rs`, `protocol/reply.rs`, `protocol/area.rs` | the typed commands, `Request::{encode, decode}`, `Reply::{encode, decode}`, `Area`, `AreaTable`, `AreaSet`; one coded-value list per enum (`wire_enum!`) |
| `protocol/link.rs` | `Link`: parser + sequence rules + cached last reply; `Handler` = what the loader does with a `Request` |
| `protocol/crc.rs`, `protocol/wire.rs` | the frame CRC (`Crc32`, for every `CrcUnit`); bounds-checked field reading and writing |
| `layout.rs` | the flash map and its rules: `APP_BASE`, `APP_END`, `RECORD`, `STATUS_PAGE`, `CALIBRATION`, `OPT`, `DRIVE_BYTES`, `spec` (place, size, erase unit and `Rule` of each area), `read_ok`, `erase_ok`, `loader_app_writable` |
| `areas.rs` | wire area to flash area, and the table HELLO lists |
| `fpga_image.rs` | the FPGA flash: `BLOCK`, `SLOT_A_END`, `SLOT_B`, `erase_ok`, `program_ok`, `is_own_image`, the jump record (`JUMP_RECORD`, `is_jump_record`) |
| `formats.rs` | what the flash holds: app record (`APP_MAGIC`, `valid_app`), marker of our bootloader (`BOOT_MARKER`), `is_ours` |
| `image_header.rs` | header of the loader image and its RAM: `MAGIC`, `FORMAT`, `LOADER_VERSION`, `LEN`, `LINK_ADDR`, `MAX_LEN`, `WORK`; `build.rs` puts them into the link script |
| `app_start.rs` | page 0 while the original bootloader is replaced: vectors and a small start code that hand a reset to the app of the original layout |
| `bootwrite.rs`, `swap.rs` | bootloader write: `BOOTLOADER_MAX`, `BOOT_BUFFER`, `loader_boot_writable`; the order of the page writes |
| `engine/mod.rs`, `engine/stream.rs`, `engine/commit.rs`, `engine/sign.rs`, `engine/own_copy.rs`, `engine/image.rs` | every command: the gates, CHECK and WRITE, BOOT and COMMIT, the sign of a begun bootloader write, the original app over the loader's own copy, IMAGE |
| `engine/device.rs` | the traits the engine runs over (`Memories`, `Environment`, `Crc32Stream`) |
| `nor.rs`, `spi_flash.rs`, `bus_quiet.rs` | command sequences of an SPI flash; the two chips and what may be erased in them; the quiet rule of the SPI1 bus |
| `flash.rs`, `crc.rs`, `battery.rs` | the internal flash as a trait; CRC-32 on the CRC unit; battery reading and floor (3500 mV) |
| `cdc.rs`, `cdc/descriptors.rs`, `usb.rs`, `usb/registers.rs` | the USB serial device and the polling USB driver below it |
| `runtime.rs` | timing and link state of the run loop |

Binary (`src/main.rs`), the only code that touches the chip:

| file | what |
|---|---|
| `start.rs` | vector table, start-up |
| `run.rs`, `run/usb_registers.rs` | bring-up and run loop; access to the USB block |
| `chip.rs` | internal flash, SPI flashes, battery and CRC unit behind the traits of the engine |
| `gpio.rs`, `clock.rs`, `spi.rs`, `fmc.rs`, `adc.rs` | the registers of one block each |

The loader's main loop: for every received byte `link.push(byte)` and `while let Some(reply) =
link.serve(&mut chip, &mut handler) { send(reply) }` (`Link::receive` does it for a slice); after every
`IDLE_MS` without a byte `link.idle(...)`, which changes nothing when no byte is held; on a closed port
`link.reset()`.

The reply of RESET, OFF and COMMIT leaves first: the loader waits until the host took its last packet (at most 5 s), serves the
port for 200 ms more (`LINGER_CYCLES` of `src/run.rs`), so that the program on the host can read it, and only then restarts,
switches off or writes the bootloader. A host that unplugs or closes the port meanwhile does not make this longer.

## RAM map

| addresses | use | owner |
|---|---|---|
| 0x20000000 to 0x20001FFF | stack, 8 KB, down from the image | `link.x` `_loader_stack_top` = `LINK_ADDR` |
| 0x20002000 to 0x20007FFF | the loaded image, 24 KB; a link assert holds it | `src/image_header.rs` `LINK_ADDR`, `MAX_LEN` |
| 0x20008000 to 0x2000D7FF | buffer for a whole new bootloader, 22 KB | `src/bootwrite.rs` `BOOT_BUFFER`, `BOOTLOADER_MAX` |
| 0x2000D800 to 0x2000FEFF | working memory, 9984 B, not loaded: zeroed `.bss` (4564 B) and the scratch buffers of the write engine (5120 B) | `src/image_header.rs` `WORK` |
| 0x2000FF00 up | never touched: fault record and restart counter of the app and the bootloader | end of `WORK` |

## Size

Loaded bytes (`arm-none-eabi-objcopy -O binary` of the release build) of the 24,576 of `MAX_LEN`, oldest state first. The
drivers were replaced in parts built side by side: "alone" is a part on the state with the own flash map, without the others.

| state | loaded | free |
|---|---|---|
| BOOT and COMMIT added | 22320 | 2256 |
| own flash map, image header and record check | 22232 | 2344 |
| own memory functions and SPI flash logic | 22184 | 2392 |
| the same and own internal-flash and battery drivers | 22072 | 2504 |
| the same without those, with own pin, clock and SPI drivers | 21232 | 3344 |
| own USB driver alone | 20248 | 4328 |
| all own drivers together | 19272 | 5304 |
| own workspace, code in the gap behind the header | 19184 | 5392 |
| way back, power-off when idle | 21736 | 2840 |
| FPGA slot B with its jump record, a reason for a busy bus | 22472 | 2104 |
| install or way back again after a power cut that left our marker and no reset vector | 23104 | 1472 |
| the original app over the loader's own copy | 24404 | 172 |
| a part of a sign of another app is taken, one reader for the words of a buffer | 24272 | 304 |
| the vectors of the original app only over a page that reads back right | 24276 | 300 |
| the port stays 200 ms behind the last reply (present), image of `ramloader.pin` | 24340 | 236 |

The start code of an update file (128 B) and the image must fit the 24 KB the loader replaces as one: a link assert
refuses an image above 24,448 bytes.

The image of 19184 bytes by module: the sizes `arm-none-eabi-nm -S` gives for functions and constants, each address once. A
function counts for the module it is written in; what the compiler inlined counts for the caller. The assembler code of
`start` has no size in the file: it counts up to the next symbol.

| module | bytes | module | bytes | module | bytes |
|---|---|---|---|---|---|
| `engine` | 4896 | `usb` | 440 | `gpio` | 250 |
| `protocol` | 3882 | `layout` | 364 | `start` | 240 |
| `run` | 2712 | `spi` | 320 | `mem` | 178 |
| `cdc` | 1808 | `crc` | 272 | `areas` | 156 |
| `nor` | 664 | `formats` | 268 | `clock` | 126 |
| `chip` | 560 | `swap` | 262 | `adc` | 118 |
| `spi_flash`, `fpga_image` | 74 each | `fmc` | 64 | no module | 902 |

"No module" is code of `core` and `compiler_builtins` and the pieces the compiler shares between functions. The sum is
18,630; header 32, constants without a symbol 488 and alignment 34 make the 19,184. The deepest stack is 3560 of 8192 B
(static count over the calls).

## Tests

`src/protocol/tests.rs` (codec: the CRC against zlib, documented frame bytes, every request and reply
through encode and decode, refused fields) and `tests_stream.rs` (each single flipped bit of four frames, a
frame cut at every byte with and without reconnect, repeated and skipped sequence numbers, a length field
above the limit, 4 KB of AT text, two frames in one read, one byte per read, false headers). A bad frame
is tested for: handler not called, no reply, the same next sequence number, and the next good frame
answered.
