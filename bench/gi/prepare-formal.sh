#!/usr/bin/env bash
set -euo pipefail

if [[ $# != 1 || -e "$1" ]]; then
  echo 'Usage: bash bench/gi/prepare-formal.sh <new workspace directory>' >&2
  exit 2
fi
if [[ -n $(git status --porcelain) ]]; then
  echo 'Prepare formal GI timing from a clean candidate checkout' >&2
  exit 2
fi

mkdir -p "$1"
work=$(cd "$1" && pwd)
revision=$(git rev-parse HEAD)
ddgi=fd25b5a5f33990a3d883a68f2299e880760134a0
node tools/build-package.ts --out "$work/package"
tarball=$(npm pack "$work/package" --pack-destination "$work" --quiet)
npm install --prefix "$work/site" --ignore-scripts --no-save "$work/$tarball"
node bench/gi/install-fixture.ts "$work/site"

mkdir -p "$work/ddgi" "$work/comparison/bench/gi" "$work/comparison/examples/lifecycle" "$work/comparison/node_modules/@pmndrs"
curl -fLsS "https://codeload.github.com/pmndrs/gi/tar.gz/$ddgi" | tar -xz --strip-components=1 -C "$work/ddgi"
(cd "$work/ddgi" && npx --yes pnpm@10.23.0 install --ignore-scripts --frozen-lockfile &&
  npx --yes pnpm@10.23.0 build)
node -e 'if (require(process.argv[1]).version !== "0.187.0") process.exit(1)' "$work/ddgi/node_modules/three/package.json"
ln -s "$work/ddgi/packages/gi" "$work/comparison/node_modules/@pmndrs/gi"
ln -s "$work/ddgi/node_modules/three" "$work/comparison/node_modules/three"
cp bench/gi/{pmndrs.mjs,rig.ts,reference.ts,motion.ts,observation.ts} "$work/comparison/bench/gi/"
cp examples/lifecycle/harness.ts "$work/comparison/examples/lifecycle/"
sed 's#./pmndrs.mjs#./bench/gi/pmndrs.mjs#' bench/gi/pmndrs.html > "$work/comparison/index.html"
(cd "$work/comparison" && "$work/ddgi/node_modules/.bin/vite" build --base ./)
printf '{"revision":"%s","ddgi":"%s","three":"0.187.0"}\n' "$revision" "$ddgi" > "$work/prepared.json"
