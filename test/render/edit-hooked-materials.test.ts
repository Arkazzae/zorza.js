// Materials with a hook that a scene edit adds (RFC 20 rung 1 with RFC 22), on both backends' fakes: a hook the scene's
// materials already draw with and one that no material named until the edit; its parameters, textures, vertex
// attributes and instance fields; statics, spawns and setMaterial; the shadow views' state; growth, release and reuse
// of the slot; and every refusal, at the call that stages the material. A frame never compiles anything.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent, type SceneOptions } from '../../src/engine.ts';
import type { GlRenderScene } from '../../src/render/gl/scene.ts';
import type { HookDesc } from '../../src/render/hook-core.ts';
import { MATERIAL_FLOATS, REGION_HOOK } from '../../src/render/material-layout.ts';
import { EDITABLE_MATERIALS } from '../../src/render/materials.ts';
import type { RenderScene } from '../../src/render/renderer.ts';
import type { MaterialDesc, TextureDesc } from '../../src/scene-contract/content-types.ts';
import { texelTexture } from '../../src/texels/index.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { installFakeWebGpu } from './fakes.ts';

type SceneEdit = ReturnType<Scene['edit']>;

/** Moves vertices and casts: its shadow views read the time and its parameter. */
const SWAY: HookDesc = {
  name: 'sway', castShadows: true, maxDisplacement: 2, params: { k: 'f32' },
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(sin(v.time) * v.params.k, 0.0, 0.0), v.normal, v.tangent); }',
};
/** Shades only, with a parameter and a texture of its own. */
const TINT: HookDesc = {
  name: 'tint', castShadows: true, params: { amount: 'f32' }, textures: ['colour'],
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * mix(vec3f(1.0), textureSample(colour, hookSampler, s.uv).rgb, s.params.amount); return o; }',
};
/** Casts no shadow: its statics go in chunks without shadows. */
const GHOST: HookDesc = { name: 'ghost', castShadows: false, wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { return s; }' };
const LIT: HookDesc = { name: 'lit', castShadows: true, wgsl: 'fn light(s: SurfaceHookIn, l: LightHookIn) -> vec3f { return l.color * l.shadow * l.brdf * l.NoL; }' };
const BEND: HookDesc = {
  name: 'bend', castShadows: true, maxDisplacement: 1, attributes: { bend: 'f32' },
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.bend, 0.0), v.normal, v.tangent); }',
};
const HEAT: HookDesc = {
  name: 'heat', castShadows: true, instance: { heat: 'f32' },
  wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.emissive = vec3f(s.instance.heat); return o; }',
};

const quad = (name: string, material = 0, extra: object = {}) => buildMesh({
  name, positions: [-1, 0, 0, 1, 0, 0, 1, 2, 0, -1, 2, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material, ...extra,
});
const flag = quad('flag', 0, { attributes: [{ name: 'bend', size: 1, values: [0, 0, 1, 1] }] });
const pixels = (name: string): TextureDesc => ({ name, usage: 'color', image: { width: 2, height: 2, data: new Uint8Array(16).fill(200) } });
const content = (materials: MaterialDesc[] = []): SceneContent => ({
  meshes: [quad('wall'), flag], textures: [pixels('base')], materials: [{ name: 'base', colorTexture: 0 }, ...materials],
  statics: [{ mesh: 0 }, { mesh: 0, position: [4, 0, 0] }],
  lights: [{ kind: 'directional', direction: [-0.3, -1, -0.2], color: [1, 1, 1], intensity: 2, castShadows: true }],
});

interface Bench {
  readonly engine: Engine;
  readonly backend: 'webgpu' | 'webgl2';
  /** Commits `stage`'s edit and draws frames until it publishes. */
  publish(scene: Scene, stage: (e: SceneEdit) => void): Promise<void>;
  draw(scene: Scene): void;
}

for (const backend of ['webgpu', 'webgl2'] as const) {
  const on = (name: string, options: SceneOptions | undefined, run: (b: Bench, create: (c: SceneContent, o: SceneOptions) => Promise<Scene>) => Promise<void>): void => {
    test(`${backend}: ${name}`, async () => {
      const gpu = backend === 'webgpu' ? installFakeWebGpu() : null;
      const canvas = gpu?.canvas ?? new FakeCanvas(createFakeGl({ extensions: ['EXT_color_buffer_float'] }).gl, 64, 48).canvas;
      const errors: string[] = [];
      const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60, onError: (e) => errors.push(e) });
      let t = 0;
      const camera = engine.createCamera();
      const draw = (scene: Scene): void => engine.frame(scene, camera, t += 16);
      try {
        await run({
          engine, backend, draw,
          async publish(scene, stage) {
            const edit = scene.edit();
            stage(edit);
            const done = edit.commit();
            done.catch(() => {});
            for (let k = 0; k < 40 && edit.state !== 'published' && edit.state !== 'failed'; k++) {
              await new Promise((r) => setImmediate(r));
              draw(scene);
            }
            await done;
            draw(scene);
          },
        }, (c, o) => engine.createScene(c, { editable: true, mergeStatics: false, ...options, ...o } as SceneOptions));
        assert.equal(engine.stats.lateCompiles, 0, 'nothing compiled inside a frame');
        assert.equal(engine.stats.gpuErrors, 0);
        assert.deepEqual(errors, []);
        engine.destroy();
        if (gpu !== null) assert.deepEqual(gpu.misuse, []);
      } finally {
        gpu?.restore();
      }
    });
  };
  /** The hook of content material `i`, by name. */
  const hookAt = (engine: Engine, scene: Scene, i: number): string | undefined => {
    const set = scene.internal.materials, id = set.hookOf![scene.internal.materialSlot![i]];
    void engine;
    return [...(scene.internal.editHooks!.byName.values())].find((h) => h.id === id)?.name;
  };
  /** The first float of content material `i`'s hook block. */
  const param = (scene: Scene, i: number): number => {
    const set = scene.internal.materials;
    return set.data[(REGION_HOOK * set.count + scene.internal.materialSlot![i]) * MATERIAL_FLOATS];
  };
  const shadowsOf = (scene: Scene) => (scene.internal as RenderScene | GlRenderScene).shadows;

  const WORN: HookDesc = {
    name: 'worn', textures: ['wear', 'rust'], textureTypes: { wear: '2d-array', rust: '3d' },
    wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.base = s.base * textureSample(wear, hookSampler, s.uv, 0).r * textureSample(rust, hookSampler, s.world).r; return o; }',
  };
  const typed = (): SceneContent => ({
    ...content(),
    textures: [
      pixels('base'),
      texelTexture({ name: 'wear', dimension: '2d-array', width: 2, height: 2, depth: 3, format: 'r8unorm', data: new Uint8Array(12) }),
      texelTexture({ name: 'rust', dimension: '3d', width: 2, height: 2, depth: 2, format: 'r8unorm', data: new Uint8Array(8) }),
    ],
  });

  on('an edit adds a material whose hook samples an array and a volume of the scene', undefined, async ({ engine, publish, draw }, create) => {
    const scene = await create(typed(), { hooks: [WORN] });
    draw(scene);
    let worn = -1;
    await publish(scene, (e) => {
      // Refused as createScene refuses them, when the material is staged.
      const add = (hookTextures: Record<string, number>, extra: object = {}) => () => e.addMaterials([{ name: 'bad', hook: 'worn', hookTextures, ...extra }]);
      assert.throws(add({ wear: 1 }), /hook 'worn' samples rust as a 3d texture, and hookTextures gives none/);
      assert.throws(add({ wear: 2, rust: 2 }), /samples wear as a 2d-array texture, and hookTextures gives a 3d one/);
      assert.throws(add({ wear: 1, rust: 0 }), /samples rust as a 3d texture, and hookTextures gives a 2d one/);
      assert.throws(add({ wear: 1, rust: 2 }, { colorTexture: 1 }), /colorTexture is texture 1/);
      worn = e.addMaterials([{ name: 'worn', hook: 'worn', hookTextures: { wear: 1, rust: 2 } }], { group: 1 });
      e.addStatics([{ mesh: 0, position: [0, 0, 4], materials: [worn], group: 1 }]);
    });
    assert.equal(hookAt(engine, scene, worn), 'worn');
    await publish(scene, (e) => { e.releaseGroup(1); });
    assert.equal(scene.internal.materialSlot![worn], -1);
  });

  on('an edit adds the first static blend caster and releases its material slot', undefined, async ({ publish, draw }, create) => {
    const scene = await create({ ...content(), statics: [] }, { hooks: [{ name: 'thin', wgsl: GHOST.wgsl, shadowOpacity: 0.5 }] });
    const shadows = shadowsOf(scene);
    draw(scene);
    assert.ok(!shadows.thin);
    await publish(scene, (e) => {
      const sheet = e.addMaterials([{ name: 'sheet', hook: 'thin', alphaMode: 'blend' }], { group: 1 });
      e.addStatics([{ mesh: 0, materials: [sheet], group: 1 }]);
    });
    assert.ok(shadows.dynCount.includes(1));
    await publish(scene, (e) => { e.releaseGroup(1); });
    assert.ok(!shadows.thin);
    assert.ok(shadows.dynCount.every(n => n === 0));
    await publish(scene, (e) => {
      const clear = e.addMaterials([{ name: 'clear', alphaMode: 'blend' }]);
      e.addStatics([{ mesh: 0, materials: [clear] }]);
    });
    assert.ok(shadows.dynCount.every(n => n === 0));
  });

  on('an edit adds materials with hooks no material of the scene named, and releases them', undefined, async ({ engine, publish, draw }, create) => {
    const scene = await create(content(), { hooks: [SWAY, TINT] });
    draw(scene);
    assert.equal(shadowsOf(scene).animated, false, 'no caster moves yet');
    assert.equal(shadowsOf(scene).cacheEnabled, true);
    let sway = -1, tint = -1, mesh = -1;
    const level = (e: SceneEdit): void => {
      const colour = e.addTextures([pixels('colour')], { group: 1 });
      sway = e.addMaterials([{ name: 'sway', hook: 'sway', hookParams: { k: 0.5 }, colorTexture: 0 }], { group: 1 });
      tint = e.addMaterials([{ name: 'tint', hook: 'tint', hookParams: { amount: 0.75 }, hookTextures: { colour } }], { group: 1 });
      mesh = e.addMeshes([quad('banner', sway)], { group: 1 });
      e.addStatics([{ mesh, position: [0, 0, 4], group: 1 }, { mesh: 0, position: [0, 0, 8], materials: [tint], group: 1 }]);
    };
    await publish(scene, level);
    assert.equal(hookAt(engine, scene, sway), 'sway');
    assert.equal(hookAt(engine, scene, tint), 'tint');
    assert.equal(param(scene, sway), 0.5);
    assert.equal(param(scene, tint), 0.75);
    // The first caster a vertex hook moves: the shadow views are drawn each frame, as createScene sets them.
    assert.equal(shadowsOf(scene).animated, true);
    assert.equal(shadowsOf(scene).cacheEnabled, false);
    assert.equal(shadowsOf(scene).materialStride, scene.internal.materials.count);
    assert.equal(scene.internal.materials.hasVertexHooks, true);
    // Spawned with, and given to, an instance; its parameters written through Material.params, which others do not see.
    const spawned = scene.add(mesh, { position: [2, 0, 0] }), plain = scene.add(0, { position: [-2, 0, 0] });
    plain.material = sway;
    draw(scene);
    scene.materials[sway].params.k = 1.5;
    assert.equal(param(scene, sway), 1.5);
    assert.equal(param(scene, tint), 0.75);
    draw(scene);
    spawned.remove();
    plain.material = 0;
    draw(scene);
    // The level goes: nothing moves casters any more, and the shadow views are cached again.
    await publish(scene, (e) => { e.releaseGroup(1); });
    assert.equal(scene.internal.materialSlot![sway], -1);
    assert.equal(shadowsOf(scene).animated, false);
    assert.equal(shadowsOf(scene).cacheEnabled, true);
    assert.equal(scene.internal.materials.hasVertexHooks, false);
    // The same level again and again: the slots, texture sets and pipeline numbers it gave back are taken again.
    const before = { slots: scene.internal.materials.count, groups: scene.internal.materials.bindGroups.length, custom: scene.internal.dynamic.features!.customNext };
    for (let k = 0; k < 4; k++) {
      await publish(scene, level);
      await publish(scene, (e) => { e.releaseGroup(1); });
    }
    assert.deepEqual({ slots: scene.internal.materials.count, groups: scene.internal.materials.bindGroups.length, custom: scene.internal.dynamic.features!.customNext }, before);
  });

  on('a new material takes a hook the scene draws with, its parameters and textures its own', undefined, async ({ engine, publish, draw }, create) => {
    const scene = await create(content([{ name: 'first', hook: 'tint', hookParams: { amount: 0.25 }, hookTextures: { colour: 0 } }]), { hooks: [TINT] });
    draw(scene);
    let second = -1, third = -1;
    await publish(scene, (e) => {
      const colour = e.addTextures([pixels('colour')]);
      second = e.addMaterials([{ name: 'second', hook: 'tint', hookParams: { amount: 0.5 }, hookTextures: { colour } }]);
      // The first one's textures: the same texture set.
      third = e.addMaterials([{ name: 'third', hook: 'tint', hookTextures: { colour: 0 } }]);
      e.addStatics([{ mesh: 0, position: [8, 0, 0], materials: [second] }, { mesh: 0, position: [12, 0, 0], materials: [third] }]);
    });
    const set = scene.internal.materials, slot = scene.internal.materialSlot!;
    assert.deepEqual([param(scene, 1), param(scene, second), param(scene, third)], [0.25, 0.5, 0]);
    assert.equal(hookAt(engine, scene, second), 'tint');
    assert.equal(set.bindGroupOf[slot[third]], set.bindGroupOf[1]);
    assert.notEqual(set.bindGroupOf[slot[second]], set.bindGroupOf[1]);
    // A plain material in the slot of a released hooked one has no hook, no parameter and no value left there.
    await publish(scene, (e) => { e.removeStatics(0); });
    let plain = -1;
    await publish(scene, (e) => { e.release({ materials: [second] }); });
    await publish(scene, (e) => { plain = e.addMaterials([{ name: 'plain' }]); });
    assert.equal(hookAt(engine, scene, plain), undefined);
    assert.equal(param(scene, plain), 0);
    assert.throws(() => { (scene.materials[plain].params as { amount?: number }).amount = 1; });
    scene.add(0, { materials: [plain] });
    draw(scene);
  });

  on('a set grown by hooked materials keeps every parameter at its new stride', undefined, async ({ publish, draw }, create) => {
    const scene = await create(content([{ name: 'first', hook: 'sway', hookParams: { k: 0.25 } }]), { hooks: [SWAY] });
    draw(scene);
    let first = -1;
    await publish(scene, (e) => {
      first = e.addMaterials(Array.from({ length: EDITABLE_MATERIALS + 6 }, (_, k) => ({ name: `m${k}`, hook: 'sway', hookParams: { k: k + 1 } })));
      e.addStatics([{ mesh: 0, position: [8, 0, 0], materials: [first + EDITABLE_MATERIALS + 5] }]);
    });
    assert.ok(scene.internal.materials.count > EDITABLE_MATERIALS);
    assert.equal(param(scene, 1), 0.25);
    assert.equal(param(scene, first), 1);
    assert.equal(param(scene, first + EDITABLE_MATERIALS + 5), EDITABLE_MATERIALS + 6);
    assert.equal(shadowsOf(scene).materialStride, scene.internal.materials.count);
    scene.materials[first + 3].params.k = 0.5;
    assert.equal(param(scene, first + 3), 0.5);
    draw(scene);
  });

  on('a hook that reads vertex attributes, first named by an edit, draws the build meshes that have them', undefined, async ({ engine, publish, draw }, create) => {
    const scene = await create(content(), { hooks: [BEND] });
    draw(scene);
    let bend = -1;
    await publish(scene, (e) => {
      bend = e.addMaterials([{ name: 'bend', hook: 'bend' }]);
      e.addStatics([{ mesh: 1, position: [8, 0, 0], materials: [bend] }]);
    });
    assert.equal(hookAt(engine, scene, bend), 'bend');
    scene.add(1, { materials: [bend] });
    draw(scene);
    // The wall has no such attribute: refused where the material is put on it, as createScene and spawn refuse it.
    assert.throws(() => scene.add(0, { materials: [bend] }), /has a hook that reads vertex attributes mesh 0 \(wall\) does not have/);
    await assert.rejects(publish(scene, (e) => { e.addStatics([{ mesh: 0, position: [12, 0, 0], materials: [bend] }]); }),
      new RegExp(`static 3: material ${bend} \\(bend\\): hook 'bend' reads vertex attribute bend \\(f32\\), which mesh wall does not have`));
    await assert.rejects(publish(scene, (e) => { e.addMeshes([quad('bare', bend)]); }),
      new RegExp(`mesh \\d+ \\(bare\\): material ${bend} \\(bend\\): hook 'bend' reads vertex attribute bend`));
    draw(scene);
  });

  on('a hook that reads instance fields, first named by an edit', undefined, async ({ publish, draw }, create) => {
    const scene = await create(content(), { hooks: [HEAT], instanceFields: { heat: 'f32' } });
    draw(scene);
    let heat = -1;
    await publish(scene, (e) => {
      heat = e.addMaterials([{ name: 'heat', hook: 'heat' }]);
      e.addStatics([{ mesh: 0, position: [8, 0, 0], materials: [heat], fields: { heat: 2 } }]);
    });
    scene.add(0, { materials: [heat], params: { heat: 1 } });
    draw(scene);
  });

  on('a mesh a hook cannot draw is refused at the commit, not at the publish point', undefined, async ({ publish, draw }, create) => {
    const second = quad('second', 0, { uvs1: [0, 1, 1, 1, 1, 0, 0, 0] });
    const scene = await create({ ...content(), meshes: [quad('wall'), { ...second, secondaryUv: new Uint8Array(4 * 8) }] }, { hooks: [TINT] });
    draw(scene);
    await assert.rejects(publish(scene, (e) => {
      const texture = e.addTextures([{ name: 'o', usage: 'orm', image: { width: 1, height: 1, data: new Uint8Array(4) } }]);
      // A hooked material that reads the set itself: one that does not draws the mesh without it.
      const tint = e.addMaterials([{ name: 'tint', hook: 'tint', ormTexture: texture, secondaryUv: ['orm'] }]);
      e.addStatics([{ mesh: 1, position: [8, 0, 0], materials: [tint] }]);
    }), /static 2: material 1 \(tint\) has a hook, which cannot draw a mesh with a secondary UV set yet/);
    draw(scene);
  });

  on('hooked materials and KHR lobes in one edit keep their own parameter blocks, also in each other\'s slots', undefined, async ({ publish, draw }, create) => {
    const cloth: MaterialDesc = { name: 'cloth', sheen: { color: [1, 0.5, 0.25], roughness: 0.5 } };
    const scene = await create(content([cloth]), { hooks: [SWAY] });
    draw(scene);
    const set = scene.internal.materials, slot = (i: number): number => scene.internal.materialSlot![i];
    const blockOf = (i: number, region: number): number[] => {
      const at = (region * set.count + slot(i)) * MATERIAL_FLOATS;
      return [...set.data.subarray(at, at + MATERIAL_FLOATS)];
    };
    const regions = set.data.length / (MATERIAL_FLOATS * set.count), empty = new Array<number>(MATERIAL_FLOATS).fill(0);
    assert.ok(regions > REGION_HOOK + 1, 'the lobes\' regions follow the hook\'s');
    const lobes = (i: number): number[][] => Array.from({ length: regions - REGION_HOOK - 1 }, (_, k) => blockOf(i, REGION_HOOK + 1 + k));
    let hooked = -1, lobed = -1;
    const place = (e: SceneEdit): void => {
      e.addStatics([{ mesh: 0, position: [0, 0, 4], materials: [hooked], group: 1 }, { mesh: 0, position: [0, 0, 8], materials: [lobed], group: 1 }]);
    };
    const check = (k: number): void => {
      assert.equal(param(scene, hooked), k);
      assert.deepEqual(lobes(hooked), lobes(hooked).map(() => empty), 'a hooked material has no lobe');
      assert.deepEqual(blockOf(lobed, REGION_HOOK), empty, 'a lobe material has no hook parameter');
      assert.deepEqual(lobes(lobed), lobes(1), 'its lobe is the build\'s');
      assert.equal(set.features2Of[slot(hooked)], 0);
      assert.equal(set.features2Of[slot(lobed)], set.features2Of[1]);
      assert.deepEqual([set.hookOf![slot(lobed)], set.hookParamsOf![slot(lobed)].length], [0, 0]);
    };
    await publish(scene, (e) => {
      hooked = e.addMaterials([{ name: 'sway', hook: 'sway', hookParams: { k: 0.5 } }], { group: 1 });
      lobed = e.addMaterials([{ ...cloth, name: 'velvet' }], { group: 1 });
      place(e);
    });
    check(0.5);
    const were = [slot(hooked), slot(lobed)];
    await publish(scene, (e) => { e.releaseGroup(1); });
    await publish(scene, (e) => {
      lobed = e.addMaterials([{ ...cloth, name: 'velvet' }], { group: 1 });
      hooked = e.addMaterials([{ name: 'sway', hook: 'sway', hookParams: { k: 0.25 } }], { group: 1 });
      place(e);
    });
    assert.deepEqual([slot(lobed), slot(hooked)], were, 'each has the other\'s slot');
    check(0.25);
  });

  on('one edit adds a hooked material and the first lobe of the scene', undefined, async ({ publish, draw }, create) => {
    const scene = await create(content(), { hooks: [SWAY] });
    draw(scene);
    await publish(scene, (e) => { e.addMaterials([{ name: 'sway', hook: 'sway' }, { name: 'cloth', sheen: { color: [1, 1, 1], roughness: 0.5 } }]); });
    draw(scene);
    assert.deepEqual(scene.internal.materials.names.slice(1, 3), ['sway', 'cloth']);
  });

  on('what a hooked material cannot be is refused at the call that stages it, with createScene\'s message', undefined, async ({ engine, draw }, create) => {
    const glow: HookDesc = { name: 'glow', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.ambient = vec3f(1.0); return o; }' };
    const hooks = [SWAY, TINT, LIT, HEAT, glow];
    const scene = await create(content(), { hooks });
    draw(scene);
    const edit = scene.edit();
    const cases: [MaterialDesc, RegExp][] = [
      [{ name: 'm', hook: 'wind' }, /material 1 \(m\): hook 'wind' is not one of the scene's hooks \(SceneOptions\.hooks\)/],
      [{ name: 'm', hook: 'sway', glass: { transmission: 1 } }, /material 1 \(m\): hook 'sway': a glass material cannot take a hook yet/],
      [{ name: 'm', hook: 'glow', unlit: true }, /material 1 \(m\): hook 'glow' writes ambient or reflection light/],
      [{ name: 'm', hook: 'sway', hookParams: { speed: 1 } }, /material 1 \(m\): hookParams: 'speed' is not a parameter of hook 'sway' \(k\)/],
      [{ name: 'm', hook: 'sway', hookParams: { k: [1, 2] } }, /material 1 \(m\): hookParams: k is a f32, which takes a number/],
      [{ name: 'm', hook: 'sway', hookTextures: { colour: 0 } }, /material 1 \(m\): hookTextures: 'colour' is not a texture of hook 'sway'/],
      [{ name: 'm', hook: 'tint', hookTextures: { colour: 7 } }, /7/],
      [{ name: 'm', hookParams: { k: 1 } }, /material 1 \(m\): hookParams needs a hook/],
      [{ name: 'm', hook: 'heat' }, /hook heat reads instance fields \(heat: f32\), but the scene declares none/],
      [{ name: 'm', shader: 'program' }, /material 1 \(m\): a material an edit adds cannot name a shader definition yet/],
    ];
    for (const [desc, message] of cases) {
      assert.throws(() => edit.addMaterials([desc]), message, JSON.stringify(desc));
      if (desc.shader === undefined && !/^\/7/.test(String(message))) {
        await assert.rejects(engine.createScene(content([desc]), { hooks }), message, `createScene: ${JSON.stringify(desc)}`);
      }
    }
    assert.equal(edit.addMaterials([{ name: 'fine', hook: 'sway' }]), 1, 'each refusal left the edit as it was');
    edit.abort();
    draw(scene);
  });
}

test('webgpu: a static with a hook that casts no shadow, first named by an edit, goes in a chunk without shadows', async () => {
  const fake = installFakeWebGpu();
  try {
    const engine = await createEngine(fake.canvas, { tier: 'medium' });
    const scene = await engine.createScene(content(), { editable: true, hooks: [GHOST] });
    const gpu = scene.internal, camera = engine.createCamera();
    engine.frame(scene, camera, 16);
    const edit = scene.edit();
    const ghost = edit.addMaterials([{ name: 'ghost', hook: 'ghost' }]);
    edit.addStatics([{ mesh: 0, position: [1, 0, 0], materials: [ghost] }]);
    const done = edit.commit();
    for (let k = 0; k < 20 && edit.state !== 'published'; k++) { await new Promise((r) => setImmediate(r)); engine.frame(scene, camera, 32 + k * 16); }
    await done;
    const chunks = gpu.edits!.statics.chunks;
    assert.equal(gpu.world.chunkCasts[chunks.chunkOf[2]], 0);
    assert.equal(gpu.world.chunkCasts[chunks.chunkOf[0]], 1);
    engine.destroy();
    assert.deepEqual(fake.misuse, []);
  } finally {
    fake.restore();
  }
});
