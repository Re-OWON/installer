# Re:OWON installer

Puts the Re:OWON firmware on an OWON HDS307S oscilloscope over USB, updates it, and goes back to the original firmware.
To use it, read [INSTALL.md](INSTALL.md).

- `flash/ramloader.html`: the page, for a browser with Web Serial. On the web it loads the newest release itself; opened from the disk you choose the file. It needs `ramlaunch/` beside `flash/`.
- `flash/reowon.mjs`: the command line tool. Run `npm ci` here once, then `node flash/reowon.mjs --help`.
- `ramloader/`: the program that both start in the memory of the scope (Rust); its protocol is in `ramloader/README.md`.
- `ramlaunch/`: starts it from the original firmware V8.8.2.
- `agreement/`: tests that the loader and the firmware agree.
- `site/`: puts the page together for https://re-owon.github.io/installer/; `.github/workflows/page.yml` checks every change and publishes the page from `main`.
- `firmware/`: the firmware sources. How an install works inside: `docs/17-dualboot-mcu.md` there.

## Build and test

The build of the loader and the tests need the firmware sources. In a git clone, fetch them first: `git submodule update --init`.
You also need rustup, Python 3, Node.js 20 or newer, the binutils for arm-none-eabi, and `npm ci` once here and once in `ramlaunch/`.

    (cd ramloader && cargo build --release)     # the loader
    python3 -I check.py                         # the checks that GitHub runs

To change something: make a branch, open a pull request, merge it when `check` is green. The page then goes out from `main`.

License: GPL-3.0-or-later, see [LICENSE](LICENSE).
