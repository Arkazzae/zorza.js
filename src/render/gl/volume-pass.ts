import { UNIT_AMBIENT, UNIT_BASE, UNIT_EMISSIVE, UNIT_LIGHTS, UNIT_NORMAL, UNIT_ORM, UNIT_SHADOW, UNIT_VOLUME_INTERVAL } from '../../../shaders/gl/forward.glsl.ts';
import { volumeCompositeGlsl, volumeMarchGlsl, VOLUME_VERTEX_GLSL, VOLUME_COVERAGE_GLSL } from '../../../shaders/gl/volume.glsl.ts';
import { fail } from '../../core/assert.ts';
import { linkProgram } from '../../gpu/gl.ts';
import { COUNT_NONE, record, release, type GlOwner, type GlTexture, type GpuMemory, createMemory, releaseScope, type OwnedGpuObject } from '../../gpu/resources.ts';
import { createGlBuffer, createGlTexture } from '../../gpu/resources-gl.ts';
import type { Camera } from '../../scene-contract/camera.ts';
import { F_CAMERA, F_TIME } from '../material-layout.ts';
import type { QualityKnobs } from '../quality.ts';
import type { VolumeHookScene } from '../volume-hook.ts';
import { checkLightRadii, writeLightRadii } from '../volume-radius.ts';
import { createGlTable, writeGlTable } from './tables.ts';
import { createVolumeVisibility, prepareVolumes, VolumeField, type VolumeCapabilities, type VolumeDesc } from '../volume-fields.ts';
import { HISTORY_FLOATS, VolumeHistoryClock } from '../volume-history.ts';
import { CompositeStruct, HistoryStruct, VolumeStruct } from '../volume-layout.ts';
import { COMPOSITE_UNIFORM_FLOATS, VOLUME_UNIFORM_FLOATS, volumeCompositeRect, volumeNearPlane, writeVolumeComposite, writeVolumeParameters, type VolumeFrame, type VolumeLighting } from '../volume-parameters.ts';
import { createGlVolumeDensity, type GlVolumeDensity } from './volume-density.ts';
import { FEATURE_GLASS, FEATURE_VOLUME_FADE, materialFeatures, materialFeatures2 } from '../materials.ts';
import type { ResolvedMaterial } from '../content-defaults.ts';
import type { SceneOptions } from '../renderer.ts';
import { FRAME_BINDING, GL_VOLUME_FADE, GL_VOLUME_GLASS, fragmentSamplers, hookSamplers, optionsOf } from './programs.ts';
import type { GlRenderScene, GlSceneHost } from './scene.ts';

/** The renderer's part of a volume pass: what zorzajs/volumes needs to make one later. */
export type GlVolumeHost = readonly [owner: GlOwner, knobs: QualityKnobs, hdr: boolean, frameUniform: Float32Array];

export interface GlVolumes {
  readonly fields: readonly VolumeField<GlVolumeDensity>[];
  uploadBytes: number;
  readonly caps: VolumeCapabilities;
  readonly coverage: readonly [WebGLTexture, WebGLTexture] | null;
  /** Set around a camera view's draw that leaves the volumes out (CameraView.volumes). */
  hidden: boolean;
  prepare(camera: Camera): boolean;
  /** Frees what the pass made, but not its density grids: a pass with the same fields has replaced it. */
  release(): void;
  /** `size`: the frame's targets; `scope`: where a camera view's are made (its list's), null for the canvas's. */
  draw(size: GlVolumeSize, rw: number, rh: number, framebuffer: WebGLFramebuffer, vao: WebGLVertexArrayObject,
    depth: WebGLTexture | null, ambient: boolean, taaFrames: number, scope: GpuMemory | null): void;
}

interface GlVolumeSize {
  width: number;
  height: number;
}

/**
 * What the pass keeps for one frame target set (the canvas's, or a camera view's), as the WebGPU pass's TargetSlot:
 * views drawn one after another keep theirs, so no frame makes them again. A view's go with its list's scope.
 */
interface GlSlot {
  readonly size: GlVolumeSize;
  readonly memory: GpuMemory;
  readonly fbo: WebGLFramebuffer;
  readonly coverageFbo: WebGLFramebuffer | null;
  width: number;
  height: number;
  radiance: GlTexture | null;
  metadata: GlTexture | null;
  coverageColor: GlTexture | null;
  coverageDepth: GlTexture | null;
  readonly history: VolumeHistoryClock;
  readonly historyTextures: GlTexture[];
  readonly framebuffers: OwnedGpuObject[];
}

/**
 * Whether the scene can afford each optional volume reader under the GL stage's sampler limit. A context with fewer
 * units in all than WebGL 2 promises may have none at UNIT_VOLUME_INTERVAL, and then none is read.
 */
export function glVolumeMode(
  host: GlSceneHost, materials: readonly ResolvedMaterial[], opts: SceneOptions, hookOf: Uint8Array, custom: boolean,
): number {
  const { gl } = host.record;
  const limit = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number;
  const words = materials.map(m => materialFeatures(m)), words2 = materials.map(materialFeatures2);
  let mode = 0;
  if ((host.programs.low?.combined ?? Infinity) <= UNIT_VOLUME_INTERVAL) return mode;
  if ((opts.reserveVolumes === true || opts.volumes?.some(v => v.glass) === true) && words.some(word => (word & FEATURE_GLASS) !== 0)
    && words.every((word, i) => (word & FEATURE_GLASS) === 0 || fragmentSamplers(optionsOf(word, 0, 0, custom, GL_VOLUME_GLASS, words2[i])) <= limit)) mode |= GL_VOLUME_GLASS;
  if ((words.some(word => (word & FEATURE_VOLUME_FADE) !== 0) || opts.particles?.some(k => k.volumeFade))
    && words.every((word, i) => (word & FEATURE_VOLUME_FADE) === 0
      || fragmentSamplers(optionsOf(word, 0, 0, custom, GL_VOLUME_FADE, words2[i]), hookSamplers(host.programs.hooks.list[hookOf[i]])) <= limit)) mode |= GL_VOLUME_FADE;
  return mode;
}

const VOLUME_BINDING = 6;
const COMPOSITE_BINDING = 7;
const HISTORY_BINDING = 8;

/** A scene's pass over `boxes`: at load, and again when zorzajs/volumes adds one, with `store` for the new grids. */
export function createGlVolumes(
  [owner, knobs, hdr, frameUniform]: GlVolumeHost, scene: GlRenderScene,
  boxes: readonly (VolumeDesc | VolumeField<GlVolumeDensity>)[], store?: GpuMemory,
): GlVolumes {
  return createGlVolumePass(owner, scene.mem, knobs, hdr, frameUniform, scene, boxes, scene.forwardMode & (GL_VOLUME_GLASS | GL_VOLUME_FADE), store);
}

export function createGlVolumePass(
  owner: GlOwner, memory: GpuMemory, knobs: QualityKnobs, hdr: boolean, frameUniform: Float32Array,
  lighting: VolumeLighting & VolumeHookScene<GlTexture>, descriptors: readonly (VolumeDesc | VolumeField<GlVolumeDensity>)[], coverageMode = 0, store = memory,
): GlVolumes {
  const { gl } = owner;
  const coverageEnabled = coverageMode !== 0;
  const fields = descriptors.map((desc, i) => desc instanceof VolumeField ? desc : new VolumeField(desc, createGlVolumeDensity(owner, store, desc.size),
    desc.detail === undefined ? null : createGlVolumeDensity(owner, store, desc.detail.size, true), i));
  // The pass's own programs, buffers and targets: released when another replaces it, or with the scene.
  const own = createMemory(memory);
  const holder = record(memory, { label: 'volume pass', destroy: () => releaseScope(own) } as OwnedGpuObject, COUNT_NONE, 0);
  const visibility = createVolumeVisibility(fields.length);
  const divisor = knobs.msaa === 1 ? 4 : 2;
  const frame: VolumeFrame = {
    uniform: frameUniform, fullWidth: 0, fullHeight: 0, marchWidth: 0, marchHeight: 0, ambient: false, ditherSeed: 0,
    steps: knobs.msaa === 1 ? 20 : knobs.dofSamples === 64 ? 64 : 40,
    lightSteps: knobs.msaa === 1 ? 2 : 4, near: 0, sampleRise: knobs.msaa > 1 ? -0.375 : undefined,
  };

  function program(label: string, fragment: string, block: string, binding: number): WebGLProgram {
    const p = linkProgram(gl, label, VOLUME_VERTEX_GLSL, fragment);
    record(own, { gl, handle: p, label, destroy: () => { if (!owner.lost) gl.deleteProgram(p); } }, COUNT_NONE, 0);
    gl.useProgram(p);
    gl.uniformBlockBinding(p, gl.getUniformBlockIndex(p, block), binding);
    return p;
  }
  function marchProgram(variant: number): WebGLProgram {
    const shadows = (variant & 1) !== 0, local = (variant & 2) !== 0, localShadows = (variant & 8) !== 0;
    const medium = media[fieldVariants.indexOf(variant)];
    const code = (lighting.lights.decay ?? String)(volumeMarchGlsl(!hdr, shadows, local, (variant & 4) !== 0, localShadows, (variant & 16) !== 0, (variant & 32) !== 0, (variant & 64) !== 0));
    const march = program(`volume march ${variant}`, medium?.glsl(code) ?? code, VolumeStruct.name, VOLUME_BINDING);
    medium?.program(march);
    gl.uniform1i(gl.getUniformLocation(march, 'density'), UNIT_BASE);
    gl.uniform1i(gl.getUniformLocation(march, 'opaqueDepth'), UNIT_ORM);
    gl.uniform1i(gl.getUniformLocation(march, 'ambientCube'), UNIT_AMBIENT);
    gl.uniform1i(gl.getUniformLocation(march, 'detailDensity'), UNIT_NORMAL);
    if (variant & 15) gl.uniformBlockBinding(march, gl.getUniformBlockIndex(march, 'Frame'), FRAME_BINDING);
    if (shadows || localShadows) gl.uniform1i(gl.getUniformLocation(march, 'shadowAtlas'), UNIT_SHADOW);
    if (local) gl.uniform1i(gl.getUniformLocation(march, 'localLightRecords'), UNIT_LIGHTS);
    if (variant & 64) gl.uniform1i(gl.getUniformLocation(march, 'localLightRadius'), UNIT_EMISSIVE);
    return march;
  }
  const shadowMaps = knobs.shadowCascades > 0;
  const localShadowMaps = knobs.shadowMapSize > 0 && (lighting.lights.casters ?? knobs.shadowCasters) > 0;
  const sized = checkLightRadii(lighting.lights);
  const fieldVariants = fields.map(field => field.marchVariant(shadowMaps, localShadowMaps, sized));
  // Volumes whose medium is a function (zorzajs/volume-hooks): each adds its block and textures to its march.
  const media = fields.map(field => field.hook?.gl(owner, lighting));
  const bindMedium = media.map(medium => medium?.bind(own));
  const programs = new Map<number, WebGLProgram>();
  for (const variant of new Set(fieldVariants)) programs.set(variant, marchProgram(variant));
  const fieldPrograms = fieldVariants.map(variant => programs.get(variant)!);
  function compositeProgram(temporal: boolean): WebGLProgram {
    const p = program(temporal ? 'volume composite history' : 'volume composite', volumeCompositeGlsl(!hdr, temporal), CompositeStruct.name, COMPOSITE_BINDING);
    gl.uniform1i(gl.getUniformLocation(p, 'volumeColor'), UNIT_BASE);
    gl.uniform1i(gl.getUniformLocation(p, 'volumeDepth'), UNIT_NORMAL);
    gl.uniform1i(gl.getUniformLocation(p, 'opaqueDepth'), UNIT_ORM);
    if (temporal) {
      gl.uniformBlockBinding(p, gl.getUniformBlockIndex(p, HistoryStruct.name), HISTORY_BINDING);
      gl.uniform1i(gl.getUniformLocation(p, 'lastVolume'), UNIT_EMISSIVE);
    }
    return p;
  }
  const composite = compositeProgram(false);
  const temporalComposite = hdr ? compositeProgram(true) : null;
  const coverageProgram = coverageEnabled ? linkProgram(gl, 'volume coverage', VOLUME_VERTEX_GLSL, VOLUME_COVERAGE_GLSL) : null;
  const nearLocation = coverageProgram === null ? null : gl.getUniformLocation(coverageProgram, 'nearDepth');
  const planeLocation = coverageProgram === null ? null : gl.getUniformLocation(coverageProgram, 'nearPlane');
  if (coverageProgram !== null) {
    record(own, { gl, handle: coverageProgram, label: 'volume coverage', destroy: () => { if (!owner.lost) gl.deleteProgram(coverageProgram); } }, COUNT_NONE, 0);
    gl.useProgram(coverageProgram);
    gl.uniform1i(gl.getUniformLocation(coverageProgram, 'volumeColor'), UNIT_BASE);
    gl.uniform1i(gl.getUniformLocation(coverageProgram, 'volumeDepth'), UNIT_NORMAL);
  }
  gl.useProgram(null);

  // The squared light radii, written again only when one changes; the table reads them as words.
  const radii = sized ? new Float32Array(lighting.lights.capacity) : null;
  const radiusTable = sized ? createGlTable(owner, own, 'volume light radius', 'word', radii!.length, gl.getParameter(gl.MAX_TEXTURE_SIZE) as number) : null;
  if (radiusTable !== null) writeGlTable(gl, radiusTable, 0, radii!.buffer, 0, radii!.byteLength);
  const compositeRect = new Int32Array(4);
  const volumeFloats = new Float32Array(VOLUME_UNIFORM_FLOATS);
  const compositeFloats = new Float32Array(COMPOSITE_UNIFORM_FLOATS);
  const nearPlane = new Float32Array(3);
  const volumeBuffer = createGlBuffer(owner, own, 'volume box', volumeFloats.byteLength, gl.UNIFORM_BUFFER);
  const compositeBuffer = createGlBuffer(owner, own, 'volume composite', compositeFloats.byteLength, gl.UNIFORM_BUFFER);
  let historyBuffer: ReturnType<typeof createGlBuffer> | null = null;
  const slots: GlSlot[] = [];
  function framebuffer(held: OwnedGpuObject[], scope: GpuMemory, label: string, handle: WebGLFramebuffer): WebGLFramebuffer {
    held.push(record(scope, { gl, handle, label, destroy: () => { if (!owner.lost) gl.deleteFramebuffer(handle); } }, COUNT_NONE, 0));
    return handle;
  }
  /** The slot of `size`, made by the first frame that draws into it; also forgets the slots of released lists. */
  function slotFor(size: GlVolumeSize, scope: GpuMemory | null): GlSlot {
    for (let i = 0; i < slots.length; i++) if (slots[i].size === size) return slots[i];
    for (let i = slots.length - 1; i >= 0; i--) if (slots[i].memory.released) slots.splice(i, 1);
    const at = scope ?? own, framebuffers: OwnedGpuObject[] = [];
    const made: GlSlot = {
      size, memory: at,
      fbo: framebuffer(framebuffers, at, 'volume framebuffer', gl.createFramebuffer() ?? fail('volume pass could not create a framebuffer')),
      coverageFbo: coverageEnabled
        ? framebuffer(framebuffers, at, 'volume coverage framebuffer', gl.createFramebuffer() ?? fail('volume coverage could not create a framebuffer'))
        : null,
      width: 0, height: 0, radiance: null, metadata: null, coverageColor: null, coverageDepth: null,
      history: new VolumeHistoryClock(fields.length), historyTextures: [], framebuffers,
    };
    slots.push(made);
    return made;
  }

  function releaseHistory(s: GlSlot): void {
    for (const texture of s.historyTextures) release(s.memory, texture);
    s.historyTextures.length = 0;
    s.history.clear();
  }

  function releaseTargets(s: GlSlot): void {
    releaseHistory(s);
    release(s.memory, s.radiance);
    release(s.memory, s.metadata);
    release(s.memory, s.coverageColor);
    release(s.memory, s.coverageDepth);
  }

  // The coverage of the last draw's slot, which the frame's readers bind (gl/renderer.ts drawList).
  const coverageViews: [WebGLTexture, WebGLTexture] = [null!, null!];
  const emptyColor = new Float32Array(4), emptyInterval = new Float32Array([-65504, 0, 0, 0]);
  const both = [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1], onlyColor = [gl.COLOR_ATTACHMENT0, gl.NONE], onlyDepth = [gl.NONE, gl.COLOR_ATTACHMENT1];

  function allocTargets(s: GlSlot): void {
    const w = Math.ceil(s.size.width / divisor), h = Math.ceil(s.size.height / divisor);
    if (w === s.width && h === s.height) return;
    releaseTargets(s);
    s.width = w;
    s.height = h;
    const desc = { width: w, height: h, internalFormat: hdr ? gl.RGBA16F : gl.RGBA8, bytesPerTexel: hdr ? 8 : 4 };
    const radiance = s.radiance = createGlTexture(owner, s.memory, { ...desc, label: 'volume scattered radiance' }, 'target');
    const metadata = s.metadata = createGlTexture(owner, s.memory, { ...desc, label: 'volume depth metadata' }, 'target');
    gl.bindFramebuffer(gl.FRAMEBUFFER, s.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, radiance.handle, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, metadata.handle, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) fail('volume pass could not attach its render targets');
    if (s.coverageFbo !== null) {
      const coverageColor = s.coverageColor = createGlTexture(owner, s.memory, { ...desc, label: 'volume coverage radiance' }, 'target');
      const coverageDepth = s.coverageDepth = createGlTexture(owner, s.memory, { ...desc, label: 'volume coverage interval' }, 'target');
      gl.bindFramebuffer(gl.FRAMEBUFFER, s.coverageFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, coverageColor.handle, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, coverageDepth.handle, 0);
      gl.drawBuffers(both);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) fail('volume pass could not attach coverage targets');
    }
  }

  function bindHistory(s: GlSlot): void {
    if (s.historyTextures.length > 0) return;
    historyBuffer ??= createGlBuffer(owner, own, 'volume history projection', HISTORY_FLOATS * 4, gl.UNIFORM_BUFFER);
    for (let i = 0; i < fields.length; i++) {
      s.historyTextures.push(createGlTexture(owner, s.memory, {
        label: 'volume history', internalFormat: gl.RGBA16F, bytesPerTexel: 8, width: s.width, height: s.height,
      }, 'target'));
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }
  }

  function bind(unit: number, target: GLenum, texture: WebGLTexture): void {
    gl.activeTexture(gl.TEXTURE0 + unit);
    gl.bindTexture(target, texture);
    gl.bindSampler(unit, null);
  }

  return {
    fields, caps: { hdr, receiveShadows: shadowMaps, localLightShadows: localShadowMaps, glass: (coverageMode & GL_VOLUME_GLASS) !== 0, fade: (coverageMode & GL_VOLUME_FADE) !== 0, beforeBlended: knobs.opaqueColor === 'exact' },
    coverage: coverageEnabled ? coverageViews : null,
    release() {
      for (const s of slots) {
        if (s.memory.released) continue;
        releaseTargets(s);
        for (const f of s.framebuffers) release(s.memory, f);
      }
      release(memory, holder);
    },
    uploadBytes: descriptors.reduce((total, desc, i) => total + (desc instanceof VolumeField || desc.density === undefined ? 0 : fields[i].density.write(desc.density))
      + (desc instanceof VolumeField || desc.detail === undefined ? 0 : fields[i].detail!.write(desc.detail.density)), 0),
    hidden: false,
    prepare(camera) {
      // A view that leaves the volumes out sees none: the coverage readers then read it cleared, as with none in view.
      if (this.hidden) visibility.count = 0;
      else prepareVolumes(visibility, fields, camera);
      return visibility.count > 0;
    },
    draw(size, rw, rh, framebuffer, vao, depth, ambient, taaFrames, scope) {
      if (visibility.count === 0 && !coverageEnabled) return;
      const s = slotFor(size, scope), coverageFbo = s.coverageFbo, history = s.history;
      allocTargets(s);
      if (coverageFbo !== null) {
        coverageViews[0] = s.coverageColor!.handle;
        coverageViews[1] = s.coverageDepth!.handle;
        gl.bindFramebuffer(gl.FRAMEBUFFER, coverageFbo);
        gl.drawBuffers(both);
        gl.clearBufferfv(gl.COLOR, 0, emptyColor);
        gl.clearBufferfv(gl.COLOR, 1, emptyInterval);
      }
      if (visibility.count === 0) {
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        return;
      }
      frame.fullWidth = rw; frame.fullHeight = rh;
      frame.marchWidth = Math.ceil(frame.fullWidth / divisor); frame.marchHeight = Math.ceil(frame.fullHeight / divisor);
      frame.ambient = ambient;
      frame.near = frame.uniform[F_CAMERA + 3];
      const temporal = temporalComposite !== null && taaFrames >= 0;
      frame.ditherSeed = temporal ? (frame.uniform[F_TIME + 2] % 64) / 64 : 0;
      if (temporal) {
        bindHistory(s);
        history.begin(frame, taaFrames > 0);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, HISTORY_BINDING, historyBuffer!.handle);
      } else if (s.historyTextures.length > 0) {
        releaseHistory(s);
      }
      // Before the units below are bound: writing the table binds its texture to the active unit.
      if (radii !== null && writeLightRadii(lighting.lights, radii)) writeGlTable(gl, radiusTable!, 0, radii.buffer, 0, radii.byteLength);
      writeVolumeComposite(compositeFloats, frame);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, COMPOSITE_BINDING, compositeBuffer.handle);
      gl.bindBuffer(gl.UNIFORM_BUFFER, compositeBuffer.handle);
      gl.bufferSubData(gl.UNIFORM_BUFFER, 0, compositeFloats);
      gl.bindBufferBase(gl.UNIFORM_BUFFER, VOLUME_BINDING, volumeBuffer.handle);
      gl.bindBuffer(gl.UNIFORM_BUFFER, volumeBuffer.handle);
      gl.bindVertexArray(vao);
      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);
      gl.depthMask(false);
      bind(UNIT_ORM, gl.TEXTURE_2D, depth!);
      for (let i = 0; i < visibility.count; i++) {
        const index = visibility.indices[i], field = fields[index];
        // Each time: the history and a hook's block leave the generic binding on their own buffers.
        gl.bindBuffer(gl.UNIFORM_BUFFER, volumeBuffer.handle);
        writeVolumeParameters(volumeFloats, field, frame, lighting);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, volumeFloats);
        gl.bindFramebuffer(gl.FRAMEBUFFER, s.fbo);
        gl.viewport(0, 0, frame.marchWidth, frame.marchHeight);
        gl.disable(gl.BLEND);
        gl.useProgram(fieldPrograms[index]);
        bind(UNIT_BASE, gl.TEXTURE_3D, field.density.texture);
        bind(UNIT_NORMAL, gl.TEXTURE_3D, (field.detail ?? field.density).texture);
        if (radiusTable !== null) bind(UNIT_EMISSIVE, gl.TEXTURE_2D, radiusTable.texture.handle);
        bindMedium[index]?.(frame.uniform, field);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        media[index]?.unbind();

        if (coverageFbo !== null) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, coverageFbo);
          gl.useProgram(coverageProgram);
          gl.uniform1f(nearLocation, frame.near);
          gl.uniform3fv(planeLocation, volumeNearPlane(nearPlane, frame));
          bind(UNIT_BASE, gl.TEXTURE_2D, s.radiance!.handle);
          bind(UNIT_NORMAL, gl.TEXTURE_2D, s.metadata!.handle);
          gl.enable(gl.BLEND);
          gl.drawBuffers(onlyColor);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          gl.blendEquation(gl.MAX);
          gl.drawBuffers(onlyDepth);
          gl.drawArrays(gl.TRIANGLES, 0, 3);
          gl.blendEquation(gl.FUNC_ADD);
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
        gl.viewport(0, 0, frame.fullWidth, frame.fullHeight);
        const scissor = volumeCompositeRect(compositeRect, field.box, frame);
        if (scissor) {
          gl.enable(gl.SCISSOR_TEST);
          gl.scissor(compositeRect[0], frame.fullHeight - compositeRect[1] - compositeRect[3], compositeRect[2], compositeRect[3]);
        }
        gl.enable(gl.BLEND);
        gl.useProgram(temporal ? temporalComposite : composite);
        bind(UNIT_BASE, gl.TEXTURE_2D, s.radiance!.handle);
        bind(UNIT_NORMAL, gl.TEXTURE_2D, s.metadata!.handle);
        if (temporal) {
          history.mark(index);
          gl.bindBuffer(gl.UNIFORM_BUFFER, historyBuffer!.handle);
          gl.bufferSubData(gl.UNIFORM_BUFFER, 0, history.data as Float32Array<ArrayBuffer>);
          bind(UNIT_EMISSIVE, gl.TEXTURE_2D, s.historyTextures[index].handle);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        if (scissor) gl.disable(gl.SCISSOR_TEST);
        if (temporal) {
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, s.fbo);
          gl.readBuffer(gl.COLOR_ATTACHMENT0);
          gl.copyTexSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 0, 0, frame.marchWidth, frame.marchHeight);
        }
      }
      gl.disable(gl.BLEND);
      gl.enable(gl.DEPTH_TEST);
      gl.depthMask(true);
    },
  };
}
