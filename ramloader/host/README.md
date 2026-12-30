# The RAM loader as a program of the PC

`ramloader-host` runs the protocol `Link` and the write engine of the loader image on the PC. The unit
behind them is the flash double of the engine tests (`ramloader/src/engine/double.rs`) with its chips in files.
It is for tests of the host tools; nothing of it is in the image.

Build and test in `ramloader/`: `cargo build --release -p ramloader-host --target x86_64-unknown-linux-gnu`,
`cargo test --release -p ramloader-host --target x86_64-unknown-linux-gnu`.

- `ramloader-host --info` prints one JSON object: `image` (the bytes in hex), `link_address`,
  `start_address` (the entry, with the Thumb bit) and `pin` (the fields of the pin of the host tools).
- `ramloader-host DIR` serves request frames from stdin and writes the replies to stdout. The end of stdin is
  the closed port: the program ends. A silence of `IDLE_MS` gives an incomplete frame up, as on the unit.

Files of `DIR`, each a whole chip of its exact size: `internal.bin` (512 KB), `option.bin` (48 B), `drive.bin`
(8 MB), `fpga.bin` (2 MB). Every erase and program is in the file before the engine goes on, so the program
may be stopped at any time and started again on the same files.

`settings.txt` in `DIR` may be missing. It is read again whenever bytes arrive. One `name = value` a line:

| name | value | default |
|---|---|---|
| `battery_mv` | the reading in mV, or `none` | 4000 |
| `chip_id` | the device id, `0x` for hexadecimal | 0x12345678 |
| `image` | `intact`, or `changed`: the CRC unit answers wrong for the bytes of the loader image | `intact` |
| `cut` | `none`, or `N before`, `N half`, `N after`: the power goes at erase or program N of the flash, counted from 0 at the start of the program, over WRITE and COMMIT. The request it falls into has no reply (that of a COMMIT is sent before its first erase). An N that is over already does nothing | `none` |
| `commit_fault` | `none`, or `N`: from erase or program N (from 0) of a COMMIT on, each one is a flash fault and changes nothing | `none` |
| `page_fault` | `none`, or the address of a page of the internal flash, `0x` for hexadecimal: each erase and program in it is a flash fault and changes nothing | `none` |

stderr has `served N replied M unfinished A` at the start and after each piece of input. N and M are all bytes so
far, so a host knows when no reply will come; A is the codes of the areas the engine calls unfinished, with commas, or `-`.
Before it, one line for each run of flash operations since the last one: `erase` or
`program`, the chip (`internal`, `drive`, `fpga`), the address in hexadecimal and the length. When the loader stops, no `served` line follows its last replies; at last comes `end: port closed`, `end: reset`, `end: off` (exit 0) or
`end: power cut` (exit 3). A file or pipe fault ends it with exit 1, a wrong argument with 2.
