// S16 `sway` on Babylon.js (WebGPU): the cards as thin instances (one mesh a 16 m chunk), with the scene's PBR foliage material
// extended by a material plugin that adds the sway of sway-scene.ts to positionUpdated at CUSTOM_VERTEX_UPDATE_POSITION,
// before the instance matrix (so in each card's own space), from a per-instance `sway` attribute (phase, amp) and a
// `swayTime` uniform set from the frame index on every bind (hardBindForSubMesh), so a seek reproduces the pose.
//
// The shadow generator compiles its own depth shader, which material plugins do not reach: the material's
// ShadowDepthWrapper builds the depth effect from the material's own processed vertex source, plugin code included,
// and binds through the material, so the shadows follow the deformation and the alpha test cuts them. It is attached
// before the material first compiles (the scene's whenReadyAsync). Snapshot rendering would skip the material binds
// that set the time, so the scene refuses it.

import type * as Babylon from '@babylonjs/core';
import { trsToMat4 } from '../shared/math.ts';
import { SWAY, SWAY_MAX_DISPLACEMENT, swayGroups, swayTime } from '../shared/sway-scene.ts';
import type { MeshData, Scene } from '../shared/types.ts';

export interface BabylonSway {
  sync(frame: number): void;
  readonly note: string;
}

const f = (x: number): string => (Number.isInteger(x) ? `${x}.0` : String(x));

/** The vertex code: WGSL on the WebGPU engine (Babylon's materials compile WGSL there), GLSL otherwise. */
function swayCode(wgsl: boolean): { CUSTOM_VERTEX_DEFINITIONS: string; CUSTOM_VERTEX_UPDATE_POSITION: string } {
  const t = wgsl ? 'uniforms.swayTime' : 'swayTime', a = wgsl ? 'vertexInputs.sway' : 'sway';
  const body = `${wgsl ? 'let' : 'float'} swayH = positionUpdated.y / ${f(SWAY.height)};
  positionUpdated = positionUpdated + ${wgsl ? 'vec3f' : 'vec3'}(sin(${a}.x + ${t} * ${f(SWAY.freqX)}) * ${a}.y, 0.0,
    cos(${a}.x * ${f(SWAY.phaseZ)} + ${t} * ${f(SWAY.freqZ)}) * ${a}.y * ${f(SWAY.scaleZ)}) * (swayH * swayH);`;
  return {
    CUSTOM_VERTEX_DEFINITIONS: wgsl
      ? '#ifdef INSTANCES\nattribute sway: vec2f;\n#endif\nuniform swayTime: f32;\n'
      : '#ifdef INSTANCES\nattribute vec2 sway;\n#endif\nuniform float swayTime;\n',
    CUSTOM_VERTEX_UPDATE_POSITION: `#ifdef INSTANCES\n{\n  ${body}\n}\n#endif\n`,
  };
}

/**
 * `material`: the scene's foliage PBR material (the plugin and the depth wrapper join it); `fromData` makes a mesh from
 * the neutral data; the cards' mesh is pushed into `casters` when the scene's shadows are on.
 */
export function bindBabylonSway(
  B: typeof Babylon, scene: Babylon.Scene, s: Scene, material: Babylon.PBRMaterial, fromData: (name: string, m: MeshData) => Babylon.Mesh, webgpu: boolean, casters: Babylon.Mesh[], snapshot: string,
): BabylonSway {
  if (!webgpu) throw new Error('sway: the Babylon.js row is WebGPU; babylon-webgl is not wired');
  if (snapshot) throw new Error('sway: snapshot rendering replays without the material binds that set the sway time');
  const sway = s.sway!;
  const state = { time: 0 };
  if (sway.deform) {
    class SwayPlugin extends B.MaterialPluginBase {
      constructor(m: Babylon.PBRMaterial) {
        // getCustomCode runs inside super(): it reads nothing the constructor sets.
        super(m, 'BenchSway', 200, undefined, true, false, false);
        this.registerForExtraEvents = true;
        this._enable(true);
      }
      override isCompatible(): boolean { return true; }
      override getClassName(): string { return 'BenchSwayPlugin'; }
      override getAttributes(attributes: string[], _scene: Babylon.Scene, m: Babylon.AbstractMesh): void { if (m.hasThinInstances) attributes.push('sway'); }
      override getUniforms(): { externalUniforms: string[] } { return { externalUniforms: ['swayTime'] }; }
      override hardBindForSubMesh(_ubo: Babylon.UniformBuffer, _scene: Babylon.Scene, _engine: Babylon.AbstractEngine, subMesh: Babylon.SubMesh): void { subMesh.effect?.setFloat('swayTime', state.time); }
      override getCustomCode(shaderType: string, shaderLanguage = 0): Record<string, string> | null {
        return shaderType === 'vertex' ? swayCode(shaderLanguage === 1) : null;
      }
    }
    new SwayPlugin(material);
    material.shadowDepthWrapper = new B.ShadowDepthWrapper(material, scene);
  }
  // One thin-instance mesh a chunk (swayGroups: Zorza's static chunks), culled by its instances' bounds, widened by how
  // far a card's tip sways. Each is made from the card's data: a clone of a mesh with thin instances shares state with
  // it, and the shadow pass then draws one chunk's count against another's matrix buffer.
  const groups = swayGroups(sway, s.chunkSize);
  for (const [g, group] of groups.entries()) {
    const mesh = fromData(`sway${g}`, s.meshes[sway.mesh]);
    mesh.material = material;
    const matrices = new Float32Array(group.length * 16);
    let largest = 0;
    for (let i = 0; i < group.length; i++) {
      trsToMat4(sway.trs, group[i] * 8, matrices, i * 16);
      largest = Math.max(largest, sway.trs[group[i] * 8 + 3]);
    }
    mesh.thinInstanceSetBuffer('matrix', matrices, 16, true);
    if (sway.deform) {
      const data = new Float32Array(group.length * 2);
      for (let i = 0; i < group.length; i++) { data[i * 2] = sway.phase[group[i]]; data[i * 2 + 1] = sway.amp[group[i]]; }
      mesh.thinInstanceSetBuffer('sway', data, 2, true);
    }
    mesh.thinInstanceEnablePicking = false;
    mesh.thinInstanceRefreshBoundingInfo(false);
    const box = mesh.getBoundingInfo().boundingBox, pad = SWAY_MAX_DISPLACEMENT * largest;
    mesh.setBoundingInfo(new B.BoundingInfo(box.minimum.subtractFromFloats(pad, pad, pad), box.maximum.add(new B.Vector3(pad, pad, pad))));
    mesh.freezeWorldMatrix();
    if (s.shadowLighting?.enabled) { mesh.receiveShadows = true; casters.push(mesh); }
  }
  return {
    sync(frame) { state.time = swayTime(frame); },
    note: sway.deform
      ? `sway: thin instances (one mesh a 16 m chunk, ${groups.length}, culled by their bounds), a PBR material plugin at CUSTOM_VERTEX_UPDATE_POSITION (card space), per-instance (phase, amp), a ShadowDepthWrapper so the shadow follows`
      : `hook=0: the same thin instances (${groups.length} chunks) without the plugin`,
  };
}
