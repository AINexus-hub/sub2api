#!/usr/bin/python3
"""Interactively update a production Zayu key without argv, env, or command history."""

import argparse
import getpass
import os
from pathlib import Path
import re
import tempfile
import warnings

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("group", help="key group name, e.g. default or shared")
args = parser.parse_args()
if os.geteuid() != 0:
    parser.error("run as root from an interactive SSH terminal")
if not re.fullmatch(r"[a-z0-9][a-z0-9_-]{0,63}", args.group):
    parser.error("expected a lowercase key group name (letters, digits, _ or -)")

root = Path("/etc/claude-pool-dashboard/secrets")
folder = root / args.group
with warnings.catch_warnings():
    warnings.simplefilter("error", getpass.GetPassWarning)
    key = getpass.getpass(f"{args.group} Zayu key (hidden): ").strip()
if not re.fullmatch(r"zp_[A-Za-z0-9_-]{10,4093}", key):
    parser.error("expected a Zayu key beginning with zp_")
root.parent.mkdir(mode=0o700, exist_ok=True)
root.mkdir(mode=0o700, exist_ok=True)
for parent in (root.parent, root):
    os.chown(parent, 0, 0)
    os.chmod(parent, 0o700)
folder.mkdir(mode=0o750, exist_ok=True)
os.chown(folder, 0, 1000)
os.chmod(folder, 0o750)
for other in root.glob("*/api-key"):
    if other.parent != folder and key == other.read_text().strip():
        parser.error("different key groups must use different keys")

fd, name = tempfile.mkstemp(prefix=".new-", dir=folder)
try:
    with os.fdopen(fd, "w", encoding="ascii") as dest:
        dest.write(key + "\n")
        dest.flush()
        os.fchown(dest.fileno(), 0, 1000)
        os.fchmod(dest.fileno(), 0o440)
        os.fsync(dest.fileno())
    os.replace(name, folder / "api-key")
finally:
    Path(name).unlink(missing_ok=True)
print(f"{args.group}: key saved. This group will pick it up on the next request.")
