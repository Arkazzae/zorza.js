// Animation test page. Runs on a procedural rigged character built in code
// (examples/shared/procedural-character.ts) or on any rigged pack.
//
// URL parameters:
//   demo=clips|blend|ik|lookat|springs|crowd
//   file=<url>          a pack with a skinned model and clips (default: the procedural character)
//   model=<name>        model in the pack (default: the first with a skeleton)
//   clips=reduced|raw   reduced (default): try compressing sampled clips at load and use the
//                       result only within tolerance; raw: play the clips as stored
//   count=N             crowd size (default 200)
//   Joints (names or indices; guessed from the rig when absent):
//   ik=upper,lower,end[;upper,lower,end]   look=a,b,c   eyes=a,b   springs=a,b,c[;d,e]   upper=<joint>
//   forward=x,y,z       model-space facing of the rig (default 0,0,1, glTF)
//   Clips (names; default: the pack's order): base=…, layer=… (upper-body overlay), additive=…
//   shot=1              deterministic: fixed dt and camera; hold=N freezes the simulation at frame N
//   cam=yaw,pitch,distance,tx,ty,tz   fixed orbit camera (overrides the demo's camera)
//   warmup=N            __zorza.ready after N frames (default 3; use more for timing runs)
//   tier=…, hud=0
// Exposes globalThis.__zorza = { ready, error, frame, stats }; stats.anim holds the
// animation world's CPU timings per stage and stats.animInfo what the page picked.

import { createEngine, lookAt, type Camera, type Engine, type Scene } from '../../src/engine.ts';
import type { Tier } from '../../src/render/quality.ts';
import type { MeshDesc } from '../../src/scene-contract/content-types.ts';
import { fetchPackStream, type ClipData, type ReducedClipData, type SkeletonData } from '../../src/asset/pack-reader.ts';
import { applyOrbit, attachOrbit, createOrbit } from '../../src/scene/orbit.ts';
import { hash01 } from '../../src/core/math/scalar.ts';
import { builder, finish, plane, sphere } from '../shared/mesh-gen.ts';
import { bitmapTexture, checker } from '../shared/texture-gen.ts';
import { addMaterial, addMesh, addStatic, addTexture, contentBuilder, finishContent, srgb, type ContentBuilder } from '../shared/content.ts';
import { proceduralCharacter } from '../shared/procedural-character.ts';
import {
  compileGraph, createAnimWorld, createClip, createSkeleton, ENCODING_REDUCED,
  type AnimClip, type AnimGraph, type AnimInstance, type AnimWorld, type GraphDesc, type LookAt, type Skeleton, type TwoBoneIK,
} from '../../src/anim/index.ts';
import { compressClip } from '../../src/anim/compress.ts';
import { chainsParam, guessArms, guessEyes, guessLookChain, guessSpringChains, guessUpperBody, jointsParam } from './rig-guess.ts';

interface ZorzaHarness { ready: boolean; error: string | null; frame: number; stats: object }
const harness: ZorzaHarness = { ready: false, error: null, frame: 0, stats: {} };
(globalThis as unknown as { __zorza: ZorzaHarness }).__zorza = harness;

const params = new URLSearchParams(location.search);
const demo = params.get('demo') ?? 'clips';
const file = params.get('file');
const clipsMode = params.get('clips') ?? 'reduced';
const tier = (params.get('tier') ?? 'high') as Tier;
const shot = params.get('shot') === '1';
const hold = Number(params.get('hold') ?? 300);
const warmup = Math.max(3, Number(params.get('warmup') ?? 3));
const crowdCount = Math.max(1, Number(params.get('count') ?? 200));
const showHud = params.get('hud') !== '0' && !shot;
const forward = (params.get('forward') ?? '0,0,1').split(',').map(Number);
const fixedCam = params.get('cam')?.split(',').map(Number) ?? null;

function fail(message: string): void {
  harness.error = message;
  const el = document.getElementById('error')!;
  el.textContent = message;
  el.style.display = 'block';
  console.error(message);
}

/** What the demos need from a character, whatever its source. */
interface Character {
  source: string;
  skeletonData: SkeletonData;
  /** Clips as stored: sampled, or already reduced in the pack. */
  clips: (ClipData | ReducedClipData)[];
  /** Skinned meshes (indices into the scene content) drawn per instance. */
  meshes: number[];
  /** Model-space bounds in the bind pose. */
  min: number[];
  max: number[];
}

async function loadCharacter(c: ContentBuilder, engine: Engine): Promise<Character> {
  if (!file) {
    const pc = proceduralCharacter();
    const mats = {
      body: addMaterial(c, { name: 'mannequin skin', baseColorFactor: srgb(214, 160, 122), roughnessFactor: 0.6 }),
      cloth: addMaterial(c, { name: 'mannequin cloth', baseColorFactor: srgb(60, 92, 140), roughnessFactor: 0.8 }),
      accent: addMaterial(c, { name: 'mannequin accent', baseColorFactor: srgb(70, 40, 28), roughnessFactor: 0.5 }),
      eye: addMaterial(c, { name: 'mannequin eye', baseColorFactor: srgb(235, 235, 228), roughnessFactor: 0.25 }),
    };
    const mesh: MeshDesc = pc.mesh(mats);
    return {
      source: 'procedural', skeletonData: pc.skeleton, clips: pc.clips, meshes: [addMesh(c, mesh)],
      min: [-0.85, 0, -0.85], max: [0.85, pc.height, 0.3],
    };
  }
  const pack = await fetchPackStream(new URL(file, location.href).href);
  const wanted = params.get('model');
  const model = wanted ? pack.toc.models[pack.modelIndex(wanted)] : pack.toc.models.find((m) => m.skeleton >= 0 && m.clips.length > 0) ?? pack.toc.models.find((m) => m.skeleton >= 0);
  if (!model || model.skeleton < 0) throw new Error(`${file}: no model with a skeleton`);
  const content = await pack.content([model.name], { compression: engine.caps });
  const base = c.meshes.length, mbase = c.materials.length, tbase = c.textures.length;
  c.textures.push(...content.textures);
  c.materials.push(...content.materials.map((m) => ({
    ...m,
    ...(m.baseColorTexture !== undefined ? { baseColorTexture: m.baseColorTexture + tbase } : {}),
    ...(m.normalTexture !== undefined ? { normalTexture: m.normalTexture + tbase } : {}),
    ...(m.ormTexture !== undefined ? { ormTexture: m.ormTexture + tbase } : {}),
    ...(m.emissiveTexture !== undefined ? { emissiveTexture: m.emissiveTexture + tbase } : {}),
    ...(m.specular !== undefined ? {
      specular: {
        ...m.specular,
        ...(m.specular.texture !== undefined ? { texture: m.specular.texture + tbase } : {}),
        ...(m.specular.colorTexture !== undefined ? { colorTexture: m.specular.colorTexture + tbase } : {}),
      },
    } : {}),
  })));
  c.meshes.push(...content.meshes.map((m) => ({ ...m, submeshes: m.submeshes.map((s) => ({ ...s, material: s.material + mbase })) })));
  const meshes = content.models.get(model.name)!.meshes.filter((i) => content.meshes[i].layout === 'skinned').map((i) => i + base);
  if (meshes.length === 0) throw new Error(`${file}: model '${model.name}' has no skinned mesh`);
  const clips: (ClipData | ReducedClipData)[] = [];
  for (const ci of model.clips) {
    const entry = pack.toc.clips[ci];
    if (entry.skeleton !== model.skeleton) continue;
    clips.push(entry.encoding === 'reduced-q16' ? await pack.reducedClip(ci) : await pack.clip(ci));
  }
  return { source: `${file}#${model.name}`, skeletonData: await pack.skeleton(model.skeleton), clips, meshes, min: model.boundsMin, max: model.boundsMax };
}

interface Demo {
  /** Per frame (allocation-free). t: simulation seconds. */
  update(t: number, dt: number): void;
  camera(cam: Camera, t: number): void;
  orbit: { yaw: number; pitch: number; distance: number; target: number[] };
}

async function main(): Promise<void> {
  const canvas = document.getElementById('view') as HTMLCanvasElement;
  const engine: Engine = await createEngine(canvas, { tier, fixedDt: shot ? 1 / 60 : 0, onError: fail });

  // ---- character and clips -------------------------------------------------
  const c = contentBuilder();
  const ch = await loadCharacter(c, engine);
  const skel: Skeleton = createSkeleton(ch.skeletonData);
  const clips: AnimClip[] = [];
  const compression: {
    clip: string; rawBytes: number; bytes: number; keys: number;
    maxErrorMm: number; toleranceMm: number; withinTolerance: boolean; at: string;
  }[] = [];
  const tLoad = performance.now();
  for (const data of ch.clips) {
    if ('keyFrames' in data || clipsMode === 'raw') { clips.push(createClip(skel, data)); continue; }
    const { fields, report } = compressClip(ch.skeletonData, data);
    compression.push({
      clip: data.name, rawBytes: report.rawBytes, bytes: report.bytes, keys: report.keys,
      maxErrorMm: report.maxError * 1000, toleranceMm: report.tolerance * 1000,
      withinTolerance: report.withinTolerance, at: report.maxErrorJoint,
    });
    const playback = report.withinTolerance ? { ...fields, name: data.name, skeleton: data.skeleton, duration: data.duration } : data;
    clips.push(createClip(skel, playback));
  }
  const compressMs = performance.now() - tLoad;
  if (clips.length === 0) {
    // A rig without clips still runs every demo on its bind pose.
    clips.push(createClip(skel, {
      name: 'bind', skeleton: 0, duration: 1, trackKeyCount: new Uint32Array(0), trackFirstTime: new Uint32Array(0),
      channelJoint: new Uint16Array(0), channelPath: new Uint8Array(0), channelInterpolation: new Uint8Array(0),
      channelTrack: new Uint32Array(0), channelFirstValue: new Uint32Array(0), data: new Float32Array(0),
    }));
  }
  const clipNames = clips.map((k) => k.name);
  const clipEncodings = clips.map((clip) => ({ name: clip.name, encoding: clip.encoding === ENCODING_REDUCED ? 'reduced-q16' : 'sampled-f32' }));
  const playbackEncoding = clipEncodings.every((clip) => clip.encoding === clipEncodings[0].encoding) ? clipEncodings[0].encoding : 'mixed';
  const fallbackCount = compression.filter((attempt) => !attempt.withinTolerance).length;
  /** A clip whose name says it is an idle, else the first one (base for the single-character demos). */
  const restingClip = (): string => clipNames.find((n) => /idle|stand|breath/i.test(n)) ?? clipNames[0];
  const pickClip = (key: string, fallback: number): string => {
    const v = params.get(key);
    if (v !== null && !clipNames.includes(v)) throw new Error(`${key}=${v}: no such clip (have ${clipNames.join(', ')})`);
    return v ?? clipNames[((fallback % clipNames.length) + clipNames.length) % clipNames.length];
  };

  // Size of the character, for spacing and framing.
  const H = Math.max(0.2, ch.max[1] - ch.min[1]);
  const S = H / 1.8;
  const footprint = Math.max(ch.max[0] - ch.min[0], ch.max[2] - ch.min[2], 0.45 * H);
  const lift = -ch.min[1];

  // ---- scene ---------------------------------------------------------------
  const tChecker = addTexture(c, await bitmapTexture('ground', 'baseColor', 256, checker(16, 256, [150, 146, 138], [110, 106, 100])));
  const ground = addMaterial(c, { name: 'ground', baseColorTexture: tChecker, roughnessFactor: 0.9 });
  const glow = addMaterial(c, { name: 'marker', baseColorFactor: srgb(40, 200, 255), emissiveFactor: [0.2, 1.2, 2.0], roughnessFactor: 0.4 });
  const groundSize = (demo === 'crowd' ? 26 : 8) * Math.max(1, footprint);
  let b = builder(); plane(b, groundSize, groundSize, 2, 2, groundSize / (2 * S));
  addStatic(c, { mesh: addMesh(c, finish(b, 'ground', { material: ground })), position: [0, 0, 0] });
  b = builder(); sphere(b, 0.035 * S, 16, 12);
  const markerMesh = addMesh(c, finish(b, 'marker', { material: glow }));
  const span = demo === 'crowd' ? 12 * footprint : 3 * footprint;
  c.lights.push(
    { kind: 'spot', position: [span * 0.5, 5 * S, 6 * S], direction: [-span * 0.5, -4.5 * S, -6 * S], color: [1, 0.92, 0.82], intensity: 260 * S * S, range: 60 * S, innerAngle: 0.5, outerAngle: 0.9, layer: 0 },
    { kind: 'point', position: [-span * 0.6, 2.5 * S, 3 * S], color: [0.6, 0.7, 1], intensity: 30 * S * S, range: 40 * S, layer: 1 },
  );

  const instanceCount = demo === 'crowd' ? crowdCount : demo === 'clips' ? Math.min(clips.length, 7) + 1 : demo === 'blend' ? 3 : 1;
  const scene: Scene = await engine.createScene(finishContent(c), {
    dynamicCapacity: instanceCount * ch.meshes.length + 8,
    jointCapacity: instanceCount * skel.jointCount + 16,
  });
  scene.envIntensity = 0.8;
  const world: AnimWorld = createAnimWorld();
  const graphs = new Map<string, AnimGraph>();
  const graphFor = (key: string, desc: GraphDesc): AnimGraph => {
    let g = graphs.get(key);
    if (!g) { g = compileGraph(desc, skel, clips); graphs.set(key, g); }
    return g;
  };

  interface Placed { inst: AnimInstance; handles: number[]; x: number; z: number }
  const place = (x: number, z: number, yaw: number, graph: AnimGraph | null): Placed => {
    const inst = world.add(skel, { graph, sink: scene });
    const qy = Math.sin(yaw / 2), qw = Math.cos(yaw / 2);
    const handles = ch.meshes.map((m) => {
      const h = scene.spawn(m, { jointOffset: inst.jointOffset });
      scene.setTransform(h, x, lift, z, 0, qy, 0, qw, 1);
      return h;
    });
    world.setWorldTransform(inst, x, lift, z, 0, qy, 0, qw, 1);
    return { inst, handles, x, z };
  };
  const move = (p: Placed, x: number, y: number, z: number, yaw: number): void => {
    const qy = Math.sin(yaw / 2), qw = Math.cos(yaw / 2);
    for (let i = 0; i < p.handles.length; i++) scene.setTransform(p.handles[i], x, y + lift, z, 0, qy, 0, qw, 1);
    world.setWorldTransform(p.inst, x, y + lift, z, 0, qy, 0, qw, 1);
  };
  const marker = (): number => scene.spawn(markerMesh);
  /** World position of a joint of an instance (after the last update). */
  const jointWorld = (p: Placed, j: number, out: number[]): void => {
    const m = p.inst.model, w = p.inst.world;
    out[0] = m[j * 12 + 3] + w[0]; out[1] = m[j * 12 + 7] + w[1]; out[2] = m[j * 12 + 11] + w[2];
  };

  /** A state per clip (up to four), each advancing to the next on the trigger 'next'. */
  const machine = (): GraphDesc => {
    const names = clipNames.slice(0, 4);
    const easings = ['smooth', 'in-out', 'out', 'linear'] as const;
    return {
      params: { next: 'trigger' },
      layers: [{
        states: Object.fromEntries(names.map((n) => [n, n])),
        transitions: names.length < 2 ? [] : names.map((n, i) => ({
          from: n, to: names[(i + 1) % names.length], trigger: 'next', duration: 0.35 + 0.1 * i, easing: easings[i % 4],
        })),
      }],
      events: names.map((n, i) => ({ clip: n, time: clips[i].duration * 0.5, name: `${n}:half` })),
    };
  };

  const picked: Record<string, unknown> = {};
  const names = (js: readonly number[]): string[] => js.map((j) => skel.names[j]);
  const d = buildDemo();
  function buildDemo(): Demo {
    const frontCam = (spread: number, height = 0.55): Demo['camera'] => (cam) => lookAt(cam, 0.15 * spread, H * 0.75, spread * 1.05 + 2.2 * H, 0, H * height, 0);
    const orbitFor = (spread: number, height = 0.55): Demo['orbit'] => ({ yaw: 0.1, pitch: 0.15, distance: spread * 1.05 + 2.2 * H, target: [0, H * height, 0] });
    switch (demo) {
      case 'clips': {
        // The bind pose first (no graph: identity skinning), then one instance per clip.
        const shown = clipNames.slice(0, 7);
        const total = shown.length + 1, gap = footprint * 1.15;
        place(-(total - 1) * gap * 0.5, 0, 0, null);
        shown.forEach((name, i) => place((i + 1 - (total - 1) * 0.5) * gap, 0, 0, graphFor(name, { layers: [{ states: { play: name } }] })));
        picked.row = ['bind pose', ...shown];
        const spread = (total - 1) * gap * 0.5 + footprint;
        return { update() {}, camera: frontCam(spread), orbit: orbitFor(spread) };
      }
      case 'blend': {
        const gap = footprint * 1.25;
        const baseClip = pickClip('base', 0), layerClip = pickClip('layer', 1), addClip = pickClip('additive', -1);
        const upper = jointsParam(skel, params.get('upper'))?.[0] ?? guessUpperBody(skel);
        const m = place(-gap, 0, 0, graphFor('machine', machine()));
        const a = place(0, 0, 0, graphFor('additive', {
          params: { amount: 'float' },
          layers: [
            { states: { base: baseClip } },
            { name: 'additive', blend: 'additive', weight: 'amount', states: { add: { motion: { clip: addClip, reference: 'first' } } } },
          ],
        }));
        place(gap, 0, 0, graphFor('masked', {
          layers: [{ states: { base: baseClip } }, { name: 'upper', blend: 'override', mask: [skel.names[upper]], states: { over: layerClip } }],
        }));
        const next = m.inst.graph!.graph.param('next'), amount = a.inst.graph!.graph.param('amount');
        let nextAt = 1.5;
        Object.assign(picked, {
          left: `state machine over ${clipNames.slice(0, 4).join(' → ')}`,
          middle: `${baseClip} + additive ${addClip} (weight oscillating)`,
          right: `${baseClip}, upper body from '${skel.names[upper]}' playing ${layerClip}`,
        });
        return {
          update(t) {
            if (t >= nextAt) { world.trigger(m.inst, next); nextAt += 2.5; }
            world.setParam(a.inst, amount, 0.5 + 0.5 * Math.sin(t * 1.7));
          },
          camera: frontCam(gap + footprint), orbit: orbitFor(gap + footprint),
        };
      }
      case 'ik': {
        const p = place(0, 0, 0, graphFor('resting', { layers: [{ states: { play: params.get('base') ? pickClip('base', 0) : restingClip() } }] }));
        const arms = chainsParam(skel, params.get('ik')) ?? guessArms(skel);
        if (arms.length === 0) throw new Error('ik: no limb found; pass ik=upper,lower,end');
        const iks: TwoBoneIK[] = arms.map((a) => world.addTwoBoneIK(p.inst, { root: a[0], mid: a[1], end: a[2] }));
        const markers = iks.map(() => marker());
        picked.ik = arms.map(names);
        // Targets circle in front of each shoulder, partly out of reach; poles behind and below the elbows.
        const shoulder = arms.map(() => [0, 0, 0]), reach = arms.map((a) => skel.reach[a[0]]);
        let ready = false;
        return {
          update(t) {
            if (!ready) {
              world.update(0);
              arms.forEach((a, i) => jointWorld(p, a[0], shoulder[i]));
              ready = true;
            }
            for (let i = 0; i < iks.length; i++) {
              const L = reach[i], s = shoulder[i], side = Math.sign(s[0] - p.x) || (i === 0 ? 1 : -1);
              const ph = t * (1.1 + 0.3 * i) + i * 1.3;
              const tx = s[0] + side * (0.15 * L + 0.25 * L * Math.cos(ph));
              const ty = s[1] - 0.2 * L + 0.35 * L * Math.sin(ph);
              const tz = s[2] + forward[2] * (0.55 * L + 0.4 * L * Math.sin(ph * 0.7)) + forward[0] * 0.5 * L;
              iks[i].target[0] = tx; iks[i].target[1] = ty; iks[i].target[2] = tz;
              iks[i].pole[0] = s[0] + side * 0.6 * L; iks[i].pole[1] = s[1] - 0.6 * L; iks[i].pole[2] = s[2] - forward[2] * 0.8 * L;
              scene.setPosition(markers[i], tx, ty, tz);
            }
          },
          camera: (cam) => lookAt(cam, 1.3 * H, H * 0.95, 1.6 * H, 0, H * 0.6, 0.1 * H),
          orbit: { yaw: 0.7, pitch: 0.2, distance: 2.1 * H, target: [0, H * 0.6, 0.1 * H] },
        };
      }
      case 'lookat': {
        const p = place(0, 0, 0, graphFor('resting', { layers: [{ states: { play: params.get('base') ? pickClip('base', 0) : restingClip() } }] }));
        const chain = jointsParam(skel, params.get('look')) ?? guessLookChain(skel);
        const eyes = jointsParam(skel, params.get('eyes')) ?? guessEyes(skel);
        const tip = chain[chain.length - 1];
        const m = skel.restModel;
        const eyeOffset = [0, 0, 0];
        if (eyes.length > 0) {
          for (const e of eyes) for (let a = 0; a < 3; a++) eyeOffset[a] += (m[e * 12 + 3 + a * 4] - m[tip * 12 + 3 + a * 4]) / eyes.length;
        }
        const weights = chain.length === 1 ? [1] : chain.length === 2 ? [0.4, 0.6] : chain.map((_, i) => (i === chain.length - 1 ? 0.5 : i === chain.length - 2 ? 0.3 : 0.2 / (chain.length - 2)));
        const looks: LookAt[] = [world.addLookAt(p.inst, {
          chain: chain.map((joint, i) => ({ joint, weight: weights[i] })), forward, eyeOffset,
          maxYaw: (70 * Math.PI) / 180, maxPitch: (35 * Math.PI) / 180, smoothing: 6,
        })];
        for (const e of eyes) looks.push(world.addLookAt(p.inst, { chain: [{ joint: e }], forward, maxYaw: 0.45, maxPitch: 0.35, smoothing: 25 }));
        picked.look = names(chain);
        picked.eyes = names(eyes);
        const mk = marker();
        const head = [0, 0, 0];
        let ready = false;
        return {
          update(t) {
            if (!ready) { world.update(0); jointWorld(p, tip, head); ready = true; }
            // Circles the head ±110° (past the 70° yaw limit) while bobbing up and down.
            const a = 1.9 * Math.sin(t * 0.5);
            const x = head[0] + 1.2 * S * Math.sin(a), y = head[1] + 0.35 * S * Math.sin(t * 1.3);
            const z = head[2] + forward[2] * 1.2 * S * Math.cos(a);
            for (let i = 0; i < looks.length; i++) { looks[i].target[0] = x; looks[i].target[1] = y; looks[i].target[2] = z; }
            scene.setPosition(mk, x, y, z);
          },
          camera: (cam) => lookAt(cam, 0.35 * H, H * 0.85, 1.45 * H, 0, H * 0.68, 0.1 * H),
          orbit: { yaw: 0.2, pitch: 0.15, distance: 1.5 * H, target: [0, H * 0.68, 0.1 * H] },
        };
      }
      case 'springs': {
        const p = place(0, 0, 0, graphFor('resting', { layers: [{ states: { play: params.get('base') ? pickClip('base', 0) : restingClip() } }] }));
        const chains = chainsParam(skel, params.get('springs')) ?? guessSpringChains(skel);
        if (chains.length === 0) throw new Error('springs: no dangling chain found; pass springs=a,b,c');
        const look = guessLookChain(skel), upper = guessUpperBody(skel);
        const colliders = [
          { joint: look[look.length - 1], offset: [0, 0.09 * S, 0], radius: 0.11 * S },
          { joint: upper, offset: [0, 0.1 * S, 0.02 * S], radius: 0.15 * S },
        ];
        for (const joints of chains) world.addSpringChain(p.inst, { joints, stiffness: 60, damping: 4, radius: 0.015 * S, colliders });
        picked.springs = chains.map(names);
        picked.colliders = colliders.map((k) => skel.names[k.joint]);
        return {
          update(t) {
            // Sway, bob and turn so every chain swings.
            const yaw = 0.7 * Math.sin(t * 2.2), bob = 0.06 * S * Math.max(0, Math.sin(t * 3.1));
            move(p, 0.15 * S * Math.sin(t * 1.1), bob, 0, yaw);
          },
          camera: (cam) => lookAt(cam, -1.2 * H, H * 0.9, -1.3 * H, 0, H * 0.55, 0),
          orbit: { yaw: -2.4, pitch: 0.2, distance: 1.9 * H, target: [0, H * 0.55, 0] },
        };
      }
      case 'crowd': {
        const cols = Math.ceil(Math.sqrt(crowdCount * 2)), rows = Math.ceil(crowdCount / cols);
        const placed: Placed[] = [];
        const nextAt = new Float64Array(crowdCount);
        const g = graphFor('machine', machine());
        const hasNext = g.paramNames.includes('next');
        const next = hasNext ? g.param('next') : -1;
        const gap = footprint * 0.95;
        for (let i = 0; i < crowdCount; i++) {
          const cx = i % cols, cz = Math.floor(i / cols);
          const p = place((cx - (cols - 1) / 2) * gap, -cz * gap * 1.1, 0, g);
          p.inst.graph!.layers[0].phase = hash01(i * 7 + 1);
          nextAt[i] = 0.5 + 3 * hash01(i * 13 + 5);
          placed.push(p);
        }
        picked.grid = `${cols}×${rows}`;
        const target = [0, H * 0.35, -rows * gap * 0.5];
        const dist = Math.max(cols, rows) * gap * 0.55;
        return {
          update(t) {
            if (!hasNext) return;
            for (let i = 0; i < placed.length; i++) {
              if (t >= nextAt[i]) { world.trigger(placed[i].inst, next); nextAt[i] += 2 + 2 * hash01(i * 31 + Math.floor(t)); }
            }
          },
          camera: (cam) => lookAt(cam, 0, dist * 0.75 + H, dist * 0.7, target[0], target[1], target[2]),
          orbit: { yaw: 0, pitch: 0.6, distance: dist * 1.2, target },
        };
      }
      default:
        throw new Error(`unknown demo '${demo}' (clips, blend, ik, lookat, springs, crowd)`);
    }
  }

  // Visibility hook: each instance's bounding sphere against the camera frustum.
  const camera = engine.createCamera();
  const radius = 0.75 * H;
  const visibilityCheck = (cam: Camera): void => {
    const pl = cam.planes, list = world.instances;
    for (let i = 0; i < list.length; i++) {
      const w = list[i].world;
      const x = w[0], y = w[1] + 0.5 * H, z = w[2];
      let vis = true;
      for (let p = 0; p < 5 && vis; p++) if (pl[p * 4] * x + pl[p * 4 + 1] * y + pl[p * 4 + 2] * z + pl[p * 4 + 3] < -radius) vis = false;
      list[i].visible = vis;
    }
  };

  const orbit = createOrbit(d.orbit.yaw, d.orbit.pitch, d.orbit.distance);
  orbit.target.set(d.orbit.target);
  if (fixedCam && fixedCam.length === 6) {
    orbit.yaw = fixedCam[0]; orbit.pitch = fixedCam[1]; orbit.distance = fixedCam[2];
    orbit.target[0] = fixedCam[3]; orbit.target[1] = fixedCam[4]; orbit.target[2] = fixedCam[5];
  }
  if (!shot) attachOrbit(orbit, canvas);
  const resize = (): void => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
  resize();
  new ResizeObserver(resize).observe(canvas);

  const eventCounts: Record<string, number> = {};
  const info = {
    demo, source: ch.source, clips: clipsMode, clipNames, clipEncodings, playbackEncoding, fallbackCount,
    instances: world.instances.length, jointsPerInstance: skel.jointCount,
    compressMs, compression, picked, events: eventCounts,
  };
  Object.assign(engine.stats as object, { anim: world.stats, animInfo: info });
  harness.stats = engine.stats;

  const hud = document.getElementById('hud')!;
  let interacted = false;
  canvas.addEventListener('pointerdown', () => { interacted = true; });
  const update = (dt: number, time: number): void => {
    const frame = engine.clock.frame;
    let t = time, step = dt;
    if (shot) {
      const f = Math.min(frame, hold);
      t = f / 60;
      step = frame > hold ? 0 : dt;
    }
    if (fixedCam || (!shot && interacted)) applyOrbit(orbit, camera); else d.camera(camera, t);
    d.update(t, step);
    // Planes are from the previous frame's camera update: one frame of lag is fine for a hook.
    if (demo === 'crowd') visibilityCheck(camera);
    world.update(step);
    const q = world.events;
    for (let i = 0; i < q.count; i++) {
      if (q.kind[i] !== 0) continue;
      const g = world.get(q.instance[i])?.graph;
      if (!g) continue;
      const name = g.graph.eventNames[q.id[i]];
      eventCounts[name] = (eventCounts[name] ?? 0) + 1;
    }
  };
  const s = engine.stats;
  const after = (): void => {
    harness.frame = engine.clock.frame;
    // Every pipeline and shader module must exist before the first frame (ARCHITECTURE §1).
    if (s.lateCompiles > 0 && !harness.error) fail(`${s.lateCompiles} pipeline(s) or shader module(s) created after the first frame`);
    if (!harness.ready && engine.clock.frame >= warmup) harness.ready = true;
    if (showHud && engine.clock.frame % 30 === 0) {
      const a = world.stats, m = a.mean;
      const fallbacks = fallbackCount ? ` (${fallbackCount} kept as sampled)` : '';
      hud.textContent = `anim demo=${demo} · ${ch.source} · clips ${playbackEncoding}${fallbacks} · ${a.instances} instances × ${skel.jointCount} joints (${a.evaluated} evaluated, ${a.invisible} invisible, ${a.unchanged} unchanged)\n`
        + `anim cpu ${m.total.toFixed(3)} ms mean: logic ${m.logic.toFixed(3)} · sample ${m.sample.toFixed(3)} · blend ${m.blend.toFixed(3)} · hierarchy ${m.hierarchy.toFixed(3)} · procedural ${m.procedural.toFixed(3)} · output ${m.output.toFixed(3)}\n`
        + `joints written ${a.jointsWritten} · events ${JSON.stringify(eventCounts)}\n`
        + `frame ${s.frameMsP50.toFixed(2)} ms p50 · cpu ${s.cpuMean.total.toFixed(3)} ms · gpu ${s.timestampQuery ? `${s.gpuMsMean.toFixed(2)} ms` : 'n/a'} · tris ${(s.triangles / 1e6).toFixed(2)}M · draws ${s.drawCalls}`;
    }
  };
  engine.start(scene, camera, update, after);
}

main().catch((e: unknown) => fail(e instanceof Error ? `${e.message}\n${e.stack ?? ''}` : String(e)));
