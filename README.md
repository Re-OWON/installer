# Re:OWON installer

Puts the Re:OWON firmware on an OWON HDS307S, HDS272(S), HDS242(S), HDS2102(S), HDS310S, HDS2202(S) or HDS3202S oscilloscope over USB,
updates it, and goes back to the original firmware. Tried on an HDS307S only.
To use it, read [INSTALL.md](INSTALL.md).

- `webinstall/`: the web pages. `install.html` is the installer, for a browser with Web Serial: on the web it loads the newest release itself and takes the file for your scope, opened from the disk you choose the file. `webinstall/common` is a link; where links do not work, run `python3 webinstall/site_make.py OUTDIR` and open `OUTDIR/install.html`.
- `cli/`: the command line tool. Run `npm ci` in `cli/` once, then `node cli/reowon.mjs --help`.
- `common/`: what the page and the tool share, also [the start from the original firmware V8.8.2](https://re-owon.github.io/firmware/reverse-engineering/stock-ram-launch/).
- `ramloader/`: the program that both start in the memory of the scope (Rust); its protocol is in `ramloader/README.md`.
- `agreement/`: tests that the loader and the firmware agree.
- `webinstall/site_make.py` puts the page together for https://re-owon.github.io/installer/; `.github/workflows/page.yml` checks every change and publishes the page when you start it by hand.
- `firmware/`: the firmware sources. How an install works inside: `docs/developer/17-dualboot-mcu.md` there.

## Build and test

The build of the loader and the tests need the firmware sources. In a git clone, fetch them first: `git submodule update --init`.
You also need rustup, Python 3, Node.js 20 or newer, the binutils for arm-none-eabi, and `npm ci` once in `cli/`.

    (cd ramloader && cargo build --release)     # the loader
    python3 -I check.py                         # the checks that GitHub runs

To change something: make a branch, open a pull request, merge it when `check` is green. That does not change the live page.

To publish the page of `main`: on GitHub open Actions, choose the workflow Page, click Run workflow, keep the branch `main`, and click Run workflow.
The page loads the newest release of the firmware, so make that release first.

License: GPL-3.0-or-later, see [LICENSE](LICENSE).
