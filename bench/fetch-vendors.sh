#!/bin/sh
# Reproduces bench/.vendor/ from scratch: the competing rendering engines,
# the competing physics engines (bench/physics/) and the bundlers used to
# package their adapters and the minimal apps of tools/size.ts (esbuild; Rollup
# with its node resolution; Vite with the Rolldown tools/check-package.ts pins,
# so both measure one toolchain). The generated installation remains untracked
# (bench/.gitignore).
#
#   sh bench/fetch-vendors.sh
#
# Versions are exact so a re-run measures the same code. To move to newer
# releases, change vendor-package.json and re-run; tools/bench.ts records the versions it
# actually found in every results file.
set -eu
here="$(cd "$(dirname "$0")" && pwd)"
vendor="$here/.vendor"
rm -rf "$vendor"
mkdir -p "$vendor"
cp "$here/vendor-package.json" "$vendor/package.json"
cd "$vendor"
# --ignore-scripts: esbuild's postinstall only verifies its platform binary,
# which npm already installs as an optional dependency (@esbuild/<platform>).
npm install --no-audit --no-fund --ignore-scripts --loglevel=error
node -e '
const fs = require("fs");
const out = {};
for (const p of Object.keys(JSON.parse(fs.readFileSync("package.json", "utf8")).dependencies)) {
  out[p] = JSON.parse(fs.readFileSync(`node_modules/${p}/package.json`, "utf8")).version;
}
fs.writeFileSync("versions.json", JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out));
'
