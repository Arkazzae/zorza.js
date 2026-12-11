#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 2 || -e "$2" ]]; then
  echo 'Usage: bash bench/pyre/prepare.sh <StellarrActivities checkout> <new work directory>' >&2
  exit 2
fi
if [[ -n $(git status --porcelain --untracked-files=no) ]]; then
  echo 'Prepare from a clean Zorza revision' >&2
  exit 2
fi
pyre=5a78c3ae770a831eb35e968fb5a93581744ab22e
revision=$(git rev-parse HEAD)
mkdir -p "$2"
work=$(cd "$2" && pwd)
mkdir "$work/original" "$work/activity"
git -C "$1" archive "$pyre" pyre | tar -xf - -C "$work/original"
cp -R "$work/original/pyre" "$work/activity/"
for patch in adapter camera-audit packed-overlay; do
  git -C "$work/activity" apply "$PWD/bench/results/070-pyre-pilot/$patch.patch"
done

node tools/build-package.ts --out "$work/package"
archive=$(npm pack "$work/package" --pack-destination "$work" --quiet)
pnpm=(npx --yes pnpm@10.23.0)
(
  cd "$work/activity/pyre"
  "${pnpm[@]}" add --ignore-scripts "$work/$archive"
  "${pnpm[@]}" typecheck
  "${pnpm[@]}" test
  node tools/build.mjs --bench
)
site="$work/site"
cp -R "$work/activity/pyre/dist" "$site"
cp bench/pyre/page.mjs "$site/src/pilot070-timing.js"
sed 's/pilot070\.js/pilot070-timing.js/' "$site/pilot070.html" > "$site/pilot070-timing.html"
node --input-type=module - "$work/prepared.json" "$revision" "$pyre" "$work/$archive" "$site" <<'JS'
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { siteDigest } from './bench/pyre/pins.ts';
const [file, revision, pyre, archive, site] = process.argv.slice(2);
const archiveSha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
writeFileSync(file, JSON.stringify({ revision, pyre, archiveSha256, siteSha256: siteDigest(site) }, null, 2));
JS
