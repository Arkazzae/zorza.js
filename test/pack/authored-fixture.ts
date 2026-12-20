import { GltfBuilder } from './fixtures.ts';

/** Source node indices deliberately differ from traversal order. The default scene is the second one. */
export function authoredFixture(): GltfBuilder {
  const g = new GltfBuilder();
  const mesh = g.mesh({
    name: 'Leaf',
    primitives: [{
      attributes: {
        POSITION: g.accessor([0, 0, 0, 1, 0, 0, 0, 1, 0], 'VEC3', { minMax: true }),
        NORMAL: g.accessor([0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3'),
      },
      indices: g.accessor([0, 1, 2], 'SCALAR', { componentType: 5123 }),
    }],
  });
  const panel = g.node({ name: 'Panel', mesh, translation: [1, 0, 0] });
  const twin = g.node({ name: 'Panel', mesh, translation: [4, 0, 0] });
  const hidden = g.node({ name: 'Hidden', children: [twin], extensions: { KHR_node_visibility: { visible: false } } });
  const hinge = g.node({ name: 'Hinge', translation: [2, 0, 0], extras: { tag: 'entry-door', internal: 42 }, children: [panel, hidden] });
  const camera = g.node({ name: 'Lens', camera: 0, translation: [0, 0, 5] });
  const light = g.node({ name: 'Lamp', translation: [1, 3, 2], extensions: { KHR_lights_punctual: { light: 0 } } });
  const spare = g.node({ name: 'Spare', mesh, translation: [40, 0, 0] });
  const plan = g.node({ name: 'Plan', camera: 1, translation: [0, 3, 1] });
  const second = g.node({ name: 'Second lens', camera: 0, translation: [9, 0, 5] });
  const spot = g.node({ name: 'Spot', extensions: { KHR_lights_punctual: { light: 1 } } });
  g.json.scenes = [
    { name: 'Store', nodes: [spare, plan, spot], extras: { tag: 'stock' } },
    { name: 'Door', nodes: [hinge, camera, light, second], extras: { tag: 'entrance' } },
  ];
  g.json.scene = 1;
  g.json.cameras = [
    { name: 'Entrance', type: 'perspective', perspective: { yfov: 0.7, znear: 0.3, zfar: 40 } },
    { name: 'Floor plan', type: 'orthographic', orthographic: { xmag: 3, ymag: 2, znear: 0.1, zfar: 22 } },
  ];
  g.json.extensions = { KHR_lights_punctual: { lights: [
    { name: 'Bulb', type: 'point', intensity: 12, range: 6 },
    { name: 'Beam', type: 'spot', color: [0.2, 0.3, 0.8], spot: { innerConeAngle: 0.1, outerConeAngle: 0.5 } },
  ] } };
  g.json.extensionsUsed = ['KHR_lights_punctual', 'KHR_node_visibility'];
  return g;
}
