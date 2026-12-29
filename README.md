# Re:OWON installer

Puts the Re:OWON firmware on an OWON HDS307S oscilloscope over USB, updates it, and goes back to the original firmware.
To use it, read [INSTALL.md](INSTALL.md).

- `flash/ramloader.html`: the page, for a browser with Web Serial. On the web it loads the newest release itself; opened from the disk you choose the file. It needs `ramlaunch/` beside `flash/`.
- `flash/reowon.mjs`: the command line tool. Run `npm ci` here once, then `node flash/reowon.mjs --help`.
- `ramloader/`: the program that both start in the memory of the scope (Rust); its protocol is in `ramloader/README.md`.
- `ramlaunch/`: starts it from the original firmware V8.8.2.
- `agreement/`: tests that the loader and the firmware agree.
- `site/`: puts the page together for https://re-owon.github.io/installer/; `.github/workflows/page.yml` checks and publishes it.
- `firmware/`: the firmware sources. How an install works inside: `docs/17-dualboot-mcu.md` there.

## Build and test

The build of the loader and the tests need the firmware sources. In a git clone, fetch them first: `git submodule update --init`.
You also need rustup, Python 3 and Node.js 20 or newer.

    (cd ramloader && cargo build --release)
    (cd ramloader && cargo test --target x86_64-unknown-linux-gnu)
    (cd agreement && cargo test)
    python3 -I flash/ramloader_page_test.py
    python3 -I flash/reowon_test.py

License: GPL-3.0-or-later, see [LICENSE](LICENSE).
