// The GLB of the check, made in the page: five quads side by side, a point light, a camera and one animation of pointer
// channels. The AVIF files are libavif's (avifenc -l) of 16 x 8 images, so their colours are exact: opaque is
// (200,100,50) left and (20,40,220) right; alpha is (40,200,120) left and clear right.
import { glbFromGltf } from '../../src/pack/index.ts';

const avif = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const OPAQUE = avif(
  'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAADrbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAA' +
  'AAAAAAAOcGl0bQAAAAAAAQAAAB5pbG9jAAAAAEQAAAEAAQAAAAEAAAETAAAALgAAAChpaW5mAAAAAAABAAAAGmluZmUCAAAAAAEA' +
  'AGF2MDFDb2xvcgAAAABqaXBycAAAAEtpcGNvAAAAFGlzcGUAAAAAAAAAEAAAAAgAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBIAAA' +
  'AAAAE2NvbHJuY2x4AAEAAgAAgAAAABdpcG1hAAAAAAAAAAEAAQQBAoMEAAAANm1kYXQSAAoIOAy/sICBAEgyIBAAALb8Mos5abcp' +
  'CZRihktbadcZBwEgJb0yTERLEIFO');
const ALPHA = avif(
  'AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAGGbWV0YQAAAAAAAAAhaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAA' +
  'AAAAAAAOcGl0bQAAAAAAAQAAACxpbG9jAAAAAEQAAAIAAQAAAAEAAAHGAAAAIQACAAAAAQAAAa4AAAAYAAAAQmlpbmYAAAAAAAIA' +
  'AAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAABppbmZlAgAAAAACAABhdjAxQWxwaGEAAAAAGmlyZWYAAAAAAAAADmF1eGwAAgAB' +
  'AAEAAADDaXBycAAAAJ1pcGNvAAAAFGlzcGUAAAAAAAAAEAAAAAgAAAAQcGl4aQAAAAADCAgIAAAADGF2MUOBIAAAAAAAE2NvbHJu' +
  'Y2x4AAEAAgAAgAAAAA5waXhpAAAAAAEIAAAADGF2MUOBABwAAAAAOGF1eEMAAAAAdXJuOm1wZWc6bXBlZ0I6Y2ljcDpzeXN0ZW1z' +
  'OmF1eGlsaWFyeTphbHBoYQAAAAAeaXBtYQAAAAAAAAACAAEEAQKDBAACBAEFhgcAAABBbWRhdBIACgUYDL+wqDINEAC2/xt5fYGK' +
  'PsLYNRIACgg4DL+wgIEASDITEAAAtvwyGS18sMqwMneKJEoFvQ==');

export function showGlb(): Promise<Uint8Array> {
  const views: { buffer: number; byteOffset: number; byteLength: number }[] = [];
  const accessors: object[] = [];
  const chunks: number[] = [];
  const bytes = (data: Uint8Array): number => {
    while (chunks.length % 4) chunks.push(0);
    views.push({ buffer: 0, byteOffset: chunks.length, byteLength: data.length });
    for (const b of data) chunks.push(b);
    return views.length - 1;
  };
  const accessor = (data: Float32Array | Uint16Array | Uint8Array, componentType: number, type: string, size: number, extra = {}): number =>
    accessors.push({ bufferView: bytes(new Uint8Array(data.buffer)), componentType, type, count: data.length / size, ...extra }) - 1;
  const floats = (values: number[], type = 'SCALAR', size = 1, extra = {}): number => accessor(new Float32Array(values), 5126, type, size, extra);
  const position = floats([-0.8, -0.8, 0, 0.8, -0.8, 0, 0.8, 0.8, 0, -0.8, 0.8, 0], 'VEC3', 3, { min: [-0.8, -0.8, 0], max: [0.8, 0.8, 0] });
  const normal = floats([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1], 'VEC3', 3);
  const uv = floats([0, 1, 1, 1, 1, 0, 0, 0], 'VEC2', 2);
  const indices = accessor(new Uint16Array([0, 1, 2, 0, 2, 3]), 5123, 'SCALAR', 1);
  const mesh = (material: number) => ({ primitives: [{ attributes: { POSITION: position, NORMAL: normal, TEXCOORD_0: uv }, indices, material }] });
  const images = [OPAQUE, ALPHA].map((data) => ({ bufferView: bytes(data), mimeType: 'image/avif' }));
  const unlit = { KHR_materials_unlit: {} };
  const materials = [
    { name: 'paint', extensions: unlit, pbrMetallicRoughness: { baseColorFactor: [1, 0, 0, 1] } },
    { name: 'wall', pbrMetallicRoughness: { metallicFactor: 0, roughnessFactor: 1 } },
    { name: 'switch', extensions: unlit, pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 1] } },
    { name: 'opaque', extensions: unlit, pbrMetallicRoughness: { baseColorTexture: { index: 0 } } },
    { name: 'clear', extensions: unlit, alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorTexture: { index: 1 } } },
  ];
  const times = floats([0, 2], 'SCALAR', 1, { min: [0], max: [2] });
  const switchTimes = floats([0, 1.5], 'SCALAR', 1, { min: [0], max: [1.5] });
  const samplers = [
    { input: times, output: floats([1, 0, 0, 1, 0, 0, 1, 1], 'VEC4', 4) },
    { input: times, output: floats([0, 4]) },
    { input: switchTimes, output: accessor(new Uint8Array([1, 0]), 5121, 'SCALAR', 1), interpolation: 'STEP' },
    { input: times, output: floats([1, 2]) },
  ];
  const pointers = ['/materials/0/pbrMetallicRoughness/baseColorFactor', '/extensions/KHR_lights_punctual/lights/0/intensity',
    '/nodes/2/extensions/KHR_node_visibility/visible', '/cameras/0/orthographic/ymag'];
  const animations = [{
    name: 'show', samplers,
    channels: pointers.map((pointer, sampler) => ({ sampler, target: { path: 'pointer', extensions: { KHR_animation_pointer: { pointer } } } })),
  }];
  const nodes: object[] = materials.map((m, i) => ({ name: m.name, mesh: i, translation: [(i - 2) * 2, 0, 0] }));
  nodes[2] = { ...nodes[2], extensions: { KHR_node_visibility: { visible: true } } };
  nodes.push({ name: 'lamp', translation: [-2, 0, 1.2], extensions: { KHR_lights_punctual: { light: 0 } } });
  nodes.push({ name: 'eye', camera: 0, translation: [0, 0, 10] });
  const json = {
    asset: { version: '2.0', extras: { name: 'show' } },
    buffers: [{ uri: 'show.bin', byteLength: chunks.length }], bufferViews: views, accessors,
    meshes: materials.map((_, i) => mesh(i)), materials, images,
    textures: images.map((_, i) => ({ extensions: { EXT_texture_avif: { source: i } } })),
    animations, nodes, cameras: [{ type: 'orthographic', orthographic: { xmag: 1, ymag: 1, znear: 0.1, zfar: 20 } }], scene: 0, scenes: [{ nodes: nodes.map((_, i) => i) }],
    extensions: { KHR_lights_punctual: { lights: [{ type: 'point', intensity: 1, range: 3 }] } },
    extensionsUsed: ['KHR_animation_pointer', 'KHR_lights_punctual', 'KHR_materials_unlit', 'KHR_node_visibility', 'EXT_texture_avif'],
    extensionsRequired: ['EXT_texture_avif'],
  };
  const data = new Uint8Array(chunks);
  return glbFromGltf(JSON.stringify(json), { resolve: () => data });
}
