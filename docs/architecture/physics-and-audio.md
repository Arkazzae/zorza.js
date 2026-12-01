# Physics and audio internals (§12 & §13)

Deep-dive contracts, measured performance, and known limits for `src/physics/` and `src/audio/`.

---

## Physics (`src/physics/`, §12)

Pure TypeScript 3D rigid-body engine (`~10k` lines, zero WASM, zero dependencies, runs identically in browser and Node).

### Simulation & solver architecture

- **Stepping:** Fixed `1/60 s` step (`maxStepsPerCall = 8`), `2` collision substeps × `2` solver substeps (`4` substeps/step). All state lives in `StateRegistry` typed arrays. Steady-state allocation gate: `< 32 B/step` best, `< 128 B` median, `< 64 KiB` retained (`pile1000` over 2,000 steps measured `2,952 B`).
- **Broad phase:** Dual dynamic AABB trees (static + moving, SAH + AVL). Leaf padding `min(0.25 * thickness, 5 cm) + speculativeDistance`.
- **Narrow phase:** Analytic sphere-sphere, capsule-capsule, convex-plane; SAT box-box; disc intersection for cylinder cap-on-cap; GJK + EPA with face snapping and clipping to 4-point persistent manifolds with feature IDs.
- **Contact solver (`contactMode: 'rigid'` default):** Block manifold solve, `10 µm` slop, `maxPushVelocity = 1 m/s`, adaptive relax pass (removes push momentum), bottom-up support pass (stops tall/heavy stacks sinking). Optional `'soft'` and `'ngs'` modes. 2D centroid friction, rolling/spinning resistance, restitution above `0.2 m/s`, gyroscopic torque, island sleeping, speculative + sweep CCD (`ccd: true`).
- **Shapes:** Sphere, box, capsule, cylinder (special thin-disc handling), convex hull (`buildHull`), compound, rounded margins, static/kinematic plane, active-edge BVH triangle mesh, on-demand heightfield.
- **Joints & helpers:** Fixed, ball, hinge, slider, distance, spring, cone-twist (breakable); ray/shape cast, overlaps, closest point (`QueryFilter`, 4,096-event ring); `CharacterController`; builders (`stack`, `pyramid`, `chain`, `ragdoll`); `writeTransforms` (7 f32/body), `writeMatrices` (3×4), `debugDraw`.

### Handles (`#handles`)

Body, collider, and joint handles use the §15 generation-checked integer format (`< 2³⁰`, never `0`). One split (`handleSplit(max(maxBodies, maxColliders, maxJoints) - 1)`) gives 13 slot bits and `generationLimit = 131,071` at defaults.

- Public API validates handles in O(1); dead handles are safe no-ops on reads/writes and throw `EngineError` on dependent creation (`addCollider`, `createJoint`). Destroying a body kills its colliders and joints without emitting `EVENT_JOINT_BREAK`.
- **LIFO slot reuse (deviation from scene FIFO):** Preserves deterministic iteration order across snapshots and replays. Measured handle overhead: `0.988–1.010×` (within noise).

### Determinism (`#determinism`)

Enforced across all of `src/physics/` by `tools/check-architecture.ts` (zero exceptions):

- Permits only `+ - * /`, `Math.sqrt`, and exact ECMA-262 Math operations. Rejects trig functions, `**`, `Math.random`, `Date`, `performance`, and `crypto`.
- Uses its own double-precision trig (`src/physics/math.ts`: Taylor/Horner `sin`/`cos` within 1 ULP on `±2π` and 2 ULP to 20k rad; arithmetic `atan2`).
- `hash()` (32-bit FNV-1a), `snapshot()`, and `restore()` verified bit-identical between Node 26.11.1 and Chrome 158 across all 11 benchmark scenes.

### Measured baseline & known limits (`#limits`)

Measured on i7-12700K (Node 26.11.1, mean ms/step at defaults):

| Scene | Zorza | Rapier | Rapier SIMD | Havok | Jolt | cannon-es |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `pile1000` | `2.30` (0.024 mm overlap, all asleep) | `0.63` | `0.46` | `0.96` | `9.01` | `24.4` |
| `rest2000` | `0.63` | — | — | `0.11` | `0.22` | — |
| `cylinders200` | `0.79` | — | `0.73` | — | `7.55` (tuned) | — |
| `cylinderstack20` | `0.066` *(only default that stands)* | fails | fails | fails | fails | fails |
| `boxstack10` | `0.052` | — | — | `0.019` | `0.039` (tuned) | — |
| `rays1000` | `1.31` | — | — | `0.30` | `2.49` (tuned) | — |
| `chain20` | `0.20` (5.7 mm gap) | — | — | `0.046` | — | — |

Bundle size: `179.6 KiB` minified / `68.2 KiB` gzip (vs Rapier `1,624 KiB`, Havok `656 KiB`, Jolt `933 KiB`).

**Known limits:**
- Dense poured piles (`pour`: 189/200 discs awake at 20 s, `9.3 ms/step`; `bin`: 258/1,000 awake, `14.6 ms/step`) do not yet settle cleanly.
- `pile1000` mean step time is `2.4–3.6×` slower than Havok/Rapier (`solver.ts#solve` ~40% V8 self-time); tracked in [Plan 0.5.0](../development/plan-0.5.0.md).
- `shapeCast` and `closestPoint` skip triangle meshes and heightfields.
- Body/collider/joint capacities are fixed at world construction (`maxBodies` default 4,096, max `2²⁴`).

---

## Audio (`src/audio/`, §13)

Standalone Web Audio API engine (`zorzajs/audio`, zero renderer dependency):

- **Lifecycle:** Lazy `AudioContext` creation, gesture unlock, auto-suspend on page hide/silence, separate `hostVolume` multiplier for embedding platforms. Never fetches unsolicited URLs.
- **Sources & playback:** Multi-format selection, decoded `AudioBuffer`s (short SFX) and `<audio>` streams (long music/ambience), Howler-compatible sprites, library scanning (`scanLibrary`), explicit preload/unload cache.
- **Voices:** Pooled handle-addressed voices (`48` real / `128` virtual default), volume/rate/detune/pan/loop/seek/pause/fades/sample-accurate start, variant selection (`random`/`round-robin`/`shuffle`), pitch/volume jitter, per-sound steal policy (`oldest`/`quietest`/`refuse`), cooldowns, global priority stealing, and virtualization of inaudible loops.
- **Mixing & spatialization:** 6 default buses (`master`, `music`, `ambience`, `effects`, `voice`, `interface`) + `reverb` send return, master limiter (`-1 dBFS`), per-bus filters/compressors, ducking, snapshots, procedural convolution reverb (`generateImpulse`), and camera-driven equal-power/HRTF spatial audio with distance rolloff and directional cones.
- **Music & dialogue:** Crossfading tracks, sample-aligned intro+loop, synchronized stems; prioritized dialogue queue with subtitle callbacks, automatic music/ambience ducking, and loudness envelopes for lip-sync (`mouth(speaker)`).
- **Verification:** Pure logic tested under `node --test` (`test/audio/`); signal-level mixing verified via `OfflineAudioContext` in `examples/audio/index.html`.
