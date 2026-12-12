#!/bin/sh
# Runs the 0.7.0 qualification queue (tools/qualify-070.ts) unattended on the release Mac. It refuses to start on
# battery, samples 10 s of foreign load with the harness's own quiet check and prints the busiest processes, keeps
# the Mac awake with caffeinate while the queue runs, and gives the queue a stop file the owner can create to pause it.
#
#   sh bench/qualify-unattended.sh --name <run> --baseline-root <v0.6.0 checkout> [queue options]
#
# Every argument goes to the queue. QUALIFY_STOP_FILE moves the stop file (default bench/.runs/qualify-unattended.stop).
# Close GUI apps first: a launch may see at most 1.0 foreign CPU core and 10 % idle GPU use. WindowServer and an IDE
# alone idle at about 0.6 cores, and GUI apps keep the GPU busy.
set -eu
root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
for arg in "$@"; do
  case "$arg" in
    --stop-file|--stop-file=*) echo "qualify-unattended: set QUALIFY_STOP_FILE instead of --stop-file" >&2; exit 2 ;;
  esac
done
if ! command -v pmset >/dev/null 2>&1 || ! command -v caffeinate >/dev/null 2>&1; then
  echo "qualify-unattended: needs macOS (pmset and caffeinate)" >&2
  exit 1
fi
if ! pmset -g batt | grep -q "'AC Power'"; then
  echo "qualify-unattended: the Mac is not on AC power; connect it before a timing window" >&2
  exit 1
fi
stop_file="${QUALIFY_STOP_FILE:-$root/bench/.runs/qualify-unattended.stop}"
if [ -e "$stop_file" ]; then
  echo "qualify-unattended: remove $stop_file to start" >&2
  exit 1
fi
mkdir -p "$(dirname "$stop_file")"
# The wrapper reports on stderr, so the queue's own output (such as --plan JSON) stays clean.
echo "qualify-unattended: sampling foreign load for 10 s" >&2
node --input-type=module -e "
import { measureQuietMachine, QUIET_LIMITS } from './tools/bench/machine.ts';
const state = await measureQuietMachine(10, QUIET_LIMITS);
console.error('foreign CPU ' + state.foreignCores + ' cores (limit ' + QUIET_LIMITS.foreignCores + '), idle GPU ' +
  (state.idleGpu ?? '?') + ' % busy (limit ' + QUIET_LIMITS.idleGpu + ')');
for (const entry of state.top) console.error('  ' + entry.cores.toFixed(2) + '  ' + entry.command);
console.error(state.quiet ? 'quiet now' : 'not quiet: ' + state.reasons.join('; '));
"
echo "qualify-unattended: to pause at the next repetition or row boundary, run: touch $stop_file" >&2
exec caffeinate -dimsu node tools/qualify-070.ts --stop-file "$stop_file" "$@"
