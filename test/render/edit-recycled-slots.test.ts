// Scene edits (RFC 22): what a removed instance's slot still holds must not reach a later mesh. A spawn keeps a free
// slot's draw items when their mesh index and material slots are the same numbers, and an edit hands released numbers
// out again: the items then hold the released material's texture group, variant and keys, whose textures are destroyed.
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { createEngine, type Engine, type Scene, type SceneContent } from '../../src/engine.ts';
import { I_POS_SCALE, INSTANCE_FLOATS } from '../../src/render/instance-layout.ts';
import type { SceneEdit } from '../../src/scene/edits.ts';
import type { MeshDesc, TextureDesc } from '../../src/scene-contract/content-types.ts';
import { createFakeGl, FakeCanvas } from '../gpu/fake-gl.ts';
import { holdEditTimer } from '../support/edit-timer.ts';
import { installFakeWebGpu } from './fakes.ts';
import { until } from '../support/until.ts';

beforeEach(holdEditTimer);

const quad = (name: string, material: number): MeshDesc => buildMesh({
  name, positions: [-1, -1, 0, 1, -1, 0, 1, 1, 0, -1, 1, 0], uvs: [0, 1, 1, 1, 1, 0, 0, 0], indices: [0, 1, 2, 0, 2, 3], material,
});
const crate: TextureDesc = { name: 'crate', usage: 'color', image: { width: 4, height: 4, data: new Uint8Array(64).fill(200) } };
const content: SceneContent = {
  meshes: [quad('wall', 0), quad('box', 0)], materials: [{ name: 'grey' }], statics: [{ mesh: 0 }],
  lights: [{ kind: 'directional', direction: [0.2, -1, -0.3], intensity: 2 }],
};

async function settle(): Promise<void> {
  for (let k = 0; k < 4; k++) await new Promise((r) => setImmediate(r));
}

interface Rig {
  engine: Engine;
  scene: Scene;
  frame(): Promise<void>;
  commit(stage: (e: SceneEdit) => void): Promise<void>;
  /** What the browser would refuse, so far. */
  misuse(): string[];
  close(): void;
}

async function rig(backend: 'webgpu' | 'webgl2', loaded: SceneContent = content): Promise<Rig> {
  const fake = backend === 'webgpu' ? installFakeWebGpu() : null;
  const gl = fake === null ? createFakeGl({ extensions: ['EXT_color_buffer_float', 'OES_texture_float_linear'] }) : null;
  const canvas = fake !== null ? fake.canvas : new FakeCanvas(gl!.gl, 256, 128) as unknown as HTMLCanvasElement;
  const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
  const camera = engine.createCamera();
  const scene = await engine.createScene(loaded, { editable: true });
  let time = 0;
  const frame = async (): Promise<void> => { engine.frame(scene, camera, time += 16); await settle(); };
  return {
    engine, scene, frame,
    commit: async (stage) => {
      const edit = scene.edit();
      stage(edit);
      let done = false;
      const published = edit.commit().finally(() => { done = true; });
      published.catch(() => {});
      await until(() => done, frame);
      await published;
    },
    misuse: () => (fake !== null ? fake.misuse : gl!.misuse),
    close: () => { engine.destroy(); fake?.restore(); },
  };
}

const CASES = [
  ['an instance removed a frame before the release', 'instance', true],
  ['an instance removed with the release', 'instance', false],
  ['a static released with its group', 'static', false],
] as const;

for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const [name, placed, wait] of CASES) {
    test(`${backend}: ${name} leaves no draw items for a later mesh of the same index and material slot`, async () => {
      const r = await rig(backend);
      try {
        await r.frame();
        // Zone 1: a textured, masked crate.
        let mesh = 0;
        await r.commit((e) => {
          const texture = e.addTextures([crate], { group: 1 });
          const material = e.addMaterials([{ name: 'crate', colorTexture: texture, alphaMode: 'mask' }], { group: 1 });
          mesh = e.addMeshes([quad('crate', material)], { group: 1 });
          if (placed === 'static') e.addStatics([{ mesh, position: [1, 0, 0], group: 1 }]);
        });
        const instance = placed === 'instance' ? r.scene.add(mesh, { position: [1, 0, 0] }) : null;
        await r.frame();
        instance?.remove();
        if (wait) await r.frame();
        await r.commit((e) => e.releaseGroup(1));
        await r.frame();
        // Zone 2: an untextured, opaque barrel in the freed mesh index and material slot.
        await r.commit((e) => {
          const material = e.addMaterials([{ name: 'barrel' }], { group: 2 });
          mesh = e.addMeshes([quad('barrel', material)], { group: 2 });
          if (placed === 'static') e.addStatics([{ mesh, position: [1, 0, 0], group: 2 }]);
        });
        if (placed === 'instance') r.scene.add(mesh, { position: [1, 0, 0] });
        await r.frame();
        await r.frame();
        assert.deepEqual(r.misuse(), []);
      } finally {
        r.close();
      }
    });
  }
}

/** A square of the given width from (0, 0): a mesh that a replacement makes wider. */
const door = (width: number): MeshDesc => buildMesh({
  name: 'door', positions: [0, 0, 0, width, 0, 0, width, width, 0, 0, width, 0], indices: [0, 1, 2, 0, 2, 3], material: 1,
});

// WebGPU draws an edit's glass statics as instances, WebGL 2 every static an edit adds.
const panes: SceneContent = {
  meshes: [quad('wall', 0), door(1)], materials: [{ name: 'grey' }, { name: 'pane', glass: { transmission: 0.9, thickness: 0.1 } }], statics: [{ mesh: 0 }],
};
for (const backend of ['webgpu', 'webgl2'] as const) {
  for (const placed of ['static', 'instance'] as const) {
    test(`${backend}: a static placed with a mesh the same edit replaces keeps no record of the ${placed} that was taken away`, async () => {
      const r = await rig(backend, panes);
      try {
        await r.frame();
        if (placed === 'static') {
          await r.commit((e) => e.addStatics([{ mesh: 1, group: 1 }]));
          await r.frame();
          await r.commit((e) => e.removeStatics(1));
        } else {
          const instance = r.scene.add(1, {});
          await r.frame();
          instance.remove();
        }
        await r.frame();
        await r.frame();
        await r.commit((e) => {
          e.replaceMesh(1, door(3));
          e.addStatics([{ mesh: 1, group: 2 }]);
        });
        await r.frame();
        const { dynamic: set, meshArena } = r.scene.internal as unknown as {
          dynamic: { count: number; handles: Int32Array; mesh: Int32Array; firstItem: Uint32Array; records: Float32Array }; meshArena?: number[];
        };
        const widths: number[] = [];
        for (let slot = 1; slot < set.count; slot++) if (set.handles[slot] !== 0 && set.mesh[slot] === (meshArena?.[1] ?? 1)) widths.push(set.records[set.firstItem[slot] * INSTANCE_FLOATS + I_POS_SCALE]);
        assert.deepEqual(widths, [3]);
        assert.deepEqual(r.misuse(), []);
      } finally {
        r.close();
      }
    });
  }
}
