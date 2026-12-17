#!/bin/bash
# Takes each check of the action objects, the names, the look source and the migration page out in turn, runs the case
# that names it, and requires that case to fail. Not part of `npm test`: it edits source files and docs. Run it from the
# root of a clean checkout; it restores each file after its case. Exits non-zero when a mutated run still passes or a
# patch did not apply.
#
#   bash test/input/mutations.sh
set -u
bad=0
mutate() { # name, test file, test-name pattern, perl substitution, file
  local name=$1 T=$2 pattern=$3 sub=$4 F=$5
  perl -0pi -e "$sub" "$F"
  if git diff --quiet -- "$F"; then echo "== $name: PATCH DID NOT APPLY"; bad=1; return; fi
  echo "== $name"
  git diff -U0 -- "$F" | grep '^[-+][^-+]' | sed 's/^/   /'
  out=$(node --test --test-name-pattern="$pattern" "$T" 2>&1); s=$?
  if [ $s -eq 0 ]; then echo "   STILL PASSES: the case does not test this check"; bad=1
  else echo "$out" | grep -E '^not ok|^# (pass|fail)|AssertionError|Missing expected|actual|expected' | head -8 | sed 's/^/   /'; fi
  git checkout -q -- "$F"
}
S=test/input/safety.test.ts
A=src/input/actions.ts
mutate 'M1 edge array taken once, at creation' $S 'storage grew' \
  's/get pressed\(\): boolean \{ return \(this\.core\.aEdges\[this\.i\]/get pressed(): boolean { return (((this as unknown as { e_: Uint8Array }).e_ ??= this.core.aEdges)[this.i]/' $A
mutate 'M2 state arrays taken once, at creation' $S 'storage grew' \
  's/get held\(\): boolean \{ return this\.core\.aActive\[this\.i\] === 1; \}/get held(): boolean { return ((this as unknown as { h_: Uint8Array }).h_ ??= this.core.aActive)[this.i] === 1; }/' $A
mutate 'M3 grown arrays not handed to the objects' $S 'storage grew' \
  's/    core\.aKind = aKind; core\.aEdges = aEdges;[^\n]*\n//' $A
mutate 'M4 context of another map accepted' $S 'another map' \
  's/!\(o\.context instanceof ContextObject && o\.context\.core === core\)/!(o.context instanceof ContextObject)/' $A
mutate 'M5 objects read the frame edges, not the tick edges' $S 'fixed step' \
  's/core\.aEdges = aEdges;/core.aEdges = aFrameEdges;/' $A
mutate 'M6 bindings read once and kept' $S 'another writer' \
  's/get bindings\(\): BindingItem\[\] \{ return this\.core\.ops\.bindings\(this\.i\); \}/get bindings(): BindingItem[] { return (this as unknown as { b_: BindingItem[] }).b_ ??= this.core.ops.bindings(this.i); }/' $A
mutate 'M7 conflict reports an index, not the object' $S 'another writer' \
  's/out\.push\(\{ action: objs\[oa\],/out.push({ action: oa as unknown as Action,/' $A
mutate 'M8 enabling a context does not update the prevented keys' $S 'context object' \
  's/      ctxEnabled\[c\] = v;\n      updatePrevent\(\);/      ctxEnabled[c] = v;/' $A
mutate 'M9 a new priority does not recompile' $S 'context object' \
  's/setPriority\(c, p\) \{ contexts\[c\]\.priority = p; dirty = true; \}/setPriority(c, p) { contexts[c].priority = p; }/' $A
C=src/input/codes.ts
mutate 'M10 unknown key reads as -1' $S 'names' \
  's/if \(i === undefined\) throw new EngineError\(`input: unknown key/if (i === undefined) return -1;\n  if (i === undefined) throw new EngineError(`input: unknown key/' $C
mutate 'M11 unknown mouse button reads as -1' $S 'names' \
  's/if \(i === undefined\) throw new EngineError\(`input: unknown mouse button/if (i === undefined) return -1;\n  if (i === undefined) throw new EngineError(`input: unknown mouse button/' $C
I=src/input/input.ts
mutate 'M12 unknown claim ignored' $S 'names' \
  's/  if \(b === 0\) throw new EngineError\(`input: unknown claim[^\n]*\n//' $I
mutate 'M13 look source: the first source that moved the view wins, not the last' test/input/look.test.ts '^source:' \
  "s/src = 'stick';/if (src === '') src = 'stick';/" src/input/look.ts
mutate 'M14 a removed name loses its row on the migration page' test/docs/migrating-to-0.8.0.test.ts 'changed or went' \
  's/\| `ActionMap\.value\(action\)`, `ActionMap\.x\(action\)`, `ActionMap\.y\(action\)` \|/| `ActionMap.value(action)`, `ActionMap.y(action)` |/' docs/guides/migrating-to-0.8.0.md
mutate 'M15 an action read allocates' test/input/alloc.test.ts 'under each inlining flag set' \
  's/get x\(\): number \{ return this\.core\.aVal\[this\.i \* 2\]; \}/get x(): number { return +String(this.core.aVal[this.i * 2]); }/' $A
mutate 'M17 beginFrame allocates an object a frame' test/input/alloc.test.ts 'under each inlining flag set' \
  's/    stats\.frame = input\.frame;\n/    stats.frame = input.frame;\n    (stats as unknown as { last: object }).last = { frame: input.frame };\n/' $I
mutate 'M18 a released stick keeps its origin and knob' test/input/touch.test.ts '^floating stick' \
  's/          originX\[i\] = centerX\[i\]; originY\[i\] = centerY\[i\];\n          knobX\[i\] = originX\[i\]; knobY\[i\] = originY\[i\];\n//' src/input/touch-controls.ts
mutate 'M16 an action without a context goes to the first context made' test/input/actions.test.ts 'goes to .default.' \
  "s/: ctxNames\\.get\\('default'\\);/: (contexts.length > 0 ? 0 : undefined);/" $A
echo
[ $bad -eq 0 ] && echo "mutations: every case failed with its check taken out" || echo "mutations: FAILED (see above)"
exit $bad
