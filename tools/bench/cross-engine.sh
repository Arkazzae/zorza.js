#!/bin/bash
# Unattended cross-engine render comparison on a shared Linux bench host: one strict, one-repetition tools/bench.ts
# batch per repetition, scene and backend, each under the host lock, with the rows rotated by repetition. It resumes
# without repeating a kept launch, retries what the protocol refused, logs its progress and ends with a DONE file.
# tools/bench/cross-engine.ts plans the batches and judges the result.
#
#   cross-engine.sh run --name NAME --commit SHA [--reps 9] [--scenes a,b] [--backends webgpu,webgl2]
#                       [--extra-engines e1,e2] [--wait-for FILE:TEXT]
#   cross-engine.sh status --name NAME
#   cross-engine.sh diag --name NAME --scene SCENE --engine ENGINE        one capped launch through the same lock and
#                                                                         batch, without waiting for other sessions
#   cross-engine.sh analyse --name NAME [cross-engine.ts analyse options]
#
# Copy this script with cross-engine.ts and gate.ts into one directory outside the measured tree. Environment (the
# defaults are the h3 layout): XC_HOME (~/zorza-bench), XC_CLONE (the measured clone, $XC_HOME/x072), XC_ENV (the
# host's Chrome and Node set-up, sourced first), XC_LOCK (the host lock), XC_GL_FLAGS (CHROME_FLAGS for the WebGL 2
# batches; default the WebGPU flags), XC_GL_PROFILE (hardware, or h3 for Vulkan ANGLE on the R9700),
# XC_QUIET_WAIT (seconds tools/bench.ts waits for quiet, 120), XC_BATCH_LIMIT
# (hard limit of one batch inside the lock, 19m). Create $state/STOP to stop before the next batch.
# For runs other than the standard comparison, and for hosts that clean the clone between parts:
#   XC_STATE        where run directories and the build marker live (default $XC_CLONE/.xc); keep it outside a clone
#                   that is cleaned, and outside a host lock the caller already holds (XC_LOCK must then be private)
#   XC_RUNS         raw batches (default $XC_CLONE/bench/.runs)
#   XC_RES          the one launch resolution of the run (default 1920x1080)
#   XC_MODES        frame modes of the run: capped,uncapped (default) or one of them
#   XC_ROWS_FILE    JSON rows in place of the standard ones: { webgpu: { controls: { a, b, c, d }, competitors, floor }, webgl2: ... }
#   XC_TREES        space-separated name=path checkouts for tools/bench.ts --zorza-tree, built with the run
#   XC_DEADLINE     unix seconds: start no batch that XC_BATCH_ESTIMATE seconds (default 600) would carry past it;
#                   the run then ends as stopped and resumes with the same command
#   XC_REPROBE=0    reuse the WebGL renderers of an earlier `probe` of this run; every launch still checks its own canvas
# Load scenes (load, load:ktx2) take one cold launch per row and repetition and are judged on the first frame.
set -u
XC_HOME=${XC_HOME:-$HOME/zorza-bench}
XC_CLONE=${XC_CLONE:-$XC_HOME/x072}
XC_ENV=${XC_ENV:-$XC_HOME/env-gpuperf.sh}
XC_LOCK=${XC_LOCK:-$XC_HOME/bench.lock}
XC_QUIET_WAIT=${XC_QUIET_WAIT:-120}
XC_BATCH_LIMIT=${XC_BATCH_LIMIT:-19m}
XC_TMP=${XC_TMP:-/tmp/xc-$(id -u)}
XC_STATE=${XC_STATE:-$XC_CLONE/.xc}
XC_RES=${XC_RES:-1920x1080}
XC_MODES=${XC_MODES:-capped,uncapped}
XC_ROWS_FILE=${XC_ROWS_FILE:-}
XC_TREES=${XC_TREES:-}
XC_DEADLINE=${XC_DEADLINE:-}
XC_BATCH_ESTIMATE=${XC_BATCH_ESTIMATE:-600}
XC_REPROBE=${XC_REPROBE:-1}
export XC_STATE XC_RES XC_ROWS_FILE XC_TREES
TOOL_DIR=$(cd "$(dirname "$0")" && pwd -P)
TOOL=$TOOL_DIR/cross-engine.ts
SELF=$TOOL_DIR/$(basename "$0")
RUNS=${XC_RUNS:-$XC_CLONE/bench/.runs}
TIMING_LOCK=/tmp/zorzajs-bench-timing.lock

# shellcheck disable=SC1090
source "$XC_ENV" || { echo "cannot source $XC_ENV" >&2; exit 1; }
WEBGPU_FLAGS=$CHROME_FLAGS
XC_GL_FLAGS=${XC_GL_FLAGS:-$CHROME_FLAGS}
XC_GL_PROFILE=${XC_GL_PROFILE:-hardware}
cd "$XC_CLONE" || exit 1
CLONE_REAL=$(pwd -P)
export CHROME="$CLONE_REAL/tools/chrome-xvfb.sh" CHROME_HEADLESS=0

cmd=${1:-}; shift || true
name="" commit="" reps=9 scenes="static10k,instances100k,skinned200,lights500,static10k:merge=0,particles"
backends="webgpu,webgl2" extra="" wait_for="" scene="" engine=""
while [ $# -gt 0 ]; do
  case "$1" in
    --name) name=$2; shift 2 ;;
    --commit) commit=$2; shift 2 ;;
    --reps) reps=$2; shift 2 ;;
    --scenes) scenes=$2; shift 2 ;;
    --backends) backends=$2; shift 2 ;;
    --extra-engines) extra=$2; shift 2 ;;
    --wait-for) wait_for=$2; shift 2 ;;
    --scene) scene=$2; shift 2 ;;
    --engine) engine=$2; shift 2 ;;
    *) break ;;
  esac
done
if [ "${cmd#_}" = "$cmd" ]; then
  case "$name" in
    ''|[!A-Za-z0-9]*|*[!A-Za-z0-9._-]*|*--*|*-) echo "cross-engine.sh: invalid run name" >&2; exit 2 ;;
  esac
fi
state=$XC_STATE/runs/$name
BUILT=$XC_STATE/built-commit; export BUILT
tree_args=(); for t in $XC_TREES; do tree_args+=(--zorza-tree "$t"); done
built_key() { echo "$1${XC_TREES:+ $XC_TREES}"; }
log() { echo "$(date -Is) $*" | tee -a "$state/progress.log"; }
load() { cut -d' ' -f1-3 /proc/loadavg; }

# Inside the host lock: one tools/bench.ts batch, then clean-up of what a killed batch leaves behind.
batch_in_lock() {
  local bname=$1 bscene=$2 bengines=$3 bmode=$4 bbackend=$5 bcommit=$6 flags
  [[ $bname =~ ^[A-Za-z0-9][A-Za-z0-9._-]*--r[0-9]+--(webgpu|webgl2)--[A-Za-z0-9_]+--p[0-9]+$ ]] || return 93
  [ "$(pwd -P)" = "$CLONE_REAL" ] || { echo "wrong tree $(pwd -P)"; return 90; }
  [ "$(git rev-parse HEAD)" = "$bcommit" ] || { echo "HEAD $(git rev-parse HEAD) is not $bcommit"; return 91; }
  [ "$(cat "$BUILT" 2>/dev/null)" = "$(built_key "$bcommit")" ] || { echo "bench/.out was not built from $bcommit"; return 92; }
  mkdir -p "$RUNS" || return 93
  mkdir "$RUNS/$bname" || { echo "batch $bname already exists"; return 93; }
  printf '%s\n' "$bcommit" > "$RUNS/$bname/commit" || return 93
  echo "lock taken $(date -Is), load $(load), head $(git rev-parse HEAD)"
  pgrep -af 'tools/bench.ts' | grep -v ' _batch ' || true
  flags=$WEBGPU_FLAGS; [ "$bbackend" = webgl2 ] && flags=$XC_GL_FLAGS
  local modeflag=(); [ "$bmode" = capped ] && modeflag=(--capped-only); [ "$bmode" = uncapped ] && modeflag=(--uncapped-only)
  [ "$bmode" = cold ] && modeflag=(--load-reps 1)
  [ "$bbackend" != webgl2 ] || modeflag+=(--webgl-profile "$XC_GL_PROFILE")
  mkdir -p "$XC_TMP"
  local started; started=$(date +%s)
  echo "CHROME_FLAGS=$flags"
  timeout -k 30 "$XC_BATCH_LIMIT" env TMPDIR="$XC_TMP" CHROME_FLAGS="$flags" node tools/bench.ts --suite render \
    --scenes "$bscene" --engines "$bengines" --res "$XC_RES" --reps 1 --strict --skip-build --no-heap \
    --quiet-wait "$XC_QUIET_WAIT" --requeue 0 --out "$bname" "${tree_args[@]}" "${modeflag[@]}"
  local rc=$?
  pkill -KILL -f "$XC_TMP/zorza-bench-" 2>/dev/null && echo "killed processes left in $XC_TMP"
  if [ -f "$TIMING_LOCK" ] && [ "$(stat -c %Y "$TIMING_LOCK")" -ge "$started" ]; then
    local owner; owner=$(node -e 'try { console.log(JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).pid) } catch { console.log(0) }' "$TIMING_LOCK")
    if [ "$owner" -gt 0 ] && ! kill -0 "$owner" 2>/dev/null; then rm -f "$TIMING_LOCK" && echo "removed the timing lock of this batch's ended process $owner"; fi
  fi
  rm -rf "${XC_TMP:?}"/zorza-bench-* 2>/dev/null
  echo "batch exit $rc $(date -Is), load $(load)"
  return $rc
}

# Inside the host lock: open a WebGL row with the same profile as the measured launches.
probe_in_lock() {
  local pname=$1 pengine=$2 pscene=$3 pcommit=$4
  [ "$(pwd -P)" = "$CLONE_REAL" ] && [ "$(git rev-parse HEAD)" = "$pcommit" ] && [ "$(cat "$BUILT" 2>/dev/null)" = "$(built_key "$pcommit")" ] || { echo "wrong tree"; return 90; }
  echo "lock taken $(date -Is), load $(load); CHROME_FLAGS=$XC_GL_FLAGS"
  mkdir -p "$XC_TMP"
  timeout -k 30 5m env TMPDIR="$XC_TMP" CHROME_FLAGS="$XC_GL_FLAGS" node tools/bench.ts --suite render --probe "$pengine,$pscene" \
    --res "$XC_RES" --skip-build --out "$pname" --webgl-profile "$XC_GL_PROFILE" "${tree_args[@]}"
  local rc=$?
  pkill -KILL -f "$XC_TMP/zorza-bench-" 2>/dev/null
  rm -rf "${XC_TMP:?}"/zorza-bench-* 2>/dev/null
  return $rc
}

# Inside the host lock: build the measured commit and the named checkouts, then mark the build.
build_in_lock() {
  local bcommit=$1
  [ "$(git rev-parse HEAD)" = "$bcommit" ] || { echo "HEAD $(git rev-parse HEAD) is not $bcommit"; return 91; }
  node tools/bench.ts --suite render --build-only "${tree_args[@]}" || return 1
  mkdir -p "$XC_STATE" && built_key "$bcommit" > "$BUILT"
}

if [ "$cmd" = _batch ]; then batch_in_lock "$@"; exit $?; fi
if [ "$cmd" = _build ]; then build_in_lock "$@"; exit $?; fi
if [ "$cmd" = _probe ]; then probe_in_lock "$@"; exit $?; fi

json_list() { node -e 'console.log(JSON.stringify(process.argv[1] ? process.argv[1].split(",") : []))' "$1"; }

# True when a batch started now could run past XC_DEADLINE.
past_deadline() { [ -n "$XC_DEADLINE" ] && [ $(( $(date +%s) + XC_BATCH_ESTIMATE )) -gt "$XC_DEADLINE" ]; }

wait_outside_lock() {
  local since; since=$(( $(date +%s) - 540 ))
  while :; do
    [ -e "$state/STOP" ] && return 1
    past_deadline && { log "deadline: no batch of up to ${XC_BATCH_ESTIMATE} s fits before $(date -d "@$XC_DEADLINE" -Is)"; return 1; }
    local foreign="" p cwd
    for p in $(pgrep -f 'tools/bench.ts'); do
      cwd=$(readlink "/proc/$p/cwd" 2>/dev/null) || continue
      case "$cwd" in "$CLONE_REAL"|"$CLONE_REAL"/*) ;; *) foreign="$foreign $p:$cwd" ;; esac
    done
    local quiet=""
    if [ -z "$foreign" ]; then
      quiet=$(node --input-type=module -e "
        import { measureQuietMachine, QUIET_LIMITS } from '$CLONE_REAL/tools/bench/machine.ts';
        const s = await measureQuietMachine(10, QUIET_LIMITS);
        console.log(s.quiet ? 'quiet' : 'busy: ' + s.reasons.join('; '));" 2>&1 | tail -1)
      [ "$quiet" = quiet ] && return 0
    fi
    if [ $(( $(date +%s) - since )) -ge 600 ]; then
      log "waiting: ${foreign:+other bench.ts$foreign; }${quiet} (load $(load))"; since=$(date +%s)
    fi
    sleep 30
  done
}

# One batch: wait for a quiet host outside the lock, then run it inside. Returns 3 when stopped.
empty_batches=0
run_batch() {
  local bname=$1 bscene=$2 bengines=$3 bmode=$4 bbackend=$5 rep=$6 part=$7 rc
  # A diagnostic goes straight to the lock: it may run between another session's batches.
  [ "$cmd" = diag ] || wait_outside_lock || return 3
  printf '{"event":"start","name":"%s","rep":%s,"scene":"%s","backend":"%s","part":%s,"modes":"%s","engines":%s,"at":"%s","load":"%s"}\n' \
    "$bname" "$rep" "$bscene" "$bbackend" "$part" "$bmode" "$(json_list "$bengines")" "$(date -Is)" "$(load)" >> "$state/batches.jsonl"
  log "start $bname ($bmode: $bengines), load $(load)"
  flock "$XC_LOCK" bash "$SELF" _batch "$bname" "$bscene" "$bengines" "$bmode" "$bbackend" "$commit" >> "$state/logs/$bname.log" 2>&1 < /dev/null
  rc=$?
  local launches
  launches=$(node -e '
    try {
      const rows = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      if (!Array.isArray(rows)) throw new Error("expected launch records");
      if (process.argv[2] === "diag") {
        const kept = rows.find(r => r.ok === true && !r.superseded && !r.dirty?.length);
        if (!kept) process.exitCode = 1;
        if (kept?.infoAtStart?.glRenderer) console.error("WebGL renderer:", kept.infoAtStart.glRenderer);
      }
      console.log(rows.length);
    } catch { console.log(0); process.exitCode = 1; }' "$RUNS/$bname/render/raw/runs.json" "$cmd") || {
    if [ "$cmd" = diag ] && [ "$rc" = 0 ]; then rc=1; fi
  }
  printf '{"event":"end","name":"%s","exit":%s,"launches":%s,"at":"%s","load":"%s"}\n' "$bname" "$rc" "$launches" "$(date -Is)" "$(load)" >> "$state/batches.jsonl"
  log "end $bname: exit $rc, $launches launch records, $(grep -c ' rep 0: FAILED\|DIRTY' "$state/logs/$bname.log") failed or dirty lines, load $(load)"
  [ "$cmd" != diag ] || return "$rc"
  if [ "$launches" = 0 ]; then
    empty_batches=$((empty_batches + 1))
    if [ "$empty_batches" -ge 12 ]; then log "12 batches in a row recorded no launch: stopping"; return 4; fi
    [ $((empty_batches % 3)) = 0 ] && { log "no launch in $empty_batches batches: pausing 10 minutes"; sleep 600; }
  else
    empty_batches=0
  fi
  return 0
}

# Fill one cell (repetition, scene, backend) until it is complete or has had max_parts batches with launches.
run_cell() {
  local rep=$1 cscene=$2 cbackend=$3 max_parts=$4 plan parts next kind engines rc
  while :; do
    [ -e "$state/STOP" ] && return 3
    plan=$(node "$TOOL" missing --state "$state" --runs "$RUNS" --rep "$rep" --scene "$cscene" --backend "$cbackend") || { log "planner failed: $plan"; return 4; }
    parts=$(awk '$1 == "parts" { print $2 }' <<< "$plan"); next=$(awk '$1 == "parts" { print $3 }' <<< "$plan")
    grep '^given ' <<< "$plan" | while read -r line; do log "r$rep $cscene $cbackend: $line"; done
    grep -qE '^(both|capped|uncapped|cold) ' <<< "$plan" || return 0
    [ "$parts" -ge "$max_parts" ] && return 0
    while read -r kind engines; do
      case "$kind" in both|capped|uncapped|cold) ;; *) continue ;; esac
      run_batch "$name--r$rep--$cbackend--$(sed 's/[^A-Za-z0-9]/_/g' <<< "$cscene")--p$next" "$cscene" "$engines" "$kind" "$cbackend" "$rep" "$next"
      rc=$?; [ $rc -ne 0 ] && return $rc
      next=$((next + 1))
    done <<< "$plan"
  done
}

# Probe all WebGL variants afresh on resume. Each timed launch also checks its own canvas.
verify_gl() {
  local e out renderer rows rc
  rows=$(node "$TOOL" webgl-rows --state "$state") || return 1
  [ -n "$rows" ] || return 1
  echo '{}' > "$state/renderers.json" || return 1
  while IFS= read -r e; do
    wait_outside_lock || return 3
    out=$(flock "$XC_LOCK" bash "$SELF" _probe "$name--probe--$(sed 's/[^A-Za-z0-9]/_/g' <<< "$e")" "$e" "${scene_list[0]}" "$commit" 2>&1 < /dev/null)
    rc=$?
    echo "$out" >> "$state/logs/probe.log"
    renderer=$(sed -n 's/^bench: WebGL renderer: //p' <<< "$out")
    log "WebGL renderer of $e (exit $rc): ${renderer:-none}"
    [ "$rc" = 0 ] && [ -n "$renderer" ] || return 1
    node "$TOOL" webgl-renderer "$renderer" "$XC_GL_PROFILE" || return 1
    node -e 'const fs = require("fs"); const [file, e, r] = process.argv.slice(1); const all = JSON.parse(fs.readFileSync(file, "utf8")); all[e] = r; fs.writeFileSync(file, JSON.stringify(all, null, 1) + "\n");' \
      "$state/renderers.json" "$e" "$renderer" || return 1
  done <<< "$rows"
}

finish() {
  local status=$1
  { echo "status: $status"; echo "finished: $(date -Is)"; echo "commit: $commit"
    node "$TOOL" status --state "$state" --runs "$RUNS"; cat "$state/notes" 2>/dev/null; } > "$state/DONE.tmp" 2>&1
  mv "$state/DONE.tmp" "$state/DONE"
  log "DONE: $status ($(sed -n 4p "$state/DONE"))"
  rm -f "$state/runner.pid"
}

prepare_commit() {
  if [ "$(git rev-parse HEAD)" != "$commit" ]; then
    local other
    for other in "$XC_STATE"/runs/*/runner.pid; do
      [ -f "$other" ] && [ "$other" != "$state/runner.pid" ] && kill -0 "$(cat "$other")" 2>/dev/null &&
        { log "another run ($other) uses the clone at $(git rev-parse HEAD): not switching to $commit"; return 1; }
    done
    git -c advice.detachedHead=false checkout -q --detach "$commit" || { log "cannot check out $commit"; return 1; }
  fi
  [ -z "$(git status --porcelain -- src shaders bench tools package.json package-lock.json)" ] || { log "the clone has local changes"; return 1; }
  node -e '
    const fs = require("fs"); const pins = JSON.parse(fs.readFileSync("bench/vendor-package.json", "utf8")).dependencies;
    for (const n of ["three", "@babylonjs/core", "@babylonjs/loaders", "playcanvas", "esbuild"]) {
      const got = JSON.parse(fs.readFileSync(`bench/.vendor/node_modules/${n}/package.json`, "utf8")).version;
      if (got !== pins[n]) { console.error(`vendored ${n} ${got} is not the pinned ${pins[n]}`); process.exit(1); }
    }' || { log "vendored engines differ from bench/vendor-package.json"; return 1; }
  if [ "$(cat "$BUILT" 2>/dev/null)" != "$(built_key "$commit")" ]; then
    log "building $commit${XC_TREES:+ with $XC_TREES} (waiting for the lock)"
    flock "$XC_LOCK" bash "$SELF" _build "$commit" < /dev/null \
      >> "$state/logs/build.log" 2>&1 || { log "build failed, see $state/logs/build.log"; return 1; }
  fi
  log "clone $CLONE_REAL at $(git rev-parse HEAD), built $(cat "$BUILT"), Chrome $(google-chrome-stable --version 2>/dev/null)"
}

write_params() {
  local params
  params=$(node -e '
    const [run, commit, scenes, reps, backends, extra, gl, webgpu, webglProfile, driPrime, res, rowsFile, trees, modes] = process.argv.slice(1);
    if (!["capped,uncapped", "capped", "uncapped"].includes(modes)) { console.error(`XC_MODES expects capped,uncapped, capped or uncapped`); process.exit(1); }
    const list = s => (s ? s.split(",") : []);
    const rows = rowsFile ? JSON.parse(require("fs").readFileSync(rowsFile, "utf8")) : null;
    for (const b of rows ? list(backends) : []) {
      const r = rows[b];
      if (!r || !r.controls || !["a", "b", "c", "d"].every(k => typeof r.controls[k] === "string") || !Array.isArray(r.competitors) || !Array.isArray(r.floor)) {
        console.error(`rows for ${b} need controls a, b, c, d, competitors and floor`); process.exit(1);
      }
    }
    // Fields beyond the standard comparison appear only when set, so earlier runs keep resuming.
    console.log(JSON.stringify({ run, commit, scenes: list(scenes), reps: Number(reps), backends: list(backends), extra: list(extra),
      chromeFlags: { webgpu, webgl2: gl }, ...(list(backends).includes("webgl2") ? { webglProfile, driPrime } : {}),
      ...(res !== "1920x1080" ? { res } : {}), ...(rows ? { rows } : {}), ...(trees ? { trees: trees.split(" ") } : {}),
      ...(modes !== "capped,uncapped" ? { modes: list(modes) } : {}) }));' \
      "$name" "$commit" "$scenes" "$reps" "$backends" "$extra" "$XC_GL_FLAGS" "$WEBGPU_FLAGS" "$XC_GL_PROFILE" "${DRI_PRIME:-}" \
      "$XC_RES" "$XC_ROWS_FILE" "$XC_TREES" "$XC_MODES") || return 1
  if [ -f "$state/params.json" ]; then
    [ "$(cat "$state/params.json")" = "$params" ] || { echo "cross-engine.sh: $name was started with other parameters: $(cat "$state/params.json")" >&2; return 1; }
  else
    echo "$params" > "$state/params.json"
  fi
}

case "$cmd" in
  run|diag|probe)
    [ "$cmd" = probe ] && XC_REPROBE=1
    [ "$cmd" = diag ] && { [ -n "$scene" ] && [ -n "$engine" ] || { echo "diag needs --scene and --engine" >&2; exit 2; }; }
    if [ "$cmd" = diag ]; then
      commit=$(git rev-parse HEAD); reps=1; scenes=$scene; backends=webgpu
      case "$engine" in *webgl*|*backend=webgl2*) backends=webgl2 ;; esac
    fi
    case "$backends" in
      webgl2|webgpu|webgpu,webgl2|webgl2,webgpu) ;;
      *) echo "cross-engine.sh: invalid backends" >&2; exit 2 ;;
    esac
    if [[ ",$backends," == *,webgl2,* && "$XC_GL_PROFILE" != hardware && "$XC_GL_PROFILE" != h3 ]]; then
      echo "cross-engine.sh: XC_GL_PROFILE expects hardware or h3" >&2; exit 2
    fi
    [ -n "$commit" ] || { echo "cross-engine.sh: --commit is required" >&2; exit 2; }
    git cat-file -e "$commit^{commit}" 2>/dev/null || git fetch -q github "$commit" || { echo "cross-engine.sh: cannot fetch $commit" >&2; exit 1; }
    commit=$(git rev-parse --verify "$commit^{commit}") || exit 1
    mkdir -p "$state/logs" || exit 1
    exec 8>"$state/runner.lock" || exit 1
    flock -n 8 || { echo "cross-engine.sh: $name is already running" >&2; exit 1; }
    write_params || exit 1
    echo $$ > "$state/runner.pid"
    rm -f "$state/DONE"
    log "runner $$ started: $cmd $name, commit $commit, reps $reps, scenes $scenes, backends $backends, extra '${extra}'"
    log "runner sha256 $(sha256sum "$SELF" "$TOOL" "$TOOL_DIR/gate.ts" | awk '{ printf "%s %s; ", substr($1, 1, 12), $2 }')"
    if [ -n "$wait_for" ]; then
      file=${wait_for%%:*} text=${wait_for#*:} since=0
      until grep -qsF "$text" "$file"; do
        [ -e "$state/STOP" ] && { finish stopped; exit 0; }
        [ $(( $(date +%s) - since )) -ge 600 ] && { log "waiting for '$text' in $file"; since=$(date +%s); }
        sleep 60
      done
      log "found '$text' in $file"
    fi
    prepare_commit || { finish "error: preparation failed"; exit 1; }
    if [ "$cmd" = diag ]; then
      part=$(( $(ls -d "$RUNS/$name--r0--$backends--"* 2>/dev/null | wc -l) + 1 ))
      run_batch "$name--r0--$backends--$(sed 's/[^A-Za-z0-9]/_/g' <<< "$scene")--p$part" "$scene" "$engine" capped "$backends" 0 "$part"
      rc=$?
      tail -n 25 "$state/logs/$name--r0--$backends--$(sed 's/[^A-Za-z0-9]/_/g' <<< "$scene")--p$part.log"
      rm -f "$state/runner.pid"; exit "$rc"
    fi
    IFS=, read -r -a scene_list <<< "$scenes"; IFS=, read -r -a backend_list <<< "$backends"
    [ "$cmd" = probe ] && [[ ",$backends," != *,webgl2,* ]] && { log "probe: no WebGL 2 rows"; rm -f "$state/runner.pid"; exit 0; }
    if [[ ",$backends," == *,webgl2,* ]]; then
      if [ "$XC_REPROBE" = 0 ] && [ -s "$state/renderers.json" ] && [ -f "$state/probed" ]; then
        log "WebGL renderers from the probe of $(cat "$state/probed") (XC_REPROBE=0)"; rc=0
      else
        verify_gl; rc=$?
      fi
      [ "$cmd" = probe ] && { [ $rc = 0 ] && date -Is > "$state/probed"; rm -f "$state/runner.pid"; exit $rc; }
      [ $rc = 3 ] && { finish stopped; exit 0; }
      if [ $rc -ne 0 ]; then
        echo "WebGL 2 preflight failed for profile $XC_GL_PROFILE (logs/probe.log)" | tee "$state/notes"
        if [ "$backends" = webgl2 ]; then finish "error: WebGL 2 preflight failed"; exit 1; fi
        backend_list=(webgpu)
      else
        rm -f "$state/notes"
      fi
    fi
    for rep in $(seq 0 $((reps - 1))); do
      order=("${backend_list[@]}")
      [ $((rep % 2)) = 1 ] && [ ${#order[@]} = 2 ] && order=("${order[1]}" "${order[0]}")
      log "repetition $rep: $(node "$TOOL" status --state "$state" --runs "$RUNS" | head -1)"
      for s in "${scene_list[@]}"; do for b in "${order[@]}"; do
        run_cell "$rep" "$s" "$b" 1; rc=$?
        [ $rc = 3 ] && { finish stopped; exit 0; }; [ $rc -ne 0 ] && { finish "error: batch loop stopped ($rc)"; exit 1; }
      done; done
      # The protocol re-runs a repetition's refused cells at its end (tools/bench.ts --requeue).
      for s in "${scene_list[@]}"; do for b in "${order[@]}"; do
        run_cell "$rep" "$s" "$b" 3; rc=$?
        [ $rc = 3 ] && { finish stopped; exit 0; }; [ $rc -ne 0 ] && { finish "error: batch loop stopped ($rc)"; exit 1; }
      done; done
    done
    for rep in $(seq 0 $((reps - 1))); do for s in "${scene_list[@]}"; do for b in "${backend_list[@]}"; do
      run_cell "$rep" "$s" "$b" 5; rc=$?
      [ $rc = 3 ] && { finish stopped; exit 0; }; [ $rc -ne 0 ] && { finish "error: batch loop stopped ($rc)"; exit 1; }
    done; done; done
    if node "$TOOL" status --state "$state" --runs "$RUNS" | head -1 | grep -q ' 0 missing$'; then finish complete; else finish incomplete; fi
    ;;
  status)
    [ -f "$state/DONE" ] && { echo "== DONE"; cat "$state/DONE"; }
    pid=$(cat "$state/runner.pid" 2>/dev/null); [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && echo "runner $pid is running"
    node "$TOOL" status --state "$state" --runs "$RUNS" | head -12
    echo "== progress"; tail -n 8 "$state/progress.log"
    ;;
  analyse)
    node "$TOOL" analyse --state "$state" --runs "$RUNS" "$@"
    ;;
  *)
    echo "usage: cross-engine.sh run|status|diag|analyse --name NAME ..." >&2; exit 2 ;;
esac
