#!/bin/bash
# Takes each check behind the physics body objects out in turn, runs the cases that name it, and requires them to fail.
# Exits non-zero when a mutated run still passes or a patch did not apply. Not part of npm test: it rewrites source
# files. Run from the repository root of a clean checkout; it restores each file with git checkout.
#
#   bash tools/physics-mutate.sh
#   ONLY='^(R|S)[0-9]' bash tools/physics-mutate.sh    # only the cases whose name matches
set -u
bad=0
mutate() { # name, test file, test-name pattern, perl substitution, file
  local name=$1 T=$2 pattern=$3 sub=$4 F=$5
  if [ -n "${ONLY:-}" ] && ! [[ $name =~ $ONLY ]]; then return; fi
  perl -0pi -e "$sub" "$F"
  if git diff --quiet -- "$F"; then echo "== $name: PATCH DID NOT APPLY"; bad=1; return; fi
  echo "== $name"
  git diff -U0 -- "$F" | grep '^[-+][^-+]' | sed 's/^/   /'
  out=$(timeout 60 node --max-old-space-size=1024 --test --test-reporter=tap --test-name-pattern="$pattern" "$T" 2>&1); s=$?
  if [ $s -eq 0 ]; then echo "   STILL PASSES: the case does not test this check"; bad=1
  elif [ "$s" -ne 1 ] || ! echo "$out" | sed -nE 's/^not ok [0-9]+ - //p' | grep -Eq "$pattern"; then
    echo "   No matching test failure in $T (exit $s)"
    echo "$out" | head -16
    bad=1
  else echo "$out" | grep -E '^not ok|^# (pass|fail)' | head -6 | sed 's/^/   /'; fi
  git checkout -q -- "$F"
}
W=src/physics/world.ts
T=test/physics/body-objects.test.ts
LIVE='s/return b\._objs\[s\] === b && b\._H\[s\] === b\.id; \}/'
mutate 'P1 live() without the object check (handle only)' $T 'wrapped generation|restore: a body made after' \
  "${LIVE}return b._H[s] === b.id; }/" $W
mutate 'P2 live() without the handle check (object only)' $T '^removed' \
  "${LIVE}return b._objs[s] === b; }/" $W
mutate 'P3 restore does not give objects back' $T 'restore: a body removed' \
  's/objs\[s\] = was !== null && was\.id === h \? was : /objs[s] = /' $W
mutate 'P4 a snapshot keeps no objects' $T 'restore: a body removed' \
  's/else this\.snapObjs\.set\(buf, this\._objs\.slice\(0, high\)\);/else {}/' $W
mutate 'P5 dispatch without the live check' $T 'listeners: a body removed by its own' \
  's/const oa = a !== null && a\.id === ha && H\[a\.slot\] === ha \? a : null;\n      const ob = b !== null && b\.id === hb && H\[b\.slot\] === hb \? b : null;(\n[^\n]*\n[^\n]*\n[^\n]*)ob\._on\[k\] !== null && H\[ob\.slot\] === hb\)/const oa = a, ob = b;$1ob._on[k] !== null)/' $W
mutate 'P6 only the first body of a contact hears it' $T 'listeners: both sides' \
  's/      if \(ob !== null && ob\._on !== null[^\n]*\n//' $W
mutate 'P7 the normal is not turned for the second body' $T 'listeners: both sides' \
  's/h\.normal\.x = sign \* E\.normal\[3 \* i\]; h\.normal\.y = sign \* E\.normal\[3 \* i \+ 1\]/h.normal.x = E.normal[3 * i]; h.normal.y = E.normal[3 * i + 1]/' $W
mutate 'P8 one angle reads as 0' $T '^rotation' \
  's/  get y\(\): number \{ return fail\(ONE_ANGLE\); \}/  get y(): number { return 0; }/' $W
mutate 'P9 live() without either check' $T 'reused slot' \
  "${LIVE}return true; }/" $W
mutate 'P10 the old quaternion in rotation is taken as angles' $T 'wrong arguments' \
  "s/      if \(typeof r\[3\] === 'number'\) fail\([^\n]*\n//" $W
mutate 'P11 a joint takes a number for a body' $T 'wrong arguments' \
  "s/  if \(typeof b !== 'object' \|\| b === null\) fail\(\`physics: a joint's[^\n]*\n//" src/physics/joints.ts
mutate 'P12 excludeBody takes a number' $T 'wrong arguments' \
  "s/  if \(typeof b !== 'object'\) fail\(\`physics: a query filter's[^\n]*\n//" src/physics/queries.ts
mutate 'P13 an overlap lists a body once per collider' $T 'overlaps' \
  's/      if \(seen\[b\] === mark\) continue;\n//' $W
mutate 'P14 hasCollider answers for any body' $T 'colliders:' \
  's/return c >= 0 && this\.alive && w\.colliders\.body\[c\] === this\.slot;/return c >= 0 \&\& this.alive;/' $W
mutate 'P15 an unknown event name is taken' $T 'contactEnd, enter and exit' \
  "s/  if \(k < 0\) fail\(\`physics: body\.on\(\)[^\n]*\n//" $W
T=test/physics/joint-objects.test.ts
J=src/physics/joints.ts
mutate 'J1 joint alive without the object check (handle only)' $T 'wrapped generation' \
  's/return J\._objs\[this\.slot\] === this && J\.handle\[this\.slot\] === this\.id; \}/return J.handle[this.slot] === this.id; }/' $J
mutate 'J2 joint alive without the handle check (object only)' $T 'joint removed|body is removed' \
  's/return J\._objs\[this\.slot\] === this && J\.handle\[this\.slot\] === this\.id; \}/return J._objs[this.slot] === this; }/' $J
mutate 'J3 restore does not give joint objects back' $T 'joint restored' \
  's/objs\[s\] = was !== null && was\.id === h \? was : /objs[s] = /' $J
mutate 'J4 a snapshot without joints leaves the joint store as it is' $T 'before the first joint' \
  's/ else J\?\.reset\(\);/;/' $W
mutate 'J5 a snapshot with joints restores into a world without them' $T 'refused by a world without' \
  "s/    if \(\(stores & SNAP_JOINTS\) !== 0 && J === null\) fail\([^\n]*\n//" $W
mutate 'J6 createJoint takes a number for a body' $T 'takes Body objects' \
  "s/  if \(typeof b !== 'object' \|\| b === null\) fail\(\`physics: a joint's[^\n]*\n//" $J
T=test/physics/snapshot-layout.test.ts
mutate 'L1 restore reads another layout' $T 'another layout number' \
  's/ \|\| get32\(buf, 4\) !== SNAP_LAYOUT\)/)/' $W
mutate 'L2 restore checks no length' $T 'shorter than the state' \
  "s/    if \(buf\.byteLength < size\) fail\('physics restore: snapshot does not match this world'\);\n//" $W
T=test/physics/water-objects.test.ts
V=src/physics/water.ts
mutate 'W1 volume alive without the object check (handle only)' $T 'wrapped generation' \
  's/return W\._objs\[this\.slot\] === this && W\.live\[this\.slot\] === this\.id; \}/return W.live[this.slot] === this.id; }/' $V
mutate 'W2 volume alive without the handle check (object only)' $T 'volume removed' \
  's/return W\._objs\[this\.slot\] === this && W\.live\[this\.slot\] === this\.id; \}/return W._objs[this.slot] === this; }/' $V
mutate 'W3 restore does not give volume objects back' $T 'volume restored' \
  's/objs\[s\] = was !== null && was\.id === h \? was : /objs[s] = /' $V
mutate 'W4 a snapshot without water leaves the water store as it is' $T 'before the first volume' \
  's/ else W\?\.reset\(\);/;/' $W
mutate 'W5 a snapshot with water restores into a world without it' $T 'refused by a world without' \
  "s/    if \(\(stores & SNAP_WATER\) !== 0 && W === null\) fail\([^\n]*\n//" $W
mutate 'O1 the snapshot writes the water block before the joint block' $T 'either order' \
  's/(    if \(J !== null\) \{ J\.registry\.snapshot\(buf, o\);[^\n]*\n)(    if \(W !== null\) \{ W\.registry\.snapshot\(buf, o\);[^\n]*\n)/    if (W !== null) { W.registry.snapshot(buf, o); o += W.registry.byteLength; W.keep(buf); }\n    if (J !== null) { J.registry.snapshot(buf, o); J.keep(buf); }\n/' $W
T=test/physics2d/body-objects.test.ts
P=src/physics2d/world.ts
ALIVE2='s/get alive\(\): boolean \{ return this\._objs\[this\.slot\] === this && this\._H\[this\.slot\] === this\.id; \}/'
mutate 'Q1 2D alive without the object check' $T '2D restore: a body made after' \
  "${ALIVE2}get alive(): boolean { return this._H[this.slot] === this.id; }/" $P
mutate 'Q2 2D alive without the handle check' $T '2D removed' \
  "${ALIVE2}get alive(): boolean { return this._objs[this.slot] === this; }/" $P
mutate 'Q3 2D restore does not give objects back' $T '2D restore: a body removed' \
  's/objs\[s\] = was !== null && was\.id === h \? was : /objs[s] = /' $P
mutate 'Q4 2D dispatch without the live check' $T '2D listeners: a body removed by its own' \
  's/const sa = slots\.slot\(ha\), sb = slots\.slot\(hb\);/const sa = ha \& 255, sb = hb \& 255;/; s/ob\._on\[k\] !== null && H\[sb\] === hb\)/ob._on[k] !== null)/' $P
mutate 'Q5 2D alive without either check' $T '2D reused slot' \
  "${ALIVE2}get alive(): boolean { return true; }/" $P
mutate 'Q6 2D the normal is not turned for the second body' $T 'both sides hear a landing' \
  's/normal\.x = sign \* this\.manifolds\[i \* 4 \+ NX\]; normal\.y = sign \* this\.manifolds/normal.x = this.manifolds[i * 4 + NX]; normal.y = this.manifolds/' src/physics2d/contacts.ts
mutate 'Q7 2D a contact begins without its speed' $T 'soft landing' \
  's/events\.push\(CONTACT_BEGIN_2D, next\.pairs, o, this\.#approach\(store, i\)\);/events.push(CONTACT_BEGIN_2D, next.pairs, o);/' src/physics2d/contacts.ts
mutate 'Q8 2D an overlap lists a body once per collider' $T 'listed once' \
  's/      if \(seen\[b\] === mark\) continue;\n//' $P
mutate 'Q9 2D a body reaches the collider of another' $T 'no other body' \
  's/return this\.alive && this\.world\._colliderOwner\(id\) === this\.slot; \}/return this.alive \&\& this.world._colliderOwner(id) >= 0; }/' $P
mutate 'Q10 2D createBody takes the old names' $T 'old names throw' \
  's/    if \(old\.position !== undefined \|\| old\.angle !== undefined \|\| old\.linearVelocity !== undefined\) \{\n[^\n]*\n    \}\n//' $P
T=test/physics/origin-store.test.ts
mutate 'G1 setOrigin keeps no origin' $T 'random operations' \
  's/(B\.pos\[3 \* b \+ 2\] = z \+ rz;\n)    this\.storeOrigin\(b\);\n/$1/' $W
mutate 'G2 a step keeps no origins' $T 'random operations' \
  's/    for \(let i = 0; i < this\.awakeCount; i\+\+\) this\.storeOrigin\(this\.awake\[i\]\);\n//' $W
mutate 'G3 restore keeps no origins' $T 'random operations' \
  's/    for \(let s = 0; s < this\.bodies\.high; s\+\+\) if \(H\[s\] !== 0\) this\.storeOrigin\(s\);\n//' $W
mutate 'R1 restore keeps the body object of now' test/physics/body-objects.test.ts 'own object comes back' \
  's/objs\[s\] = was !== null && was\.id === h \? was : o !== null && o\.id === h \? o : new/objs[s] = o !== null \&\& o.id === h ? o : was !== null ? was : new/' $W
mutate 'R2 restore keeps the joint object of now' test/physics/joint-objects.test.ts 'own object comes back' \
  's/objs\[s\] = was !== null && was\.id === h \? was : o !== null && o\.id === h \? o : new/objs[s] = o !== null \&\& o.id === h ? o : was !== null ? was : new/' $J
mutate 'R3 restore keeps the volume object of now' test/physics/water-objects.test.ts 'own object comes back' \
  's/objs\[s\] = was !== null && was\.id === h \? was : o !== null && o\.id === h \? o : new/objs[s] = o !== null \&\& o.id === h ? o : was !== null ? was : new/' $V
mutate 'R4 2D restore keeps the object of now' test/physics2d/body-objects.test.ts 'own object comes back' \
  's/objs\[s\] = was !== null && was\.id === h \? was : o !== null && o\.id === h \? o : new/objs[s] = o !== null \&\& o.id === h ? o : was !== null ? was : new/' $P
mutate 'S1 the listener flag is never set' test/physics/body-objects.test.ts 'inside one throw' \
  's/      this\.queue\.inListener = true;\n//' $W
mutate 'S2 a throwing listener leaves the flag set' test/physics/body-objects.test.ts 'inside one throw' \
  's/        this\.queue\.inListener = false;\n//' $W
mutate 'S3 2D the listener flag is never set' test/physics2d/body-objects.test.ts 'inside one throw' \
  's/    this\.#inListener = true;\n//' $P
mutate 'S4 2D a throwing listener leaves the flag set' test/physics2d/body-objects.test.ts 'inside one throw' \
  's/try \{ this\.#dispatch\(\); \} finally \{ this\.#inListener = false; \}/this.#dispatch(); this.#inListener = false;/' $P
mutate 'S5 a removed body hears the next listener of the same contact' test/physics/body-objects.test.ts '^removing either body during contact takes effect before the next listener on the same side$' \
  's/        if \(!self\.alive\) return;\n//' $W
mutate 'S6 2D the next listener sees the removed other body' test/physics2d/body-objects.test.ts '^removing either body during contact takes effect before the next listener on the same side$' \
  's/        if \(other !== null && !other\.alive\) h\.other = null;\n//' $P
mutate 'S7 a tick completed before a listener threw is left in the accumulator' test/physics/body-objects.test.ts '^an exception after a fixed tick does not make step replay the tick$' \
  's/if \(s\[S_STEPS\] > before \+ n\) \{ s\[S_ACC\] -= h; n\+\+; \}/if (s[S_STEPS] > before + n) { n++; }/' $W
mutate 'S8 clearing the event queue keeps the dispatch cursor' test/physics/body-objects.test.ts '^clearing the event queue between fixed steps keeps the next contact audible$' \
  's/    this\.dispatched = 0;\n//' $W
mutate 'N1 a velocity component takes NaN' test/physics/body-objects.test.ts 'not finite' \
  's/    if \(v - v !== 0\) fail\(/    if (false) fail(/' $W
mutate 'C1 a compound child takes rotation' test/physics/mass.test.ts 'compound child' \
  's/    if \(\(c as \{ rotation\?: unknown \}\)\.rotation !== undefined\) fail[^\n]*\n//' src/physics/shapes.ts
mutate 'C2 a compound child ignores its quaternion' test/physics/mass.test.ts 'compound child' \
  's/child\.position, child\.quaternion\);/child.position, undefined);/' $W
mutate 'A1 2D awake = false does nothing' test/physics2d/body-objects.test.ts '2D awake' \
  's/ else if \(!b\[o \+ B\.asleep\]\) b\[o \+ B\.sleepTime\] = this\.world\._sleepDelay;//' $P
T=test/physics/body-objects.test.ts
mutate 'U1 createBody ignores bodyUserData' $T 'old option names' \
  's/    if \(old\.bodyUserData !== undefined\) fail[^\n]*\n//' $W
mutate 'U2 createBody ignores linearVelocity' $T 'old option names' \
  's/    if \(old\.linearVelocity !== undefined\) fail[^\n]*\n//' $W
mutate 'U3 createBody ignores shapeRotation' $T 'old option names' \
  's/    if \(old\.shapeRotation !== undefined\) fail[^\n]*\n//' $W
mutate 'U4 a collider ignores rotation' $T 'old option names' \
  's/    if \(\(def as \{ rotation\?: unknown \}\)\.rotation !== undefined\) fail\(\x27physics: a collider takes[^\n]*\n//' $W
mutate 'U5 shapeCast ignores rotation' $T 'old option names' \
  's/    if \(\(shape as \{ rotation\?: unknown \}\)\.rotation !== undefined\) fail\(\x27physics: shapeCast takes[^\n]*\n//' $W
mutate 'U6 overlapShape ignores rotation' $T 'old option names' \
  's/    if \(\(shape as \{ rotation\?: unknown \}\)\.rotation !== undefined\) fail\(\x27physics: overlapShape takes[^\n]*\n//' $W
echo
[ $bad -eq 0 ] && echo "physics-mutate: every case failed with its check taken out" || echo "physics-mutate: FAILED (see above)"
exit $bad
