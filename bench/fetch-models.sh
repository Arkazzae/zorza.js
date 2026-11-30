#!/bin/sh
# Fetches the reference models of the quality suite (bench/quality/) into
# bench/.models/: the Khronos glTF Sample Assets named in
# bench/quality/models.ts, each as its binary variant together with its
# licence and metadata, at the commit pinned there. Nothing here is committed
# (bench/.gitignore): the models carry their own licences, which the suite
# copies into every report.
#
#   sh bench/fetch-models.sh
#
# The commit is exact so a re-run compares the same files. A different pinned
# commit empties the folder first; otherwise only missing files are fetched,
# so a model added to the list costs one download.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
models="$here/.models"
# The list and the commit have one home, the suite's own module.
list="$(node --input-type=module -e '
import { pathToFileURL } from "node:url";
const { ASSETS_REPO, ASSETS_COMMIT, MODELS } = await import(pathToFileURL(process.argv[1]).href);
console.log(ASSETS_REPO);
console.log(ASSETS_COMMIT);
for (const m of MODELS) console.log(m.name);
' "$here/quality/models.ts")"
repo="$(printf '%s\n' "$list" | sed -n 1p)"
commit="$(printf '%s\n' "$list" | sed -n 2p)"
names="$(printf '%s\n' "$list" | sed -n '3,$p')"
raw="https://raw.githubusercontent.com/${repo#https://github.com/}/$commit/Models"

if [ -f "$models/commit.txt" ] && [ "$(cat "$models/commit.txt")" != "$commit" ]; then
  rm -rf "$models"
fi
mkdir -p "$models"
printf '%s\n' "$commit" > "$models/commit.txt"

fetch() {
  # Into a temporary name first: an interrupted download must not look like a file.
  if [ ! -s "$2" ]; then
    curl -sSfL --retry 3 -o "$2.part" "$1"
    mv "$2.part" "$2"
  fi
}

count=0
for name in $names; do
  mkdir -p "$models/$name"
  fetch "$raw/$name/glTF-Binary/$name.glb" "$models/$name/$name.glb"
  fetch "$raw/$name/LICENSE.md" "$models/$name/LICENSE.md"
  fetch "$raw/$name/metadata.json" "$models/$name/metadata.json"
  count=$((count + 1))
done
echo "fetched $count models at $commit into $models ($(du -sh "$models" | cut -f1))"
