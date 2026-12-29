#!/bin/sh
# Fetches the pinned reference upscaler of the comparison (plan 0.9.0, "Upscaler comparison") and bundles its engine-free
# core into bench/.vendor/upscaler/reference-core.js (untracked). The reference is pmndrs/upscaler (MIT) at one commit,
# with the one package its core imports. It is code to measure against: nothing of it is used by the engine.
#
#   sh bench/upscaler/fetch.sh            ESBUILD=<path> names another esbuild than bench/.vendor's (fetch-vendors.sh)
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
out="$here/../.vendor/upscaler"
esbuild="${ESBUILD:-$here/../.vendor/node_modules/.bin/esbuild}"
commit=f6e52098edffb66e16298a30c53b4da37b4b7d7f
integrity=sha512-WIeAeJn4CAfDp
[ -x "$esbuild" ] || { echo "no esbuild at $esbuild: run sh bench/fetch-vendors.sh, or set ESBUILD" >&2; exit 1; }
rm -rf "$out"
mkdir -p "$out/source/node_modules/@pmndrs/downsampler" "$out/pack"
git -C "$out/source" init -q
git -C "$out/source" fetch -q --depth 1 https://github.com/pmndrs/upscaler.git "$commit"
git -C "$out/source" checkout -q FETCH_HEAD
[ "$(git -C "$out/source" rev-parse HEAD)" = "$commit" ] || { echo "the reference is not at $commit" >&2; exit 1; }
(cd "$out/pack" && npm pack --json --ignore-scripts @pmndrs/downsampler@0.1.1 > pack.json)
grep -q "\"integrity\": \"$integrity" "$out/pack/pack.json" || { echo "the downsampler package is not the pinned one" >&2; exit 1; }
tar -xzf "$out/pack/pmndrs-downsampler-0.1.1.tgz" -C "$out/source/node_modules/@pmndrs/downsampler" --strip-components=1
"$esbuild" "$out/source/packages/core/src/index.ts" --bundle --format=esm --target=es2022 --log-level=warning \
  --outfile="$out/reference-core.js"
echo "$out/reference-core.js"
