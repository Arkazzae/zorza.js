// S16 `sway` on Babylon.js (WebGPU): the cards as thin instances of one mesh, with the scene's PBR foliage material
// extended by a material plugin that adds the sway of sway-scene.ts to positionUpdated at CUSTOM_VERTEX_UPDATE_POSITION,
// before the instance matrix (so in each card's own space), from a per-instance `sway` attribute (phase, amp) and a
// `swayTime` uniform set from the frame index on every bind (hardBindForSubMesh), so a seek reproduces the pose.
//
// The shadow generator compiles its own depth shader, which material plugins do not reach: the material's
// ShadowDepthWrapper builds the depth effect from the material's own processed vertex source, plugin code included,
// and binds through the material, so the shadows follow the deformation and the alpha test cuts them. It is attached
// before the material first compiles (the scene's whenReadyAsync). Snapshot rendering would skip the material binds
// that set the time, so the scene refuses it.

import { trsToMat4 } from '../shared/math.ts';
import { SWAY, swayTime } from '../shared/sway-scene.ts';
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
  B: any, scene: any, s: Scene, material: any, fromData: (name: string, m: MeshData) => any, webgpu: boolean, casters: any[], snapshot: string,
): BabylonSway {
  if (!webgpu) throw new Error('sway: the Babylon.js row is WebGPU; babylon-webgl is not wired');
  if (snapshot) throw new Error('sway: snapshot rendering replays without the material binds that set the sway time');
  const sway = s.sway!;
  const state = { time: 0 };
  const mesh = fromData('sway', s.meshes[sway.mesh]);
  mesh.material = material;
  const matrices = new Float32Array(sway.count * 16);
  for (let k = 0; k < sway.count; k++) trsToMat4(sway.trs, k * 8, matrices, k * 16);
  mesh.thinInstanceSetBuffer('matrix', matrices, 16, true);
  if (sway.deform) {
    const data = new Float32Array(sway.count * 2);
    for (let k = 0; k < sway.count; k++) { data[k * 2] = sway.phase[k]; data[k * 2 + 1] = sway.amp[k]; }
    mesh.thinInstanceSetBuffer('sway', data, 2, true);
    class SwayPlugin extends B.MaterialPluginBase {
      constructor(m: any) {
        // getCustomCode runs inside super(): it reads nothing the constructor sets.
        super(m, 'BenchSway', 200, undefined, true, false, false);
        this.registerForExtraEvents = true;
        this._enable(true);
      }
      isCompatible(): boolean { return true; }
      getClassName(): string { return 'BenchSwayPlugin'; }
      getAttributes(attributes: string[], _scene: unknown, m: any): void { if (m.hasThinInstances) attributes.push('sway'); }
      getUniforms(): { externalUniforms: string[] } { return { externalUniforms: ['swayTime'] }; }
      hardBindForSubMesh(_ubo: unknown, _scene: unknown, _engine: unknown, subMesh: any): void { subMesh.effect?.setFloat('swayTime', state.time); }
      getCustomCode(shaderType: string, shaderLanguage = 0): Record<string, string> | null {
        return shaderType === 'vertex' ? swayCode(shaderLanguage === 1) : null;
      }
    }
    new SwayPlugin(material);
    material.shadowDepthWrapper = new B.ShadowDepthWrapper(material, scene);
  }
  mesh.thinInstanceEnablePicking = false;
  mesh.alwaysSelectAsActiveMesh = true;
  // The bounds of every card, once: the cascaded shadow generator fits its cascades to its casters' bounds, which a
  // single card's box at the origin (doNotSyncBoundingInfo) would leave the whole field outside of.
  mesh.thinInstanceRefreshBoundingInfo(false);
  mesh.freezeWorldMatrix();
  if (s.shadowLighting?.enabled) { mesh.receiveShadows = true; casters.push(mesh); }
  return {
    sync(frame) { state.time = swayTime(frame); },
    note: sway.deform
      ? 'sway: thin instances, a PBR material plugin at CUSTOM_VERTEX_UPDATE_POSITION (card space), per-instance (phase, amp), a ShadowDepthWrapper so the shadow follows'
      : 'hook=0: the same thin instances without the plugin',
  };
}
