#!/bin/bash
# Takes each check behind the Sound object, createMusic, createDialogue and the allocation-free update out in turn,
# runs the case that names it, and requires that case to fail. Not part of `npm test`: it edits source files. Run it
# from the root of a clean checkout; it restores each file after its case. Exits non-zero when a mutated run still
# passes or a patch did not apply.
#
#   bash test/audio/mutations.sh
set -u
bad=0
mutate() { # name, test file, test-name pattern, perl substitution, file
  local name=$1 T=$2 pattern=$3 sub=$4 F=$5
  perl -0pi -e "$sub" "$F"
  if git diff --quiet -- "$F"; then echo "== $name: PATCH DID NOT APPLY"; bad=1; return; fi
  echo "== $name"
  git diff -U0 -- "$F" | grep '^[-+][^-+]' | sed 's/^/   /'
  # A failing assert on a large object can make Node print the whole object graph; the limits keep one run from
  # taking the machine (60 s; 900 s for the allocation probes, three processes of their own). A run that ends by time or memory is a problem to look at, not a failing case.
  out=$(ulimit -v 8000000; NODE_OPTIONS=--max-old-space-size=1024 timeout ${LIMIT:-60} \
    node --max-old-space-size=1024 --test --test-name-pattern="$pattern" "$T" 2>&1); s=$?
  if [ $s -eq 0 ]; then echo "   STILL PASSES: the case does not test this check"; bad=1
  elif [ $s -eq 124 ] || [ $s -eq 137 ] || echo "$out" | grep -qE 'heap out of memory|Allocation failed'; then
    echo "   LIMIT HIT (exit $s): ended by time or memory, not by a failing case"; bad=1
  else echo "$out" | grep -E '^not ok|^# (pass|fail)|AssertionError|Error|actual|expected' | head -8 | sed 's/^/   /'; fi
  git checkout -q -- "$F"
}
S=test/audio/safety.test.ts
A=src/audio/audio.ts
OWN='return v !== null && v\.serial === this\.#s && v\.state !== V_FREE \? v : null;'
mutate 'A1 no serial check: the object follows its voice slot' $S 'stolen' \
  "s/$OWN/return v !== null \&\& v.state !== V_FREE ? v : null;/" $A
mutate 'A2 no serial check, reuse after a natural end' $S 'ended and reused' \
  "s/$OWN/return v !== null \&\& v.state !== V_FREE ? v : null;/" $A
mutate 'A3 handle number instead of the serial' $S 'wrapped generation' \
  "s/$OWN/return v !== null \&\& v.handle === this.id \&\& v.state !== V_FREE ? v : null;/" $A
mutate 'A4 no state check: a stopped voice still answers' $S 'another writer' \
  "s/$OWN/return v !== null \&\& v.serial === this.#s ? v : null;/" $A
mutate 'A5 onEnd gets the voice owner at dispatch time' $S 'listener after reuse' \
  's/if \(fn\) \{ const o = this\.callbackSounds\[i\]!;/if (fn) { const o = (this.voices.find(v => v.owner) ?.owner ?? null) as Sound;/' $A
mutate 'A6 dispose leaves the voices running' $S 'disposed engine' \
  's/    for \(const v of this\.voices\) if \(v\.state !== V_FREE\) this\.finish\(v, EV_STOPPED, now\);\n//' $A
mutate 'A7 dispose does not refuse new plays' $S 'disposed engine' \
  's/if \(!rec \|\| this\.lifecycle\.disposed\) \{/if (!rec) {/' $A
mutate 'A8 the watch ignores update()' $S 'update watch' \
  's/if \(this\.updates === 0 && !this\.lifecycle\.disposed\) \{/if (!this.lifecycle.disposed) {/' $A
mutate 'A9 the watch never warns' $S 'update watch' \
  's/        console\.warn\(.zorzajs\/audio: no audio\.update/        void (\x27zorzajs\/audio: no audio.update/' $A
mutate 'A10 the watch warns on every play' $S 'update watch' \
  's/    if \(!this\.updateWatch\) this\.startWatch\(\);/    this.startWatch();/' $A
M=src/audio/music.ts
D=src/audio/dialogue.ts
mutate 'B1 music plays after dispose' $S 'createMusic after dispose' \
  's/    if \(this\.engine\.lifecycle\.disposed\) return false;\n//' $M
mutate 'B2 dialogue queues lines after dispose' $S 'createMusic after dispose' \
  's/    if \(this\.engine\.lifecycle\.disposed\) return 0;\n//' $D
mutate 'B3 dispose does not end music and dialogue' $S 'dispose ends music' \
  's/    for \(const end of this\.ends\) end\(\);\n//' $A
mutate 'B4 the music end leaves its track' $S 'dispose ends music' \
  's/    this\.current = null;\n    this\.pending = null;\n  \}/    this.pending = null;\n  }/' $M
mutate 'B5 the dialogue end leaves its queue' $S 'dispose ends music' \
  's/    this\.qCount = 0;\n    this\.pendCount = 0;\n/    this.pendCount = 0;\n/' $D
mutate 'B6 createMusic makes a new player each call' $S 'createMusic twice' \
  's/audio\.parts\.music \?\?= /audio.parts.music = /' $M
mutate 'B7 createDialogue makes a new system each call' $S 'createMusic twice' \
  's/audio\.parts\.dialogue \?\?= /audio.parts.dialogue = /' $D
mutate 'B8 update() does not run music and dialogue' $S 'update\(\) runs music' \
  's/    for \(let i = 0; i < this\.updaters\.length; i\+\+\) this\.updaters\[i\]\(dt, now\);\n//' $A
mutate 'B9 dialogue does not duck music' $S 'ducking' \
  "s/    if \(o\.duckMusicDb < 0\) engine\.addDucking\([^\n]*\n//" $D
mutate 'B10 envelopes of buffers loaded before createDialogue are not made' $S 'envelope of a sound' \
  's/    for \(const e of this\.cache\.entries\.values\(\)\) if \(e\.wantEnvelope[^\n]*\n//' $A
mutate 'B11 createMusic says nothing when a later call passes options' $S 'createMusic twice' \
  's/  if \(audio\.parts\.music && options\) console\.warn\([^\n]*\n//' $M
mutate 'B12 play() takes the option rate in silence' $S 'options of 0.7.2' \
  "s/    if \(o && 'rate' in o\) throw [^\n]*\n//" $A
mutate 'B13 a sound definition takes the option rate in silence' $S 'options of 0.7.2' \
  "s/    if \('rate' in def\) throw [^\n]*\n//" $A
mutate 'B14 createAudio takes the options music and dialogue in silence' $S 'options of 0.7.2' \
  "s/  if \('music' in options\) throw [^\n]*\n  if \('dialogue' in options\) throw [^\n]*\n//" src/audio/index.ts
L=test/audio/alloc.test.ts
LIMIT=900 mutate 'C1 a volume write prunes its track with the time as an argument, as 0.7.2 did' $L 'allocate nothing' \
  's/    this\.sampleTime = now < at \? now : at;\n    this\.prune\(\);/    this.prune(now < at ? now : at);/; s/  private prune\(\): void \{\n    const now = this\.sampleTime;/  private prune(now: number): void {/' src/audio/automation.ts
LIMIT=900 mutate 'C2 update() keeps a fresh copy of its updater list each frame' $L 'allocate nothing' \
  's/    for \(let i = 0; i < this\.updaters\.length; i\+\+\) this\.updaters\[i\]\(dt, now\);/    const list = (this as { running?: unknown[] }).running = this.updaters.slice();\n    for (let i = 0; i < list.length; i++) (list[i] as (dt: number, now: number) => void)(dt, now);/' $A
LIMIT=900 mutate 'C3 a pitch write takes the position as a returned number' $L 'allocate nothing' \
  's/if \(now > v\.anchorTime\) \{ this\.seekPos\(v, now\); v\.anchorPos = this\.pos;/const pos = this.positionAt(v, now);\n    if (now > v.anchorTime) { v.anchorPos = pos;/' $A
LIMIT=900 mutate 'C4 every play() makes the closure of the update watch' $L 'allocate nothing' \
  's/    if \(!this\.updateWatch\) this\.startWatch\(\);\n  \}\n\n  private startWatch\(\): void \{\n/    if (this.updateWatch) return;\n/' $A
LIMIT=900 mutate 'C5 position.x reads the voice through ?? (boxes the number to compare it)' $L 'allocate nothing' \
  's/get x\(\): number \{ const v = this\.#s\.voice; return v \? v\.x : 0; \}/get x(): number { return this.#s.voice?.x ?? 0; }/' $A
LIMIT=900 mutate 'C6 the track base declared without a value (a new HeapNumber each time it is written)' $L 'allocate nothing' \
  's/  base = 0\.5;/  base: number;/' src/audio/automation.ts
LIMIT=900 mutate 'C7 play() resets the volume track through a call' $L 'allocate nothing' \
  's/    v\.gainTrack\.n = 0;\n    v\.gainTrack\.base = v\.fadeIn > 0 \? 0 : v\.volume;/    v.gainTrack.reset(v.fadeIn > 0 ? 0 : v.volume);/' $A
echo
[ $bad -eq 0 ] && echo "mutations: every case failed with its check taken out" || echo "mutations: FAILED (see above)"
exit $bad
