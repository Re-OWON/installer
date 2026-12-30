# Re:OWON installer

Puts the Re:OWON firmware on an OWON HDS307S, HDS272(S), HDS242(S), HDS2102(S) or HDS310S oscilloscope over USB, updates it, and goes back to
the original firmware. It has run on an HDS307S only. The release file for the HDS2102(S) and HDS310S has only been simulated.
To use it, read [INSTALL.md](INSTALL.md).

- `webinstall/`: the web pages. `install.html` is the installer, for a browser with Web Serial: on the web it loads the newest release itself and takes the file for your scope, opened from the disk you choose the file. `webinstall/common` is a link; where links do not work, run `python3 webinstall/site_make.py OUTDIR` and open `OUTDIR/install.html`.
- `cli/`: the command line tool. Run `npm ci` in `cli/` once, then `node cli/reowon.mjs --help`.
- `common/`: what the page and the tool share, also [the start from the original firmware V8.8.2](https://re-owon.github.io/firmware/reverse-engineering/stock-ram-launch/).
- `ramloader/`: the program that both start in the memory of the scope (Rust); its protocol is in `ramloader/README.md`.
- `agreement/`: tests that the loader and the firmware agree.
- `webinstall/site_make.py` puts the page together for https://re-owon.github.io/installer/; `.github/workflows/page.yml` checks every change and publishes the page from `main`.
- `firmware/`: the firmware sources. How an install works inside: `docs/developer/17-dualboot-mcu.md` there.

## Build and test

The build of the loader and the tests need the firmware sources. In a git clone, fetch them first: `git submodule update --init`.
You also need rustup, Python 3, Node.js 20 or newer, the binutils for arm-none-eabi, and `npm ci` once in `cli/`.

    (cd ramloader && cargo build --release)     # the loader
    python3 -I check.py                         # the checks that GitHub runs

To change something: make a branch, open a pull request, merge it when `check` is green. The page then goes out from `main`.

License: GPL-3.0-or-later, see [LICENSE](LICENSE).
