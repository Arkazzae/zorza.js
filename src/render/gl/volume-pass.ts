import { forwardFragmentSamplers, UNIT_AMBIENT, UNIT_BASE, UNIT_EMISSIVE, UNIT_LIGHTS, UNIT_NORMAL, UNIT_ORM, UNIT_SHADOW } from '../../../shaders/gl/forward.glsl.ts';
import { volumeCompositeGlsl, volumeMarchGlsl, VOLUME_VERTEX_GLSL, VOLUME_COVERAGE_GLSL } from '../../../shaders/gl/volume.glsl.ts';
import { fail } from '../../core/assert.ts';
import { linkProgram } from '../../gpu/gl.ts';
import { COUNT_NONE, createGlBuffer, createGlTexture, record, release, type GlOwner, type GlTexture, type GpuMemory } from '../../gpu/resources.ts';
import type { Camera } from '../../scene/camera.ts';
import { F_CAMERA, F_TIME } from '../frame-uniforms.ts';
import type { QualityKnobs } from '../quality.ts';
import { createVolumeVisibility, prepareVolumes, VolumeField, type VolumeCapabilities, type VolumeDesc } from '../volume-fields.ts';
import { HISTORY_FLOATS, VolumeHistoryClock } from '../volume-history.ts';
import { COMPOSITE_UNIFORM_FLOATS, VOLUME_UNIFORM_FLOATS, volumeCompositeRect, writeVolumeComposite, writeVolumeParameters, type VolumeFrame, type VolumeLighting } from '../volume-parameters.ts';
import { createGlVolumeDensity, type GlVolumeDensity } from './volume-density.ts';
import { FEATURE_GLASS, FEATURE_VOLUME_FADE, materialFeatures } from '../materials.ts';
import type { ResolvedMaterial } from '../content-defaults.ts';
import type { SceneOptions } from '../renderer.ts';
import { FRAME_BINDING, optionsOf } from './programs.ts';
import type { GlSceneHost } from './scene.ts';

export interface GlVolumes {
  readonly fields: readonly VolumeField<GlVolumeDensity>[];
  uploadBytes: number;
  readonly caps: VolumeCapabilities;
  readonly programCount: number;
  readonly coverage: readonly [WebGLTexture, WebGLTexture] | null;
  prepare(camera: Camera): boolean;
  draw(size: GlVolumeSize, rw: number, rh: number, framebuffer: WebGLFramebuffer, vao: WebGLVertexArrayObject,
    depth: WebGLTexture | null, ambient: boolean, taaFrames: number): void;
}

interface GlVolumeSize {
  width: number;
  height: number;
}

/** Whether the scene can afford each optional volume reader under the GL stage's sampler limit. */
export function glVolumeMode(
  host: GlSceneHost, materials: readonly ResolvedMaterial[], opts: SceneOptions, hookOf: Uint8Array, custom: boolean,
): number {
  const { gl } = host.record;
  const limit = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number;
  const words = materials.map(m => materialFeatures(m));
  let mode = 0;
  if (opts.volumes!.some(v => v.glass) && words.some(word => (word & FEATURE_GLASS) !== 0)
    && words.every(word => (word & FEATURE_GLASS) === 0 || forwardFragmentSamplers(optionsOf(word, 0, 0, custom, 1)) <= limit)) mode |= 1;
  if ((words.some(word => (word & FEATURE_VOLUME_FADE) !== 0) || opts.particles?.some(k => k.volumeFade))
    && words.every((word, i) => (word & FEATURE_VOLUME_FADE) === 0
      || forwardFragmentSamplers(optionsOf(word, 0, 0, custom, 2)) + (host.programs.hooks.list[hookOf[i]]?.textures.length ?? 0) <= limit)) mode |= 2;
  return mode;
}

const VOLUME_BINDING = 6;
const COMPOSITE_BINDING = 7;
const HISTORY_BINDING = 8;

export function createGlVolumePass(
  owner: GlOwner, memory: GpuMemory, knobs: QualityKnobs, hdr: boolean, frameUniform: Float32Array,
  lighting: VolumeLighting, descriptors: readonly VolumeDesc[], coverageMode = 0,
): GlVolumes {
  const { gl } = owner;
  const coverageEnabled = coverageMode !== 0;
  const fields = descriptors.map((desc) => new VolumeField(desc, createGlVolumeDensity(owner, memory, desc.size),
    desc.detail === undefined ? null : createGlVolumeDensity(owner, memory, desc.detail.size, true)));
  const visibility = createVolumeVisibility(fields.length);
  const divisor = knobs.msaa === 1 ? 4 : 2;
  const frame: VolumeFrame = {
    uniform: frameUniform, fullWidth: 0, fullHeight: 0, marchWidth: 0, marchHeight: 0, ambient: false, ditherSeed: 0,
    steps: knobs.msaa === 1 ? 20 : knobs.dofSamples === 64 ? 64 : 40,
    lightSteps: knobs.msaa === 1 ? 2 : 4, near: 0,
  };

  function program(label: string, fragment: string, block: string, binding: number): WebGLProgram {
    const p = linkProgram(gl, label, VOLUME_VERTEX_GLSL, fragment);
    record(memory, { gl, handle: p, label, destroy: () => { if (!owner.lost) gl.deleteProgram(p); } }, COUNT_NONE, 0);
    gl.useProgram(p);
    gl.uniformBlockBinding(p, gl.getUniformBlockIndex(p, block), binding);
    return p;
  }
  function marchProgram(variant: number): WebGLProgram {
    const shadows = (variant & 1) !== 0, local = (variant & 2) !== 0;
    const march = program(`volume march ${variant}`, volumeMarchGlsl(!hdr, shadows, local, coverageEnabled), 'Volume', VOLUME_BINDING);
    gl.uniform1i(gl.getUniformLocation(march, 'density'), UNIT_BASE);
    gl.uniform1i(gl.getUniformLocation(march, 'opaqueDepth'), UNIT_ORM);
    gl.uniform1i(gl.getUniformLocation(march, 'ambientCube'), UNIT_AMBIENT);
    gl.uniform1i(gl.getUniformLocation(march, 'detailDensity'), UNIT_NORMAL);
    if (variant !== 0) gl.uniformBlockBinding(march, gl.getUniformBlockIndex(march, 'Frame'), FRAME_BINDING);
    if (shadows) gl.uniform1i(gl.getUniformLocation(march, 'shadowAtlas'), UNIT_SHADOW);
    if (local) gl.uniform1i(gl.getUniformLocation(march, 'localLightRecords'), UNIT_LIGHTS);
    return march;
  }
  const shadowMaps = knobs.shadowCascades > 0;
  const fieldVariants = fields.map(field => (shadowMaps && field.receiveShadows ? 1 : 0) | (field.localLights ? 2 : 0));
  const programs = new Map<number, WebGLProgram>();
  for (const variant of new Set(fieldVariants)) programs.set(variant, marchProgram(variant));
  const fieldPrograms = fieldVariants.map(variant => programs.get(variant)!);
  function compositeProgram(temporal: boolean): WebGLProgram {
    const p = program(temporal ? 'volume composite history' : 'volume composite', volumeCompositeGlsl(!hdr, temporal), 'Composite', COMPOSITE_BINDING);
    gl.uniform1i(gl.getUniformLocation(p, 'volumeColor'), UNIT_BASE);
    gl.uniform1i(gl.getUniformLocation(p, 'volumeDepth'), UNIT_NORMAL);
    gl.uniform1i(gl.getUniformLocation(p, 'opaqueDepth'), UNIT_ORM);
    if (temporal) {
      gl.uniformBlockBinding(p, gl.getUniformBlockIndex(p, 'History'), HISTORY_BINDING);
      gl.uniform1i(gl.getUniformLocation(p, 'lastVolume'), UNIT_EMISSIVE);
    }
    return p;
  }
  const composite = compositeProgram(false);
  const temporalComposite = hdr ? compositeProgram(true) : null;
  const coverageFbo = coverageEnabled ? gl.createFramebuffer() ?? fail('volume coverage could not create a framebuffer') : null;
  if (coverageFbo !== null) {
    record(memory, { gl, handle: coverageFbo, label: 'volume coverage framebuffer', destroy: () => { if (!owner.lost) gl.deleteFramebuffer(coverageFbo); } }, COUNT_NONE, 0);
  }
  const coverageProgram = coverageEnabled ? linkProgram(gl, 'volume coverage', VOLUME_VERTEX_GLSL, VOLUME_COVERAGE_GLSL) : null;
  const nearLocation = coverageProgram === null ? null : gl.getUniformLocation(coverageProgram, 'nearDepth');
  if (coverageProgram !== null) {
    record(memory, { gl, handle: coverageProgram, label: 'volume coverage', destroy: () => { if (!owner.lost) gl.deleteProgram(coverageProgram); } }, COUNT_NONE, 0);
    gl.useProgram(coverageProgram);
    gl.uniform1i(gl.getUniformLocation(coverageProgram, 'volumeColor'), UNIT_BASE);
    gl.uniform1i(gl.getUniformLocation(coverageProgram, 'volumeDepth'), UNIT_NORMAL);
  }
  gl.useProgram(null);

  const compositeRect = new Int32Array(4);
  const volumeFloats = new Float32Array(VOLUME_UNIFORM_FLOATS);
  const compositeFloats = new Float32Array(COMPOSITE_UNIFORM_FLOATS);
  const volumeBuffer = createGlBuffer(owner, memory, 'volume box', volumeFloats.byteLength, gl.UNIFORM_BUFFER);
  const compositeBuffer = createGlBuffer(owner, memory, 'volume composite', compositeFloats.byteLength, gl.UNIFORM_BUFFER);
  const fbo = gl.createFramebuffer() ?? fail('volume pass could not create a framebuffer');
  record(memory, { gl, handle: fbo, label: 'volume framebuffer', destroy: () => { if (!owner.lost) gl.deleteFramebuffer(fbo); } }, COUNT_NONE, 0);
  let radiance: GlTexture | null = null, metadata: GlTexture | null = null;
  let width = 0, height = 0;
  const history = new VolumeHistoryClock(fields.length), historyTextures: GlTexture[] = [];
  let historyBuffer: ReturnType<typeof createGlBuffer> | null = null;

  function releaseHistory(): void {
    for (const texture of historyTextures) release(memory, texture);
    historyTextures.length = 0;
    history.clear();
  }

  let coverageColor: GlTexture | null = null, coverageDepth: GlTexture | null = null;
  const coverageViews: [WebGLTexture, WebGLTexture] = [null!, null!];
  const emptyColor = new Float32Array(4), emptyInterval = new Float32Array([-65504, 0, 0, 0]);
  const both = [gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1], onlyColor = [gl.COLOR_ATTACHMENT0, gl.NONE], onlyDepth = [gl.NONE, gl.COLOR_ATTACHMENT1];

  function allocTargets(size: GlVolumeSize): void {
    const w = Math.ceil(size.width / divisor), h = Math.ceil(size.height / divisor);
    if (w === width && h === height) return;
    releaseHistory();
    release(memory, radiance);
    release(memory, metadata);
    release(memory, coverageColor);
    release(memory, coverageDepth);
    width = w;
    height = h;
    const desc = { width, height, internalFormat: hdr ? gl.RGBA16F : gl.RGBA8, bytesPerTexel: hdr ? 8 : 4 };
    radiance = createGlTexture(owner, memory, { ...desc, label: 'volume scattered radiance' }, 'target');
    metadata = createGlTexture(owner, memory, { ...desc, label: 'volume depth metadata' }, 'target');
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, radiance.handle, 0);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, metadata.handle, 0);
    gl.drawBuffers([gl.COLOR_ATTACHMENT0, gl.COLOR_ATTACHMENT1]);
    if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) fail('volume pass could not attach its render targets');
    if (coverageFbo !== null) {
      coverageColor = createGlTexture(owner, memory, { ...desc, label: 'volume coverage radiance' }, 'target');
      coverageDepth = createGlTexture(owner, memory, { ...desc, label: 'volume coverage interval' }, 'target');
      coverageViews[0] = coverageColor.handle;
      coverageViews[1] = coverageDepth.handle;
      gl.bindFramebuffer(gl.FRAMEBUFFER, coverageFbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, coverageColor.handle, 0);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT1, gl.TEXTURE_2D, coverageDepth.handle, 0);
      gl.drawBuffers(both);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) fail('volume pass could not attach coverage targets');
    }
  }

  function bindHistory(): void {
    if (historyTextures.length > 0) return;
    historyBuffer ??= createGlBuffer(owner, memory, 'volume history projection', HISTORY_FLOATS * 4, gl.UNIFORM_BUFFER);
    for (let i = 0; i < fields.length; i++) {
      historyTextures.push(createGlTexture(owner, memory, {
        label: 'volume history', internalFormat: gl.RGBA16F, bytesPerTexel: 8, width, height,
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
    fields, caps: { hdr, receiveShadows: shadowMaps, glass: (coverageMode & 1) !== 0, fade: (coverageMode & 2) !== 0, beforeBlended: knobs.opaqueColor === 'exact' },
    programCount: programs.size + 1 + Number(temporalComposite !== null) + Number(coverageProgram !== null),
    coverage: coverageEnabled ? coverageViews : null,
    uploadBytes: descriptors.reduce((total, desc, i) => total + (desc.density === undefined ? 0 : fields[i].density.write(desc.density))
      + (desc.detail === undefined ? 0 : fields[i].detail!.write(desc.detail.density)), 0),
    prepare(camera) { prepareVolumes(visibility, fields, camera); return visibility.count > 0; },
    draw(size, rw, rh, framebuffer, vao, depth, ambient, taaFrames) {
      if (visibility.count === 0 && !coverageEnabled) return;
      allocTargets(size);
      if (coverageFbo !== null) {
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
        bindHistory();
        history.begin(frame, taaFrames > 0);
        gl.bindBufferBase(gl.UNIFORM_BUFFER, HISTORY_BINDING, historyBuffer!.handle);
      } else if (historyTextures.length > 0) {
        releaseHistory();
      }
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
        if (temporal) gl.bindBuffer(gl.UNIFORM_BUFFER, volumeBuffer.handle);
        writeVolumeParameters(volumeFloats, field, frame, lighting);
        gl.bufferSubData(gl.UNIFORM_BUFFER, 0, volumeFloats);
        gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
        gl.viewport(0, 0, frame.marchWidth, frame.marchHeight);
        gl.disable(gl.BLEND);
        gl.useProgram(fieldPrograms[index]);
        bind(UNIT_BASE, gl.TEXTURE_3D, field.density.texture);
        bind(UNIT_NORMAL, gl.TEXTURE_3D, (field.detail ?? field.density).texture);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        if (coverageFbo !== null) {
          gl.bindFramebuffer(gl.FRAMEBUFFER, coverageFbo);
          gl.useProgram(coverageProgram);
          gl.uniform1f(nearLocation, frame.near);
          bind(UNIT_BASE, gl.TEXTURE_2D, radiance!.handle);
          bind(UNIT_NORMAL, gl.TEXTURE_2D, metadata!.handle);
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
        bind(UNIT_BASE, gl.TEXTURE_2D, radiance!.handle);
        bind(UNIT_NORMAL, gl.TEXTURE_2D, metadata!.handle);
        if (temporal) {
          history.mark(index);
          gl.bindBuffer(gl.UNIFORM_BUFFER, historyBuffer!.handle);
          gl.bufferSubData(gl.UNIFORM_BUFFER, 0, history.data as Float32Array<ArrayBuffer>);
          bind(UNIT_EMISSIVE, gl.TEXTURE_2D, historyTextures[index].handle);
        }
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        if (scissor) gl.disable(gl.SCISSOR_TEST);
        if (temporal) {
          gl.bindFramebuffer(gl.READ_FRAMEBUFFER, fbo);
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
