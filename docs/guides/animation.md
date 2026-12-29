# Animation

`zorzajs/anim` runs skeleton evaluation, layered state machines, morph weights, two-bone IK, look-at, and spring bones on the CPU, writing 3×4 skinning matrices into your scene's joint buffer. It has no renderer dependency, so you can also test or run it standalone.

## Play a packed clip

For a packed character with a walk cycle, load the model once and add it by key. Each actor has its own playback state.

```ts
import { loadModel } from 'zorzajs';

const hero = await loadModel('hero.zpack');
const scene = await engine.createScene({ models: { hero } });
const actor = scene.add('hero');
actor.play('walk', { fade: 0.3 });
```

The engine advances [packed models](../reference/api/scene.md#packed-models) each frame. Read `actor.clips` for the available names and call `actor.remove()` to release the character and its animation. The examples below use a separate `AnimWorld` for direct control over evaluation and joint buffers.

## Building blocks

| Piece | Created with | Role |
| --- | --- | --- |
| Skeleton | `createSkeleton(await pack.skeleton(i))` | Joint names, parent-first hierarchy, inverse bind matrices, rest pose (shared across instances) |
| Clip | `createClip(skeleton, data)` | Sampled (`sampled-f32`) or compressed (`reduced-q16`) animation tracks |
| Graph | `compileGraph(desc, skeleton, clips)` | Compiled layered state machine and blend trees (shared across instances) |
| World | `createAnimWorld(options?)` | Evaluates every animated instance in batched stages |
| Instance | `world.add(skeleton, { graph, sink: scene })` | One animated character: graph state, local pose, model-space matrices, joint buffer slice |

## From a pack to a walking character

```ts
import { compileGraph, createAnimWorld, loadModelAnimations } from 'zorzajs/anim';

const model = content.models.get('hero')!;
const { skeleton, clips } = await loadModelAnimations(pack, 'hero');

const graph = compileGraph(
  {
    params: { speed: 'float', wave: 'trigger' },
    layers: [
      {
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
      },
    ],
    events: [{ clip: 'walk', time: 0.4, name: 'step' }],
  },
  skeleton,
  clips,
);

const world = createAnimWorld();
const hero = world.add(skeleton, { graph, sink: scene });
const body = scene.add(model.meshes[0], { jointOffset: hero.jointOffset });
const speedParam = graph.param('speed');
const waveParam = graph.param('wave');
```

Each frame inside `update(dt)`, update parameters and transforms before calling `world.update(dt)`:

```ts
world.setParam(hero, speedParam, moving ? 1 : 0);
if (greetPressed) world.trigger(hero, waveParam);
world.setWorldTransform(hero, x, 0, z, 0, Math.sin(yaw / 2), 0, Math.cos(yaw / 2), 1);
body.position.set(x, 0, z);
body.rotation.set(0, yaw, 0);
world.update(dt);
```

`setWorldTransform` tells the animation world where the character stands so IK, look-at, and spring targets convert from world space correctly; `body.position` positions the rendered mesh. Calling `world.update(dt)` inside `update` ensures fresh joints upload before the renderer draws.

## Graphs, layers, and events

A graph is plain data compiled once at load. Declare `params` as `'float'`, `'bool'`, or `'trigger'` (or `{ type, value }`), and cache indices with `graph.param(name)` so per-frame writes avoid string lookups.

Layer 0 is the base layer. Additional layers use `blend: 'override'` (replacing masked joints) or `blend: 'additive'` (adding deltas relative to `reference: 'first' | 'rest' | { clip, time }`), weighted by a number or float parameter name and masked with joint names like `['spine']` or `createMask(skeleton, [...])`. States can play a clip (`'walk'` or `{ motion, speed, loop }`), a 1D blend tree (`{ blend1d: 'speed', points: [{ at, motion }] }`), a [directional 2D blend](#blend-movement-from-two-axes), or a weighted blend (`{ blend: [{ weight, motion }] }`). The children of a blend stay phase-locked.

Some clips are differences already: a breath or a recoil made as offsets in a modelling tool or by code. From 0.9.0, create one with `createClip(skeleton, data, { additive: true })`. A joint the clip leaves out then means no change, not the rest pose, and an additive layer adds the clip as it is (`reference: 'none'`, the default for such a clip). It plays on additive layers only.

The packer's compressor drops a channel that holds the rest value throughout, so pack difference clips without compression if one may do that.

Transitions accept `from` (a state, a list, or `'*'`), `to`, `duration` (default `0.25 s`), `easing` (`'linear'`, `'smooth'`, `'in'`, `'out'`, `'in-out'`), `when` guards (`'flag'`, `'!flag'`, `'speed > 0.5'`), `trigger`, `exitTime`, `offset`, and `interruptible`. For game-driven blends, call `world.crossfade(inst, layerIdx, stateIdx, seconds, easing?)`. For root motion, configure `rootMotion: { joint, axes: 'xz' | 'xyz' }` and read displacement via `world.rootMotionWorld(inst, out)`. Hiding an instance with `world.setVisible(inst, false)` skips pose evaluation and skinning while keeping graph clocks and events running.

Read clip and state events right after `world.update(dt)` from the preallocated `world.events` queue:

```ts
const q = world.events;
for (let i = 0; i < q.count; i++) {
  if (q.kind[i] !== EVENT_CLIP) continue; // also EVENT_STATE_ENTER, EVENT_STATE_EXIT
  const g = world.get(q.instance[i])?.graph?.graph;
  if (g?.eventNames[q.id[i]] === 'step') playFootstep(q.time[i]);
}
```

The exit and enter events of a `world.crossfade` call are in the queue after the next `update`, ahead of that update's own. So a call made inside this loop is read one frame later, once.

### Playing multiple clips on one skeleton

When a glTF asset animates separate objects in separate clips, layer them using `clipMask(skeleton, clip)` so each override layer only writes the joints its clip touches:

```ts
import { clipMask } from 'zorzajs/anim';

const [first, ...rest] = clips;
const combined = compileGraph(
  {
    layers: [
      { name: first.name, states: { play: first.name } },
      ...rest.map((clip) => ({
        name: clip.name,
        blend: 'override' as const,
        mask: clipMask(skeleton, clip),
        states: { play: clip.name },
      })),
    ],
  },
  skeleton,
  clips,
);
```

## Blend movement from two axes

A `blend2d` motion places clips on a plane. Two `'float'` parameters move the input over it, such as the two axes of a stick.

```ts
const locomotion = compileGraph(
  {
    params: { moveX: 'float', moveY: 'float' },
    layers: [{
      states: {
        move: {
          motion: {
            blend2d: ['moveX', 'moveY'],
            points: [
              { at: [0, 0], motion: 'idle' },
              { at: [0, 1], motion: 'forward' },
              { at: [1, 0], motion: 'right' },
              { at: [0, -1], motion: 'back' },
              { at: [-1, 0], motion: 'left' },
              { at: [0, 2], motion: 'run' },
            ],
          },
        },
      },
    }],
    events: [
      { clip: 'forward', time: 0.25, name: 'step' },
      { clip: 'right', time: 0.25, name: 'step' },
    ],
    rootMotion: { joint: 'Hips' },
  },
  skeleton,
  clips,
);
```

The angle of the input picks the two neighbouring directions, with weights linear in angle. The radius blends from the centre clip to the clips of those directions, so `[0, 1.5]` is half `forward` and half `run`. Inputs beyond a direction's outermost point clamp to it.

Points may sit at any angle and radius. You need at least two directions, and at most one point at `[0, 0]`. Without a centre point, a short input keeps the directional weights, and `[0, 0]` itself gives every direction's innermost clip an equal weight.

All clips share one normalised phase. Root motion is their weighted sum, so a diagonal between two equal clips is about 0.71 times as long as either. Between two directions, its angle can differ slightly from the input angle.

A marker name that several clips of the blend carry is sent by the heaviest of them only. Author those markers at the same normalised phases. Otherwise, a change of the heaviest clip can skip or repeat a footstep.

## Morph targets

Clips with glTF `weights` channels evaluate into `Pose.w` alongside joint transforms. Bind the spawned instance once at load so `world.update(dt)` forwards changed weights automatically:

```ts
const tocModel = pack.toc.models[pack.modelIndex('face')];
const morph = pack.toc.meshes[tocModel.meshes[0]].morph;
if (morph && morph.skeleton >= 0) {
  const skel = createSkeleton(await pack.skeleton(morph.skeleton));
  const morphClips = await Promise.all(
    tocModel.clips
      .filter((i) => pack.toc.clips[i].skeleton === morph.skeleton)
      .map(async (i) => createClip(skel, await pack.clip(i))),
  );
  const g = compileGraph({ layers: [{ states: { play: morphClips[0].name } }] }, skel, morphClips);
  const animInst = world.add(skel, { graph: g, sink: scene });
  const face = scene.add(content.models.get('face')!.meshes[0]); // add jointOffset if also skinned
  world.bindMorph(animInst, face, morph.firstWeight);
}
```

## Material tracks

Clips can also move a material's texture transform (glTF `KHR_animation_pointer` on a `KHR_texture_transform` offset, rotation or scale). The graph does not sample them: bind them once with `createMaterialTracks(await pack.clip(i), content.models.get(name)!.materials)` and call `sampleMaterialTracks(tracks, time, scene)` next to `world.update`; they write `scene.materials[material].setTextureTransform`. See [animating a material](materials.md#animating-a-material).

## Property tracks

Clips can also animate material factors, lights, cameras and node visibility (glTF `KHR_animation_pointer`). They play like joint tracks: `play`, fades, blend trees, layers and `stop` apply to them.

A model placed with `scene.add('name')` animates its materials with no more code:

```ts
const sign = scene.add('sign');
sign.play('pulse');
```

Lights and node visibility belong to a placement of an [authored scene](../reference/api/pack-reader.md#authored-scenes), so bind those yourself:

```ts
import { bindProperties, createAnimPlayers, loadAnimModel } from 'zorzajs/anim';

const placement = addAuthoredModel(scene, content, 'lamp');
const players = createAnimPlayers();
const player = players.add(await loadAnimModel(pack, 'lamp', 'lamp', []), null);
const entry = content.models.get('lamp')!;
const binding = bindProperties(players.world, player.instance, player.model,
  { materials: scene.materials, materialMap: entry.materials, authored: entry.authored, placement });
player.play('flicker');
players.update(dt); // every frame
```

`player.stop()` fades every property back to the value in the file. Call `binding.remove()` before you remove the player: it restores those values and stops writing.

A property is written only when its animated value changes, so your own writes stay while no clip moves it. A colour blends in linear RGB, and a visibility switch is on from a blended value of 0.5. A layer [masked](#graphs-layers-and-events) by joints leaves properties to the layers below.

Two instances that share a material share its value. When one stops or is removed, the material takes the value another instance still holds, or the file's when none does. You can remove a placement before its binding: the binding then leaves its lights and visibility alone.

## Procedural layers: IK, look-at, and spring bones

Procedural layers attach per instance and run after the graph in registration order. All targets are world-space `Float32Array`s you mutate in place:

```ts
const arm = world.addTwoBoneIK(hero, { root: 'upper_arm.R', mid: 'forearm.R', end: 'hand.R' });
arm.target.set([tx, ty, tz]);
arm.pole.set([px, py, pz]); // elbow bend direction
arm.weight = 1;

const head = world.addLookAt(hero, {
  chain: [{ joint: 'neck', weight: 1 }, { joint: 'head', weight: 2 }],
  maxYaw: 1.2,
  maxPitch: 0.6,
  smoothing: 8,
});
head.target.set([tx, ty, tz]);

world.addSpringChain(hero, {
  joints: ['ponytail.0', 'ponytail.1', 'ponytail.2'],
  stiffness: 60,
  damping: 4,
  radius: 0.015,
  colliders: [{ joint: 'head', radius: 0.12 }],
});
```

`addTwoBoneIK` takes `root`, `mid`, `end`, `weight` (default `1`), and `maxReach` (`0.999`), exposing runtime `target`, `pole`, `endRotation`, `weight`, and `enabled`. `addLookAt` takes `chain`, `forward` (`+Z`), `up` (`+Y`), `eyeOffset`, `maxYaw` (`70°`), `maxPitch` (`40°`), and `smoothing` (`8` 1/s). `addSpringChain` takes `joints`, `tailLength`, `stiffness` (`80`), `damping` (`5`), `gravity` (`[0, -9.81, 0]`), `radius` (`0.02` m), `colliders` (spheres or capsules), `substep` (`1/120`), `maxSubsteps` (`8`), and `weight`.

A skeleton with an uneven positive scale is only approximated by these layers. With a root scaled `[1, 2, 1]`, an IK hand misses its target by a quarter of the limb's length in the median. The layers also read the instance's uniform scale only: one mirrored by its per-axis scale, such as `[-1, 1, 1]`, gets wrong world targets.

A layer that was off starts from the pose it finds, not from where it was. That holds after `enabled` was false, after the instance was hidden, and for a look-at after a weight of 0. A spring chain keeps simulating at weight 0.

A spring chain's particles live in world space. When you move a character over a distance in one step, call `resetSpringChain(chain)` on the chain `addSpringChain` returned, or the chain swings after it.

## Fewer poses for distant characters

A large crowd spends most of its animation time on characters a few pixels tall. From 0.9.0 an animation throttle gives such a character a new pose every second, third or fourth frame and holds the pose between them. It is off until you create one.

```ts
import { createAnimThrottle } from 'zorzajs/anim';

const throttle = createAnimThrottle();
for (const actor of actors) throttle.add(actor); // scene.add of a packed model, or world.add

engine.start(scene, camera, () => {
  moveActorsAndCamera();
  throttle.update(camera); // with several views: throttle.update([main, mirror])
});
```

With your own `AnimWorld`, call `throttle.update` before `world.update(dt)`.

By default an instance keeps the full rate while it is at least a tenth of the view's height. Below that it is posed every 2nd frame, below a twentieth every 3rd and below a fortieth every 4th. Pass `steps` to change this. The instances of one interval are spread over the frames, so each frame does about the same work.

The size is that of the joints. A model whose joints all lie at one point, such as a door or a fan with one animated node, has none and keeps the full rate.

A held pose differs from the full-rate one. For a walk, the farthest joint lags by up to about 2 pixels at 1080 lines with the default steps. Poses are held, not blended: blending would cost an upload of every instance each frame and would lag further.

What does not change:

- The graph's time, events and root motion advance every frame.
- Attachments, picking, shadows and motion vectors follow the pose that is drawn.
- An instance takes a fresh pose when it enters a view, when it comes closer, when `dirty` is set and when it becomes visible again. A character out of view keeps the rate of its distance, so its shadow stays smooth.
- Instances with IK, look-at or spring chains are posed every frame.

After a camera cut or a teleport call `throttle.reset()`. To set a rate yourself, without the throttle, call `world.setInterval(instance, frames)`; `world.stats.held` counts the poses held in the last update.

The throttle saves CPU time of animation. It does not reduce GPU skinning, and it rarely reduces the bytes uploaded: the renderer uploads one range that covers all changed joints.

## Joint attachments, removal, and stats

> [!IMPORTANT]
> When removing an animated character, call both `body.remove()` and `world.remove(hero)` so its joint buffer slice returns to the pool.

To pin a weapon or prop to a joint (including node-animated wheels), assign `weapon.parent = { owner: body, source: hero, index: handIndex }` ([Attachments](attachments-and-anchors.md#attaching-to-skeleton-joints)).

Inspect `world.stats` for `instances`, `evaluated`, `invisible`, `unchanged`, `held`, `jointsWritten`, `events`, and per-stage timings. Pass `{ trackChanges: true }` to `createAnimWorld` to upload only changed joint ranges, and `{ timings: false }` under Node to avoid `performance.now()` allocations. For a `reduced-q16` clip, call `pack.reducedClip(index)` to keep the compressed representation or `pack.clip(index)` to read dequantized samples. Pass the resulting data to `createClip`.

See `examples/anim/index.html?demo=clips|blend|ik|lookat|springs|crowd`.

The demo's default `clips=reduced` tries compressing sampled clips at load. Clips that exceed the measured 0.2 mm tolerance play from their original samples. Use `clips=raw` to play the pack's clips as stored. The HUD and `stats.animInfo.clipEncodings` show the encoding used for playback.
