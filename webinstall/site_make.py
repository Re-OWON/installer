#!/usr/bin/env python3
"""Put the web page of the installer together from the files of this repository: copies, no network.

    python3 webinstall/site_make.py OUTDIR        OUTDIR must not exist

The page is served at https://re-owon.github.io/installer/. What goes out: index.html, install.html and the scripts
it loads from webinstall/, those of common/ as common/, LICENSE as LICENSE.txt (a browser shows it). No text is changed. Check the result with site_check.py OUTDIR.
Exit 0 = written, 1 = failed (OUTDIR may be incomplete), 2 = wrong usage.
"""
import os
import re
import shutil
import sys

REPOSITORY = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PAGE = "install.html"
SCRIPT = re.compile(r'<script src="([^"]+)">')


def sources():
    """{file of the site: its file in the repository}"""
    with open(os.path.join(REPOSITORY, "webinstall", PAGE), encoding="utf-8") as f:
        names = ["index.html", PAGE, *map(os.path.normpath, SCRIPT.findall(f.read()))]
    # webinstall/common is a link for a page opened from a checkout; where links do not work it is a text file, so common/ is read itself
    return {"LICENSE.txt": "LICENSE", **{name: name if name.startswith("common/") else "webinstall/" + name for name in names}}


def main(args):
    if len(args) != 1 or args[0].startswith("-") or os.path.lexists(args[0]):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    files = sources()
    for name, source in files.items():
        if name.startswith("..") or not os.path.isfile(os.path.join(REPOSITORY, source)):
            print("site: %s loads %s, which is no file of this repository" % (PAGE, source), file=sys.stderr)
            return 1
        os.makedirs(os.path.dirname(os.path.join(args[0], name)), exist_ok=True)
        shutil.copyfile(os.path.join(REPOSITORY, source), os.path.join(args[0], name))
    print("site: %d files in %s" % (len(files), args[0]))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
