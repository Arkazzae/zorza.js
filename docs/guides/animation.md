# Animation

Skeletons, clips, graphs with layers, several clips on one skeleton, inverse kinematics, look-at, spring bones, and attaching things to joints. For someone animating characters or mechanisms that come out of the [packer](assets-and-packs.md).

The animation module is `src/anim/index.ts`. It depends on the renderer only through a small structural type, so it can run without one (tests do). It runs on the CPU and writes skinning matrices into the scene's joint buffer; the GPU does the skinning.

## Pieces

| Piece | Made with | Is |
| --- | --- | --- |
| Skeleton | `createSkeleton(pack.skeleton(i))` | Joint names, parents (always before their children), inverse bind matrices and the rest pose. Shared by every instance of the rig. |
| Clip | `createClip(skeleton, data)` | Sampled or reduced tracks of one animation. |
| Graph | `compileGraph(desc, skeleton, clips)` | Layered state machines and blend trees described as plain data and compiled once at load. Shared by every instance. |
| World | `createAnimWorld()` | Every animated instance, updated together in stages. |
| Instance | `world.add(skeleton, { graph, sink: scene })` | One animated character: its graph state, its local pose (joints, and morph weights when the skeleton has them), its model-space matrices, its joints in the scene's joint buffer. |

## From a pack to a walking character

```ts
import { compileGraph, createAnimWorld, createClip, createSkeleton } from '../../src/anim/index.ts';

const model = content.models.get('hero')!;                       // content = await pack.content()
const skeleton = createSkeleton(await pack.skeleton(model.skeleton));
const clips = await Promise.all(model.clips.map(async (i) => createClip(
  skeleton,
  pack.toc.clips[i].encoding === 'reduced-q16' ? await pack.reducedClip(i) : await pack.clip(i),
)));

const graph = compileGraph({
  params: { speed: 'float', wave: 'trigger' },
  layers: [{
    states: {
      idle: 'idle',
      walk: { motion: 'walk' },
      greet: { motion: 'wave', loop: false },
    },
    transitions: [
      { from: 'idle', to: 'walk', when: ['speed > 0.1'], duration: 0.3, easing: 'smooth' },
      { from: 'walk', to: 'idle', when: ['speed <= 0.1'], duration: 0.3 },
      { from: '*', to: 'greet', trigger: 'wave', duration: 0.2 },
      { from: 'greet', to: 'idle', exitTime: 0.9, duration: 0.4 },
    ],
  }],
  events: [{ clip: 'walk', time: 0.4, name: 'step' }],
}, skeleton, clips);

const world = createAnimWorld();
const hero = world.add(skeleton, { graph, sink: scene });          // takes its joints from the scene
const body = scene.spawn(model.meshes[0], { jointOffset: hero.jointOffset });
const speed = graph.param('speed'), wave = graph.param('wave');
```

Clip names in the graph are the clip names in the file (here `idle`, `walk`, `wave`). A skeleton and its clips are made once and used by any number of instances; so is a graph.

Per frame, in your `update`, in this order:

```ts
world.setParam(hero, speed, moving ? 1 : 0);
if (greetPressed) world.trigger(hero, wave);
world.setWorldTransform(hero, x, 0, z, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2), 1);
scene.setTransform(body, x, 0, z, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2), 1);
world.update(dt);
```

`setWorldTransform` takes the same arguments as `scene.setTransform` and tells the world where the instance is, so that IK, look-at and spring targets in world space can be converted. `scene.setTransform` places the drawn instance. They are two calls on purpose: the world does not know your scene handles.

Update the world once per frame, after parameters and transforms are set and before the engine renders (the engine's own frame reads the joints after your `update` returns).

## Graphs

A graph is plain data, compiled once.

| Part | Meaning |
| --- | --- |
| `params` | `'float'`, `'bool'` or `'trigger'` (or `{ type, value }` for a start value). Look the index up with `graph.param(name)`, once, and use the index per frame. |
| `layers` | The first layer is the base. Each later one is `blend: 'override'` (replaces the layers below on its mask) or `blend: 'additive'` (adds pose deltas), with a `weight` (a number or a float parameter name, default 1) and a `mask` of joints. |
| `states` | Per layer: a clip name, `{ motion, speed, loop }`, a 1D blend (`{ blend1d: 'speed', points: [{ at, motion }] }`) or a weighted blend (`{ blend: [{ weight, motion }] }`). Children of a blend tree share one phase, so walk and run stay in step. |
| `transitions` | `from` (a state, a list, or `'*'` for any state except the target), `to`, `duration` (default 0.25 s, 0 cuts), `easing` (`'linear'`, `'smooth'`, `'in'`, `'out'`, `'in-out'`), `when` conditions (`'flag'`, `'!flag'`, `'speed > 0.5'`; all must hold), `trigger`, `exitTime` (a normalised phase), `offset` and `interruptible`. |
| `events` | `{ clip, time, name }`: a named event at a time in a clip. |
| `rootMotion` | `{ joint, axes: 'xz' \| 'xyz' }`: translation taken out of the pose into a delta you read with `world.rootMotionWorld(instance, out)`. |

Masks are per-joint weights: `mask: ['spine']` is the spine and everything below it; `createMask(skeleton, [{ joint: 'spine' }, { joint: 'shoulder.L', weight: 0 }])` is the upper body without the left shoulder; a `Float32Array` is used as it is.

```ts
const layered = compileGraph({
  params: { amount: 'float' },
  layers: [
    { states: { base: 'walk' } },
    { name: 'upper', blend: 'override', mask: ['spine'], states: { over: 'wave' } },
    { name: 'nod', blend: 'additive', weight: 'amount', states: { add: { motion: { clip: 'nod', reference: 'first' } } } },
  ],
}, skeleton, clips);
```

An additive state names a `reference` the deltas are taken against: `'first'` (the clip's first frame, the default), `'rest'`, or `{ clip, time }`.

Game-driven changes: `world.crossfade(instance, layerIndex, stateIndex, seconds, easing?)` (indices from `graph.layer(name)` and `graph.state(layer, name)`), `world.setVisible(instance, false)` (a hidden instance still advances its graph, so events and transitions keep time, but it is not evaluated or skinned).

### Events

Events are read after `world.update`, from a queue allocated once:

```ts
const q = world.events;
for (let i = 0; i < q.count; i++) {
  if (q.kind[i] !== EVENT_CLIP) continue;                    // also EVENT_STATE_ENTER and EVENT_STATE_EXIT
  const g = world.get(q.instance[i])?.graph?.graph;          // the instance may be gone
  if (g?.eventNames[q.id[i]] === 'step') footstep(q.time[i]);
}
```

The queue is cleared at the start of each update and holds 256 events by default (`createAnimWorld({ eventCapacity })`); overflow drops events and counts them in `q.dropped`. Instance ids are handle-shaped, and `world.get(id)` answers `null` once an instance is removed.

## Several clips on one skeleton

A file may give each object an animation of its own, which a viewer plays together (the Khronos `InterpolationTest` has nine). Sampling a clip writes its whole base pose, so several clips sampled one after another into one pose leave only the last. Play them as layers instead: the first clip is the base layer, and every other is an override layer whose mask is `clipMask(skeleton, clip)`, 1 on the joints that clip moves.

```ts
import { clipMask } from '../../src/anim/index.ts';

const [first, ...rest] = clips;
const together = compileGraph({
  layers: [
    { name: first.name, states: { play: first.name } },
    ...rest.map((clip) => ({
      name: clip.name, blend: 'override' as const, mask: clipMask(skeleton, clip), states: { play: clip.name },
    })),
  ],
}, skeleton, clips);
```

The masks are computed at load; the frame's path is the graph's ordinary one. Masks are per joint: where two clips animate the same joint, the later layer sets all of it, including a path (translation, rotation or scale) that only the earlier clip animates. A renderer that binds every animated property separately would combine the two.

## Morph targets

A clip can animate morph weights as well as joints. The packer stores a glTF `weights` channel as a clip channel on the skeleton that carries the node's weights ([assets guide](assets-and-packs.md#morph-targets)), and the animation pose carries them after the joints: `Skeleton.weightCount` weights, `Pose.w`. They sample with step, linear or cubic-spline interpolation, blend and accumulate linearly like translations, and add in additive layers. A skeleton without weights has an empty `Pose.w`, and nothing about its clips, blends or masks changes.

To drive a spawned instance from a clip, bind it:

```ts
const tocModel = pack.toc.models[pack.modelIndex('face')];
const entry = content.models.get('face')!;                       // content = await pack.content()
const k = 0;                                                     // the mesh to animate
const morph = pack.toc.meshes[tocModel.meshes[k]].morph;        // TocMorph: targets, weights, skeleton, firstWeight
if (morph !== undefined && morph.skeleton >= 0) {
  const skeleton = createSkeleton(await pack.skeleton(morph.skeleton));
  const clips = await Promise.all(tocModel.clips
    .filter((i) => pack.toc.clips[i].skeleton === morph.skeleton)
    .map(async (i) => createClip(skeleton, await pack.clip(i))));
  const graph = compileGraph({ layers: [{ states: { play: clips[0].name } }] }, skeleton, clips);
  const inst = world.add(skeleton, { graph, sink: scene });
  const handle = scene.spawn(entry.meshes[k]);                   // add jointOffset: inst.jointOffset when the mesh is also skinned
  world.bindMorph(inst, handle, morph.firstWeight);
}
```

`world.bindMorph(instance, handle, firstWeight)` (load time) makes each update that evaluates the pose call `scene.setMorphWeights(handle, pose.w, firstWeight)`; `firstWeight` is where this mesh's weights start in the skeleton's weights (`TocMorph.firstWeight`), since one skeleton can carry the weights of several morphed nodes. `bindMorph` fails when `firstWeight` is not one of the skeleton's weights. The scene uploads only a weight that changed, so a held pose uploads nothing. A mesh that is both skinned and morphed is morphed first and skinned after, as glTF says.

Masks: `createMask` and `clipMask` return one entry per joint and then one per weight. `createMask` sets the weights' entries to its `base` (0 by default), `clipMask` sets 1 on the weights its clip drives, and a mask of joints only (a `Float32Array` of `jointCount` entries, or named joints) leaves the weights to the layers below. When you play several clips as layers ([above](#several-clips-on-one-skeleton)), use `clipMask` so each layer owns the weights of its clip.

To set weights from code without a clip, call `scene.setMorphWeights` ([scenes guide](scenes-and-instances.md#morph-targets)).

Limits: the targets are summed independently in the culling bounds, which the packer measures for the weights the file and its clips reach; weights beyond that range can leave them.

## Inverse kinematics, look-at and spring bones

These are procedural layers on an instance, applied after the graph in the order you add them. Targets are in **world space** (`Float32Array`s you write, allocation-free).

```ts
const arm = world.addTwoBoneIK(hero, { root: 'upper_arm.R', mid: 'forearm.R', end: 'hand.R' });
arm.target[0] = tx; arm.target[1] = ty; arm.target[2] = tz;        // where the hand should be
arm.pole[0] = px; arm.pole[1] = py; arm.pole[2] = pz;              // where the elbow should point
arm.weight = 1;                                                    // blend with the animated pose; arm.enabled = false to stop

const eyes = world.addLookAt(hero, {
  chain: [{ joint: 'neck', weight: 1 }, { joint: 'head', weight: 2 }],   // root to tip; weights are shares
  maxYaw: 1.2, maxPitch: 0.6, smoothing: 8,
});
eyes.target[0] = tx; eyes.target[1] = ty; eyes.target[2] = tz;

world.addSpringChain(hero, {
  joints: ['ponytail.0', 'ponytail.1', 'ponytail.2'],
  stiffness: 60, damping: 4, radius: 0.015,
  colliders: [{ joint: 'head', radius: 0.12 }],
});
```

| Layer | Options and defaults |
| --- | --- |
| `addTwoBoneIK` | `root`, `mid`, `end` (names or indices); `weight` (1); `maxReach` (0.999 of the full limb length). An unreachable target clamps just short of full extension. `target`, `pole` (unset: NaN keeps the bend plane), `endRotation` (NaN keeps the animated rotation), `enabled`. |
| `addLookAt` | `chain` (root to tip, with `weight` shares), `forward` (the direction the tip faces in the rest pose, default +Z), `up` (+Y), `eyeOffset`, `maxYaw` and `maxPitch` (radians, defaults 70 and 40 degrees), `smoothing` (1/s, default 8, 0 follows instantly), `weight`. Writable at run time: `target`, `maxYaw`, `maxPitch`, `smoothing`, `weight`, `enabled`. |
| `addSpringChain` | `joints` (root to tip), `tailLength`, `stiffness` (1/s², 80), `damping` (1/s, 5), `gravity` (world, `[0, -9.81, 0]`), `radius` (0.02 m), `colliders` (spheres, or capsules with `end`), `substep` (1/120 s) and `maxSubsteps` (8), `weight`. |

Targets are converted with the instance's world transform, so call `world.setWorldTransform` first. To aim at a point relative to a joint, read it from the instance after an update: `hero.model` holds a 3×4 matrix per joint (row-major, model space, 12 floats), so joint `j`'s translation is at `hero.model[j * 12 + 3]`, `+ 7` and `+ 11`, and `hero.world` is the instance's transform (`px, py, pz, scale, qx, qy, qz, qw`). The anim page does this for an unrotated instance. `examples/anim/index.html?demo=ik`, `lookat` and `springs` show each working on the procedural rig; the page lists its parameters.

## Attaching to joints

An attachment can follow a joint: a sword in a hand, a lamp on a wheel. The parent is the **scene instance** that is skinned by the animation instance, and `joint` names the animation instance and the joint.

```ts
const hand = skeleton.index.get('hand.R')!;
const lamp = scene.spawn('lamp');
scene.attach(lamp, body, {
  joint: { source: hero, index: hand },
  offset: [0.1, -0.04, 0, 1, 0, 0, 0, 1],        // px py pz scale qx qy qz qw, in the joint's frame
  onParentRemoved: 'detach',                     // the lamp stays where it was when the character goes
});
```

The world transform is the parent slot's transform times the joint's model-space matrix times the offset. Position goes through the full joint matrix; rotation is taken from its normalised columns, and the scale is their root-mean-square length, so a joint with non-uniform scale is approximated. The resolver recomputes the child only when the animation instance's pose or the parent's slot changed.

Removing a character is two calls: `scene.despawn(body)` and `world.remove(hero)`. `world.remove` takes the instance out of the update, gives its joints back to the scene, and makes its id stop resolving; the object is inert afterwards. Calling `world.remove` alone stops the joint moving, but its children keep following the scene instance with the last pose.

A model with node animation (a wheel or an arm) is animated like a character, and its joints carry the glTF node names, so an attachment can follow a wheel found by name.

## Culling bounds

A skinned instance is culled by a sphere around its mesh's box. The packer widens that box to cover every clip played alone. A blend, a layer, or joints moved by IK, look-at or springs can leave it: widen `MeshDesc.boundsMin` and `boundsMax` before `createScene` ([assets guide](assets-and-packs.md#culling-bounds-of-skinned-meshes)).

## Cost and statistics

The world updates in stages, each one loop over every instance: logic (parameters, transitions, events), sample, blend, hierarchy, procedural layers, output. Instances marked invisible and instances whose contributions did not change since the last update (a paused or held pose) are skipped, unless they have procedural layers or you set `dirty`. `world.stats` reports `instances`, `evaluated`, `invisible`, `unchanged`, `jointsWritten`, `events`, `eventsDropped` and `ms` and `mean` timings per stage (the mean over the last 240 updates). `createAnimWorld({ trackChanges: true })` compares each skinning matrix with the stored one and marks only the changed joint range; `{ timings: false }` removes the timer calls. Nothing allocates in the steady state.

Clips load as `reduced-q16` when the packer reduced them: keyframes cut within a model-space tolerance, rotations in 48 bits, and the runtime samples them in that form. For sampled clips you build yourself, `compressClip` in `src/anim/compress.ts` is the packer's compressor (a load-time function).

`examples/anim/index.html` demonstrates `demo=clips|blend|ik|lookat|springs|crowd` on a procedural rig or on a pack of your own (`?file=<url>&model=<name>`).
