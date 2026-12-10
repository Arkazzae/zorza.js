import { box } from '../../src/asset/primitives.ts';
import { buildMesh, type LightDesc, type SceneContent, type VolumeDesc } from '../../src/engine.ts';
import { type Field } from './field.ts';

export type Extension = 'lights4' | 'lights16' | 'lights64' | 'shadows' | 'glass' | 'glasshouse';

export function extend(scene: SceneContent, field: Field, extension: Extension, lane: string) {
  const volume: VolumeDesc = { ...field.volume };
  if (extension.startsWith('lights')) {
    const lights: LightDesc[] = [];
    const count = Number(extension.slice(6));
    for (let i = 0; i < count; i++) {
      const col = i % 8, row = Math.floor(i / 8);
      const position = [(col - 3.5) * 1.24, (row - (Math.ceil(count / 8) - 1) / 2) * 0.62, 1.7] as const;
      const base = { position, range: 1.6, intensity: 1.8, color: [1, 0.72, 0.42] as const };
      lights.push(i % 2 ? { ...base, kind: 'point' } :
        { ...base, kind: 'spot', direction: [0, 0, -1], outerAngle: 0.41, innerAngle: 0.23 });
    }
    volume.medium = { extinction: 0.7, scattering: [0.8, 0.83, 0.86] };
    volume.localLights = true;
    return { content: { ...scene, lights }, volume, clustered: lane !== 'flat' };
  }

  if (extension === 'shadows') {
    const block = box(0.75, 1.35, 1.2);
    const mesh = scene.meshes.length, material = scene.materials!.length;
    const buildings = Array.from({ length: 10 }, (_, i) =>
      ({ mesh, position: [(i % 5 - 2) * 1.8, Math.floor(i / 5) * 2 - 1.1, 1.35], materials: [material] }));
    volume.position = [0, -0.75, 0];
    volume.halfSize = [5.1, 1.3, 2.8];
    volume.medium = { extinction: 0.4, scattering: [0.84, 0.9, 0.96] };
    volume.receiveShadows = lane !== 'unshadowed';
    const lights: LightDesc[] = [{ kind: 'directional', direction: [-0.56, -0.5, -0.68], intensity: 5, castShadows: true }];
    return { content: { ...scene, meshes: [...scene.meshes, buildMesh({ ...block, name: 'mist towers' })],
      materials: [...scene.materials!, { name: 'buildings', baseColorFactor: [0.18, 0.18, 0.21, 1] } as const],
      statics: [...scene.statics!, ...buildings], lights }, volume, clustered: false };
  }

  if (lane === 'fog') return { content: scene, volume, clustered: false };
  const mesh = scene.meshes.length, material = scene.materials!.length;
  const glasshouse = extension === 'glasshouse';
  const panes = glasshouse ? [
    { mesh, position: [0, 0, 1.15], materials: [material] },
    { mesh, position: [0, 0, -1.15], materials: [material] },
    { mesh: mesh + 1, position: [-1.6, 0, 0], materials: [material] },
    { mesh: mesh + 1, position: [1.6, 0, 0], materials: [material] },
    { mesh: mesh + 2, position: [0, 1.28, 0], materials: [material] },
  ] : [3.15, 0, -3.1].map((z, i) => ({ mesh, position: [(i - 1) * 2.45, 0, z], materials: [material] }));
  const shapes = glasshouse ? [box(3.2, 2.56, 0.025), box(0.025, 2.56, 2.3), box(3.2, 0.025, 2.3)]
    : [box(2.3, 3.1, 0.025)];
  volume.glass = true;
  return { content: { ...scene, meshes: [...scene.meshes, ...shapes.map((shape, i) => buildMesh({ ...shape, name: `glass panel ${i + 1}` }))],
    materials: [...scene.materials!, { name: 'glass', ior: 1.48, roughnessFactor: 0.1, glass: {
      transmissionFactor: 1, thicknessFactor: 0.2, attenuationColor: [0.66, 0.87, 0.97], attenuationDistance: 0.6,
    } }], statics: [...scene.statics!, ...panes] }, volume: lane === 'panes' ? undefined : volume, clustered: false };
}
