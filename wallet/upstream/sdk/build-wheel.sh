#!/bin/bash
# Rebuild into a new directory without modifying source or a previously tested wheel.
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")" && pwd)
dest=${1:?Pass a NEW directory for the built wheel}
mkdir "$dest"
dest=$(cd "$dest" && pwd)
stage=$(mktemp -d "$dest/build.XXXXXXXX")
cp -R "$root/xchain" "$root/setup.py" "$stage/"
cd "$stage"
export PYTHONDONTWRITEBYTECODE=1 SOURCE_DATE_EPOCH=1797584400
python3 -B setup.py --quiet bdist_wheel --dist-dir "$dest"
