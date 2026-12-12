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
if [ -L "$vendor" ]; then
  echo "Vendor sync requires a private directory: $vendor is a symlink." >&2
  exit 1
fi
mkdir -p "$vendor"
stage="$vendor/.npm-sync"
if ! mkdir "$stage"; then
  echo "Vendor sync already has a staging directory at $stage." >&2
  exit 1
fi
rollback() {
  for entry in package.json package-lock.json versions.json node_modules; do
    if [ -e "$stage/published/$entry" ]; then
      rm -rf "$vendor/$entry"
    fi
    if [ -e "$stage/previous/$entry" ] || [ -L "$stage/previous/$entry" ]; then
      mv "$stage/previous/$entry" "$vendor/$entry"
    fi
  done
  rm -rf "$stage"
}
trap rollback EXIT
trap 'exit 1' HUP INT TERM
mkdir "$stage/previous" "$stage/published"
cp "$here/vendor-package.json" "$stage/package.json"
# Retain compatible transitive pins when adding a dependency or resyncing an existing installation.
if [ -f "$vendor/package-lock.json" ]; then
  cp "$vendor/package-lock.json" "$stage/package-lock.json"
fi
cd "$stage"
# --ignore-scripts: esbuild's postinstall only verifies its platform binary,
# which npm already installs as an optional dependency (@esbuild/<platform>).
npm install --no-audit --no-fund --ignore-scripts --loglevel=error
node -e '
const fs = require("node:fs");
const { dependencies } = JSON.parse(fs.readFileSync("package.json", "utf8"));
const { packages } = JSON.parse(fs.readFileSync("package-lock.json", "utf8"));
const out = {};
for (const [name, expected] of Object.entries(dependencies)) {
  const relative = `node_modules/${name}`;
  const installed = JSON.parse(fs.readFileSync(`${relative}/package.json`, "utf8")).version;
  if (expected !== packages[""]?.dependencies?.[name] || expected !== packages[relative]?.version || expected !== installed) {
    throw new Error(`Vendor ${name} differs from its manifest pin (${expected}).`);
  }
  out[name] = installed;
}
fs.writeFileSync("versions.json", JSON.stringify(out, null, 2) + "\n");
console.log(JSON.stringify(out));
'
cd "$vendor"
# Publish only managed entries. Tools stored beside them, including the KTX encoder, stay in place.
for entry in package.json package-lock.json versions.json node_modules; do
  if [ -e "$entry" ] || [ -L "$entry" ]; then
    mv "$entry" "$stage/previous/$entry"
  fi
  touch "$stage/published/$entry"
  mv "$stage/$entry" "$entry"
done
trap - EXIT
rm -rf "$stage"
