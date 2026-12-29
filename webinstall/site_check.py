#!/usr/bin/env python3
"""May this web page be published? Checks every file of a directory written by site_make.py.

    python3 webinstall/site_check.py SITEDIR

Compares it with the repository this script lies in; writes nothing. One line FAIL <rule> <file>: <what> per fault:
    link-missing   an href or src that, at the address of the page, names no file of the site, no file of this repository on GitHub
                   and not the start page
    link-absolute  a link that starts with / (it would leave the page when that is served from another place)
    changed        a file that differs from the one of the repository, that does not belong to the site, or that is not there
    loader-pin     the page writes through another loader image than the one common/ramloader.pin names
The last line is VERDICT site PASS|FAIL. Exit 0 = PASS, 1 = FAIL, 2 = wrong usage.
"""
import os
import sys
from html.parser import HTMLParser
from urllib.parse import unquote, urldefrag, urljoin

from site_make import PAGE, REPOSITORY, sources

sys.path.insert(0, os.path.join(REPOSITORY, "common"))
import ramloader_pin  # noqa: E402

START = "https://re-owon.github.io/"
ADDRESS = START + "installer/"
ON_GITHUB = "https://github.com/Re-OWON/installer/blob/HEAD/"


def files_below(root):
    return sorted(os.path.relpath(os.path.join(d, f), root) for d, _, names in os.walk(root) for f in names)


def read(root, path):
    with open(os.path.join(root, path), "rb") as f:
        return f.read()


class Attributes(HTMLParser):
    """Collects (line, link) of every href and src."""

    def __init__(self, text):
        super().__init__()
        self.links = []
        self.feed(text)
        self.close()

    def handle_starttag(self, tag, attrs):
        self.links += [(self.getpos()[0], value.strip()) for name, value in attrs if name in ("href", "src") and value]


def check_links(found, path, text):
    for line, link in Attributes(text).links:
        where = "%s:%d" % (path, line)
        if link.startswith("/"):
            yield "link-absolute", where, link
            continue
        address = unquote(urldefrag(urljoin(ADDRESS + path, link)).url)
        if address.startswith(ADDRESS):
            name = address[len(ADDRESS):]
            there = (name + "index.html" if name.endswith("/") or not name else name) in found
        elif address.startswith(ON_GITHUB):
            there = os.path.isfile(os.path.join(REPOSITORY, address[len(ON_GITHUB):]))
        else:
            there = address == START or not address.startswith(START)
        if not there:
            yield "link-missing", where, "%s: nothing is at %s" % (link, address)


def check_copies(site, found):
    source = sources()
    for path in sorted({*found, *source}):
        if path not in found:
            yield "changed", path, "not in the site"
        elif path not in source:
            yield "changed", path, "does not belong to the site"
        elif read(site, path) != read(REPOSITORY, source[path]):
            yield "changed", path, "differs from %s of the repository" % source[path]


def check_pin(site):
    try:
        same = ramloader_pin.parse(ramloader_pin.page_pin(read(site, PAGE).decode())) == ramloader_pin.read(ramloader_pin.PIN_FILE)
    except (OSError, ramloader_pin.Failure) as e:
        yield "loader-pin", PAGE, "cannot be compared with common/ramloader.pin: %s" % e
        return
    if not same:
        yield "loader-pin", PAGE, "pins another loader image than common/ramloader.pin"


def check(site):
    found = files_below(site)
    for path in found:
        if path.endswith(".html"):
            yield from check_links(found, path, read(site, path).decode())
    yield from check_copies(site, found)
    yield from check_pin(site)


def main(args):
    if len(args) != 1 or not os.path.isdir(args[0]):
        print(__doc__.strip(), file=sys.stderr)
        return 2
    faults = list(check(args[0]))
    for fault in faults:
        print("FAIL %-13s %s: %s" % fault)
    print("VERDICT site %s (%d files, %d faults)" % ("FAIL" if faults else "PASS", len(files_below(args[0])), len(faults)))
    return 1 if faults else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
