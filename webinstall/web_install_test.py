#!/usr/bin/env python3
"""web_install.mjs --live before it meets a scope: the page in the real Chrome on a fake serial port, behind it the console of our app and the
engine of the loader (the program ramloader-host, built here) on chip files. Cases in web_install_test.mjs: a whole install, a battery that
drops during a write, a SIGTERM during a write. All three take about 3.5 minutes.
Run: python3 -I installer/webinstall/web_install_test.py RELEASE [--keep DIR] [--case install|battery|sigterm]... (cwd hds307s/). By hand, on a PC with node and Chrome.
RELEASE: the directory of a release with manifest.json and the update files. First it says whether the loader pin of the page fits the
loader of each of them. The page of the cases has the pin of ramloader-host with the loader hash of RELEASE. Opens no serial port.
Writes: DIR, which must not exist (default: a temporary directory that is removed). Exit: 0 PASS, 1 FAIL, 2 wrong usage."""
import argparse
import json
import os
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(HERE, "..", "common"))
import ramloader_pin as P  # noqa: E402
import site_make  # noqa: E402
from loader_on_pty import build_program, loader_pin  # noqa: E402


def release_loader(release):
    """The SHA-256 of the one loader that the update files of the release hold."""
    with open(os.path.join(release, "manifest.json"), encoding="utf-8") as f:
        loaders = {entry["parts"]["loader"]["sha256"] for entry in json.load(f)["files"]}
    if len(loaders) != 1:
        raise SystemExit("FAIL: the update files of the release hold different loaders")
    return loaders.pop()


def run(release, directory, names):
    loader, site = release_loader(release), os.path.join(directory, "site")
    if site_make.main([site]) != 0:
        return 1
    page = os.path.join(site, site_make.PAGE)
    with open(page, encoding="utf-8") as f:
        html = f.read()
    fits = json.loads(P.page_pin(html))["sha256"] == loader
    print("loader pin of the page: %s the loader of the release (%s)" % ("fits" if fits else "DOES NOT FIT", loader), flush=True)
    program = build_program()
    with open(page, "w", encoding="utf-8") as f:
        f.write(P.page_with_pin(html, json.dumps({**loader_pin(program), "sha256": loader})))
    cases = subprocess.run(["node", os.path.join(HERE, "web_install_test.mjs"), site, release, program, directory, *names], check=False)
    return 0 if fits and cases.returncode == 0 else 1


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("release")
    parser.add_argument("--keep", metavar="DIR")
    parser.add_argument("--case", action="append", default=[], choices=["install", "battery", "sigterm"])
    args = parser.parse_args()
    release = os.path.abspath(args.release)
    if not os.path.isfile(os.path.join(release, "manifest.json")):
        parser.error("no manifest.json in " + release)
    if args.keep:
        os.makedirs(args.keep)
        return run(release, os.path.abspath(args.keep), args.case)
    with tempfile.TemporaryDirectory() as directory:
        return run(release, directory, args.case)


if __name__ == "__main__":
    sys.exit(main())
