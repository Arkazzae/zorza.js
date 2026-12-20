import { glbFromGltf } from '../../src/pack/index.ts';

// Keep the source indices of the two-scene door fixture in test/pack/authored-fixture.ts.
// The first camera and the point light now inherit the hinge translation. The right panel also hides the light.
export function doorGlb(): Promise<Uint8Array> {
  const vertices = new Float32Array([
    0, 0, 0, 1, 0, 0, 0, 1, 0,
    0, 0, 1, 0, 0, 1, 0, 0, 1,
  ]);
  const source = {
    asset: { version: '2.0', extras: { name: 'door' } },
    buffers: [{ uri: 'panel.bin', byteLength: vertices.byteLength }],
    bufferViews: [{ buffer: 0, byteLength: 36 }, { buffer: 0, byteOffset: 36, byteLength: 36 }],
    accessors: [
      { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, 0, 0], max: [1, 1, 0] },
      { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 }, material: 0 }] }],
    // An unlit surface keeps the left panel unchanged when the right panel's light turns on.
    materials: [{ extensions: { KHR_materials_unlit: {} }, pbrMetallicRoughness: { baseColorFactor: [1, 0.32, 0.065, 1] } }],
    extensionsUsed: ['KHR_node_visibility', 'KHR_lights_punctual', 'KHR_materials_unlit'],
    extensions: { KHR_lights_punctual: { lights: [
      { name: 'Bulb', type: 'point', intensity: 12, range: 6 },
      { name: 'Beam', type: 'spot', spot: { innerConeAngle: 0.1, outerConeAngle: 0.5 } },
    ] } },
    cameras: [
      { type: 'perspective', perspective: { yfov: 0.45, znear: 0.3, zfar: 40 } },
      { type: 'orthographic', orthographic: { xmag: 3, ymag: 2, znear: 0.1, zfar: 22 } },
    ],
    nodes: [
      { name: 'Panel', mesh: 0, translation: [1, 0, 0] },
      { name: 'Panel', mesh: 0, translation: [4, 0, 0] },
      { name: 'Hidden', children: [1, 5], extensions: { KHR_node_visibility: { visible: false } } },
      { name: 'Hinge', translation: [2, 0, 0], children: [0, 2, 4], extras: { tag: 'entry-door', internal: 42 } },
      { name: 'Lens', camera: 0, translation: [3, 0.5, 8] },
      { name: 'Lamp', translation: [1, 3, 2], extensions: { KHR_lights_punctual: { light: 0 } } },
      { name: 'Spare', mesh: 0, translation: [40, 0, 0] },
      { name: 'Plan', camera: 1, translation: [40.5, 0.5, 5] },
      { name: 'Second lens', camera: 0, translation: [9, 0, 5] },
      { name: 'Spot', extensions: { KHR_lights_punctual: { light: 1 } } },
    ],
    scene: 1,
    scenes: [
      { name: 'Store', nodes: [6, 7, 9], extras: { tag: 'stock' } },
      { name: 'Door', nodes: [3, 8], extras: { tag: 'entrance' } },
    ],
  };
  return glbFromGltf(JSON.stringify(source), { resolve(uri) {
    if (uri !== 'panel.bin') throw new Error(`Unexpected fixture URI ${uri}`);
    return new Uint8Array(vertices.buffer);
  } });
}
