#!/bin/sh
# Reruns the 0.7.2 release evidence that needs no quiet machine (tools/qualify-072.ts): the full GPU manifest at
# 300 frame intervals, WebGPU first, then WebGL 2; the 51 reference models per backend against the 0.7.1 digests;
# and the Node suite with the skinned Fox pack. Each group takes the shared heavy lock (/tmp/zorza-heavy.lock.d)
# for itself and gives it back when it ends; the next waits at least 20 s before asking again. Each group's line
# prints how long it held the lock and the load.
#
#   sh bench/qualify-072.sh [--out .shots/qualify-072] [--steps build,gpu,quality,node] [--yield 30] [--resume]
#
# The summary is <out>/summary.md and summary.json. The reference models and pinned vendors must be in bench/.models
# and bench/.vendor. When either is missing, QUALIFY_DATA=/path/to/another/checkout/bench copies it from there,
# otherwise bench/fetch-models.sh and bench/fetch-vendors.sh fetch it.
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
for dir in .models .vendor; do
  if [ -e "bench/$dir" ]; then continue; fi
  if [ -n "${QUALIFY_DATA:-}" ] && [ -d "$QUALIFY_DATA/$dir" ]; then
    echo "qualify-072: copying $QUALIFY_DATA/$dir" >&2
    cp -cR "$QUALIFY_DATA/$dir" "bench/$dir" 2>/dev/null || cp -R "$QUALIFY_DATA/$dir" "bench/$dir"
  elif [ "$dir" = .models ]; then
    sh bench/fetch-models.sh
  else
    sh bench/fetch-vendors.sh
  fi
done
exec node tools/qualify-072.ts "$@"
