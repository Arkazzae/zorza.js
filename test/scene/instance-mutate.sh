#!/bin/bash
# Takes each check of the scene objects out in turn, runs the case that names it, and requires that case to fail.
# Only a named assertion failure on a passing baseline counts. Run from the repository
# root of a clean checkout (h3-run.sh gives one); it restores the file after each case.
#
#   bash test/scene/instance-mutate.sh
set -u
bad=0
run_cases() {
  timeout 60 node --max-old-space-size=1024 --test --test-reporter=tap --test-name-pattern="$1" "$2"
}

# Require a complete TAP run. A file that fails to load, a failed hook or an
# uncaught exception can also make node exit 1, but cannot kill a mutant.
assertion_failures() {
  PATTERN=$1 perl -ne '
    if (/^not ok \d+ - (.*)$/) {
      exit 1 unless $1 =~ /$ENV{PATTERN}/;
      ++$failed;
      $in_case = 1;
    }
    if ($in_case && /^  failureType: ["\x27]?testCodeFailure["\x27]?$/) {
      ++$test_failures;
    }
    if ($in_case && /^  code: ["\x27]?ERR_ASSERTION["\x27]?$/) {
      ++$assertions;
    }
    $in_case = 0 if /^  \.\.\./;
    $total = $1 if /^# fail (\d+)$/;
    END { exit 1 unless $total && $total == $failed && $total == $test_failures && $total == $assertions }
  '
}

for file in test/scene/instance.test.ts test/core/math.test.ts; do
  baseline=$(run_cases '.*' "$file" 2>&1) || { echo "Baseline failed: $file"; echo "$baseline"; exit 1; }
done

mutate() { # name, test-name pattern, perl substitution [, file, test file]
  local name=$1 pattern=$2 sub=$3 F=${4:-src/scene/instance.ts} T=${5:-test/scene/instance.test.ts}
  local out s
  git diff --quiet -- "$F" || { echo "Dirty source: $F"; exit 1; }
  perl -0pi -e "$sub" "$F" || exit 1
  if git diff --quiet -- "$F"; then echo "== $name: PATCH DID NOT APPLY"; bad=1; return; fi
  echo "== $name"
  git diff -U0 -- "$F" | grep '^[-+][^-+]' | sed 's/^/   /'
  out=$(run_cases "$pattern" "$T" 2>&1); s=$?
  git checkout -q -- "$F" || exit 1
  if [ "$s" -eq 0 ]; then
    echo "   STILL PASSES: the case does not test this check"; bad=1
  elif [ "$s" -eq 1 ] && assertion_failures "$pattern" <<<"$out"; then
    grep -E '^not ok|^# (pass|fail)|ERR_ASSERTION|Missing expected|actual|expected' <<<"$out" | head -8 | sed 's/^/   /'
  else
    echo "   INVALID RUN (exit $s): expected an assertion failure in the named case"; bad=1
    echo "$out"
  fi
}
mutate 'M1 handle compare removed' 'removed object|parent removed before its child \(onParentRemoved .remove.\)' \
  's/if \(d\.handles\[s\] !== h \|\| d\.slotInfo\[s \* SLOT_INFO \+ S_GEN\] !== this\._gen\) return gone\(this\);/if (d.slotInfo[s * SLOT_INFO + S_GEN] !== this._gen) return gone(this);/'
mutate 'M2 generation compare removed' 'wrapped generation' \
  's/if \(d\.handles\[s\] !== h \|\| d\.slotInfo\[s \* SLOT_INFO \+ S_GEN\] !== this\._gen\) return gone\(this\);/if (d.handles[s] !== h) return gone(this);/'
mutate 'M3 whole ownership check removed' 'reused slot' \
  's/if \(d\.handles\[s\] !== h \|\| d\.slotInfo\[s \* SLOT_INFO \+ S_GEN\] !== this\._gen\) return gone\(this\);//'
mutate 'M4 scene link not cut at destroy' 'destroyed scene' \
  's/  root\.dyn = null;\n//'
mutate 'M5 transform array cached at first use' 'storage grew' \
  's/return o\._root\.dyn!\.transforms;/return ((o as unknown as { t_?: Float32Array }).t_ ??= o._root.dyn!.transforms);/'
mutate 'M5b block view never refreshed' 'storage grew' \
  's/if \(t !== this\._base\) \{/if (this._base === null) {/' src/scene/many.ts
mutate 'M6 last written quaternion not compared' 'another writer' \
  's/if \(t\[b \+ 4\] === this\.lx && t\[b \+ 5\] === this\.ly && t\[b \+ 6\] === this\.lz && t\[b \+ 7\] === this\.lw\) return;/return;/'
mutate 'M7 quaternion.set keeps the angles' 'own quaternion.set' \
  's/\(o\._rotation \?\?= new Rotation\(o\)\)\.x_ = Number\.NaN;//'
mutate 'M7b made with a quaternion keeps zero angles' 'made with a quaternion' \
  's/\} else \{\n      r\.x_ = Number\.NaN;\n    \}/}/'
mutate 'M8 worldPosition reads the slot' 'worldPosition before the resolver' \
  's/if \(r < 0\) return dyn\.transforms\[s \* 8 \+ k\];/return dyn.transforms[s * 8 + k];/'
mutate 'M9 registry entry trusted without the owner check' 'objectAt rejects a dead handle|listener of a removed object' \
  's/return o !== undefined && o\._handle === handle && o\.alive \? o\._modelOwner \?\? o : null;/return o !== undefined ? o._modelOwner ?? o : null;/'
mutate 'M10 attachment row cached at first use' "parent removed before its child \\(onParentRemoved .detach.\\)" \
  's/const r = att\.rowOf\[slot\];\n    if \(r >= 0\)/const r = ((o as unknown as { row_?: number }).row_ ??= att.rowOf[slot]);\n    if (r >= 0)/'
mutate 'M11 per-axis chain read without the stretch half' 'per-axis scale composes' \
  's/  if \(t\.stretchRows > 0\) \{ stretchHalf\(\)\.refreshChain\(t, dyn, row, out\); return; \}\n//' src/scene/attachments.ts
mutate 'M12 listener called on a removed object' 'removes its object or another one' \
  's/      if \(stopped \|\| !o\.alive\) return;\n      fn\(event\);/      if (stopped) return;\n      fn(event);/' src/scene/instance-events.ts
mutate 'M13 touch hovers without a press' 'touch has no pointerover' \
  's/const now = !leave && \(!touch \|\| p\.down\) \? o : null;/const now = !leave ? o : null;/' src/scene/instance-events.ts
mutate 'M14 toEuler takes a missing order' 'toEuler: the pair of fromEuler' \
  "s/q: QuatSource, order: EulerOrder\\): T \\{/q: QuatSource, order: EulerOrder = 'XYZ'): T {/" src/core/math/quat.ts test/core/math.test.ts
mutate 'M15 a child takes a scale per axis whatever its mesh' 'array scale on a child' \
  's/if \(att\.kind\[row\] === 0 && \(x !== y \|\| y !== z \|\| x < 0\)\) checkUniformMeshScale\(dyn\.mesh\[s\], this\._root\.core\.arena\.names, x, y, z\);//'
mutate 'M16 the setter takes only true' 'visible takes the truth value' \
  's/s, !!v\);/s, v === true);/'
mutate 'M17 add shows anything but false' 'visible takes the truth value' \
  's/opts\.visible === undefined \|\| opts\.visible \? 1 : 0;/opts.visible === false ? 0 : 1;/' src/render/dynamic-draws.ts
mutate "M18 add drops onParentRemoved" "onParentRemoved .detach." \
  "s/o\._attach\(parent, options!\.onParentRemoved \?\? \(parent instanceof Instance \? 'remove' : parent\.onParentRemoved \?\? 'remove'\)\);/o.parent = parent;/"
echo
[ $bad -eq 0 ] && echo "instance-mutate: every case failed with its check taken out" || echo "instance-mutate: FAILED (see above)"
exit $bad
