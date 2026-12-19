// The WebGL 2 2D renderer's variants (webgl2.ts): render targets and capture, bloom, sprite hooks, and the programs a
// scene's emission, shapes and colour maps draw with, with the draw that chooses between them. An engine that declares
// targets, bloom or hooks loads them as it is created; otherwise the first scene that declares a variant loads them
// behind its ready. Blend modes are GL state, which webgl2.ts sets on its own.

import { EngineError, fail } from '../core/assert.ts';
import { release, type GlBuffer, type GlTexture } from '../gpu/resources.ts';
import { createGlBuffer } from '../gpu/resources-gl.ts';
import { colorMapGlsl } from './color-map-gl-shaders.ts';
import { MAP_FLOAT, MAP_UINT } from './color-map.ts';
import { quadFragment, quadVertex, type GlQuadRead2D } from './quad-gl-variants.ts';
import type { SceneStyles2D } from './renderer.ts';
import { QUAD_BYTES, type DrawScene } from './scene.ts';
import { SHAPE_GL_FRAGMENT, SHAPE_GL_VERTEX } from './shape-gl-shaders.ts';
import { SHAPE_BYTES, SHAPE_FLOATS } from './shapes.ts';
import { spriteHookArguments, type SpriteHookDef2D } from './sprite-hook-record.ts';
import type { TextureFormat2D, TextureFormatInfo2D } from './texture-formats.ts';
import type { GlBase2D, GlTextureRecord } from './webgl2.ts';
import type { GlFeatures2D } from './features-gl.ts';

const EMISSION = 4;

/** `text` with its one `anchor` replaced: a shader that lost or repeats the anchor fails here instead of compiling unedited. */
function editOnce(text: string, anchor: string, by: string): string {
  const at = text.indexOf(anchor);
  if (at < 0 || text.includes(anchor, at + 1)) fail(`2D WebGL 2 shader edit: expected one ${JSON.stringify(anchor)}`);
  return text.slice(0, at) + by + text.slice(at + anchor.length);
}

interface GlHookSource2D { readonly definition: SpriteHookDef2D; readonly code: string; readonly entry: string }

/** A colour map's read: the palette lookup of the data texel under the item. */
function mapRead(map: 'float' | 'uint'): GlQuadRead2D {
  return {
    head: 'precision highp int;\n' + colorMapGlsl(map === 'uint'), sample: 'PaletteSample value = samplePalette(uv);\n  vec4 c = value.color * color;',
    glow: ' * value.emission',
  };
}

/** A sprite hook's read: its entry function, given the item's inputs and its packed parameters. */
function hookRead(hook: GlHookSource2D, emission: boolean): GlQuadRead2D {
  return {
    head: 'precision highp int;\n' + hook.code, glow: '',
    sample: `vec4 c = ${hook.entry}(${spriteHookArguments(hook.definition, 'uv', 'color', emission ? 'glow' : '0.0')}) * color;`,
  };
}

export type GlVariants2D = Awaited<ReturnType<typeof createGlVariants2D>>;

/**
 * Makes bloom and starts, into `startup`, the SDR bloom quads and each declared hook's stock program at engine
 * creation; a scene's own programs start in prepareStyles. Nothing compiles while drawing.
 */
export async function createGlVariants2D(base: GlBase2D, startup: Promise<void>[]) {
  const { record, options, mem, sampler, white, arrays, quadArray, emptyArray, timer } = base;
  const gl = record.gl;
  // Only variants can be requested twice or after startup. Concurrent scenes share each pending compilation.
  const compiling = new Map<string, Promise<void>>();
  let loading = 1, lateCompiles = 0;
  function compile(key: string, vertex: string, fragment: string, setup: (program: WebGLProgram) => void, waits: Promise<void>[]): void {
    let done = compiling.get(key);
    if (!done) {
      if (!loading) lateCompiles++;
      done = base.compile(key, vertex, fragment, setup);
      compiling.set(key, done);
      const clear = () => compiling.delete(key);
      done.then(clear, clear);
    }
    waits.push(done);
  }
  const targetFrames = new Set<WebGLFramebuffer>();
  const captureFences = new Set<WebGLSync>();
  let layerQuad: WebGLProgram, layerCamera: WebGLUniformLocation | null;
  if (options.transparent) {
    const attrs = gl.getContextAttributes();
    if (!attrs?.alpha || !attrs.premultipliedAlpha) fail('2D transparency requires a fresh canvas with premultiplied alpha');
    const { prepare, layerFragment } = await import('./target-layer-gl.ts');
    options.resolveLayer = await prepare(base);
    compile('2D layer quads', quadVertex(false), layerFragment, program => {
      layerQuad = program;
      layerCamera = gl.getUniformLocation(program, 'camera');
    }, startup);
  }
  // An ordinary canvas draw can precede this module's first draw.
  let passCount = base.framebuffer ? 2 : 1;
  const bloom = options.bloom ? await (await import('./bloom-gl.ts')).makeBloomGl2D(record, mem, options.bloom) : undefined;
  if (bloom) base.owned.push(bloom);
  const sdr = bloom?.hdr === false;
  let quadSdr: WebGLProgram | null = null, cameraSdr: WebGLUniformLocation | null = null;
  if (sdr) {
    compile('2D quads with SDR emission', quadVertex(false), quadFragment(false, undefined, true), program => {
      quadSdr = program;
      cameraSdr = gl.getUniformLocation(program, 'camera');
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, 'source'), 0);
    }, startup);
  }

  /** A vertex array whose first `attributeCount` attributes step per instance, deleted with the engine. */
  function instanceArray(label: string, attributeCount: number): WebGLVertexArrayObject {
    const array = gl.createVertexArray();
    if (!array) throw new EngineError(`WebGL could not create ${label} attributes`);
    arrays.push(array);
    gl.bindVertexArray(array);
    for (let i = 0; i < attributeCount; i++) {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribDivisor(i, 1);
    }
    gl.bindVertexArray(null);
    return array;
  }

  interface QuadProgram { readonly program: WebGLProgram; readonly camera: WebGLUniformLocation | null }
  interface MapProgram extends QuadProgram { readonly lookup: WebGLUniformLocation | null }
  interface HookProgram extends QuadProgram {
    readonly words: WebGLUniformLocation | null;
    readonly derivativeY: WebGLUniformLocation | null;
  }
  // Blend modes are GL state, so programs vary by kind and emission only: slot 1 of each list has emission.
  let emissive: (QuadProgram & { readonly array: WebGLVertexArrayObject }) | undefined;
  let shape: { readonly program: WebGLProgram; readonly array: WebGLVertexArrayObject;
    readonly camera: WebGLUniformLocation | null; readonly pixel: WebGLUniformLocation | null } | undefined;
  const mapPrograms: Record<'float' | 'uint', MapProgram[]> = { float: [], uint: [] };

  function compileEmissive(waits: Promise<void>[]): void {
    if (emissive) return;
    compile('2D emissive quads', quadVertex(true), quadFragment(true, undefined, sdr), program => {
      const array = instanceArray('2D emissive quads', 5);
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, 'source'), 0);
      gl.useProgram(null);
      emissive = { program, array, camera: gl.getUniformLocation(program, 'camera') };
    }, waits);
  }

  function compileMap(kind: 'float' | 'uint', emission: boolean, waits: Promise<void>[]): void {
    const slot = Number(emission);
    if (mapPrograms[kind][slot]) return;
    compile(`2D ${kind} colour map${emission ? ' with emission' : ''}`, quadVertex(emission), quadFragment(emission, mapRead(kind), sdr), program => {
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, 'source'), 0);
      gl.uniform1i(gl.getUniformLocation(program, 'palette'), 1);
      gl.uniform1i(gl.getUniformLocation(program, 'emissionPalette'), 2);
      gl.bindSampler(1, sampler);
      gl.bindSampler(2, sampler);
      gl.useProgram(null);
      mapPrograms[kind][slot] = { program, lookup: gl.getUniformLocation(program, 'lookup'), camera: gl.getUniformLocation(program, 'camera') };
    }, waits);
  }

  const hookDefs = options.spriteHookDefinitions;
  const hooks = hookDefs?.size ? new Map<SpriteHookDef2D, { source: GlHookSource2D; programs: HookProgram[] }>() : undefined;
  function compileHook(source: GlHookSource2D, emission: boolean, waits: Promise<void>[]): void {
    const slots = hooks!.get(source.definition)!.programs, slot = Number(emission);
    if (slots[slot]) return;
    const label = `2D sprite hook ${source.definition.name}${emission ? ' with emission' : ''}`;
    compile(label, quadVertex(emission), quadFragment(emission, hookRead(source, emission), sdr), program => {
      gl.useProgram(program);
      for (let i = 0; i < source.definition.textures.length; i++) {
        gl.uniform1i(gl.getUniformLocation(program, source.definition.textures[i].name), i);
        gl.bindSampler(i, sampler);
      }
      gl.useProgram(null);
      slots[slot] = { program, words: gl.getUniformLocation(program, 'spriteWords[0]'), camera: gl.getUniformLocation(program, 'camera'),
        derivativeY: gl.getUniformLocation(program, 'spriteDerivativeY') };
    }, waits);
  }
  if (hooks && hookDefs) {
    const { spriteHookGlsl } = await import('./sprite-hook-glsl.ts');
    for (const definition of hookDefs.values()) {
      const source = { definition, ...spriteHookGlsl(definition) };
      hooks.set(definition, { source, programs: [] });
      compileHook(source, false, startup);
    }
  }

  function compileShapes(waits: Promise<void>[]): void {
    if (shape) return;
    // The SDR bloom path adds the emission output that its quads write (quadFragment).
    const fragment = sdr ? editOnce(editOnce(SHAPE_GL_FRAGMENT,
      'out vec4 outColor;', 'layout(location = 0) out vec4 outColor;\nlayout(location = 1) out vec4 bloomEmission;'),
      'outColor = vec4(vTint.rgb * (1.0 + vStyle.w) * alpha, alpha);',
      'outColor = vec4(vTint.rgb * (1.0 + vStyle.w) * alpha, alpha);\n  bloomEmission = vec4(vTint.rgb * vStyle.w * alpha, alpha);')
      : SHAPE_GL_FRAGMENT;
    compile('2D shapes', SHAPE_GL_VERTEX, fragment, program => {
      shape = { program, array: instanceArray('2D shapes', 3), camera: gl.getUniformLocation(program, 'uCamera'),
        pixel: gl.getUniformLocation(program, 'uPixelWorld') };
    }, waits);
  }

  // A scene's features (scene-features.ts) load with the first scene that declares one.
  let features: GlFeatures2D | undefined, loadingFeatures: Promise<GlFeatures2D> | undefined;
  function loadFeatures(): Promise<GlFeatures2D> {
    if (!loadingFeatures) {
      loadingFeatures = import('./features-gl.ts').then(module => {
        base.checkActive();
        return features = module.createGlFeatures2D(base, sdr, compile);
      });
      loadingFeatures.catch(() => { loadingFeatures = undefined; });
    }
    return loadingFeatures;
  }

  function prepareStyles(styles: SceneStyles2D): Promise<void> | null {
    base.checkActive();
    loading++;
    try { return startStyles(styles); } finally { loading--; }
  }

  function startStyles(styles: SceneStyles2D): Promise<void> | null {
    const { emission, shapeBlends, maps } = styles;
    // The scene's programs start once its features have loaded, still counted as started with the scene.
    if (styles.features && !features) return loadFeatures().then(() => prepareStyles(styles) ?? undefined);
    const waits: Promise<void>[] = [];
    if (styles.features) features!.prepare(emission, waits);
    if (styles.features && styles.features & 2) features!.prepareGlyph(waits);
    if (emission) compileEmissive(waits);
    if (maps & MAP_FLOAT) compileMap('float', emission, waits);
    if (maps & MAP_UINT) compileMap('uint', emission, waits);
    if (hooks && emission) for (const state of hooks.values()) compileHook(state.source, true, waits);
    if (shapeBlends & 7) compileShapes(waits);
    return waits.length ? Promise.all(waits).then(() => undefined) : null;
  }

  base.owned.push({ destroy() {
    if (!record.lost) {
      for (const framebuffer of targetFrames) gl.deleteFramebuffer(framebuffer);
      for (const fence of captureFences) gl.deleteSync(fence);
    }
    targetFrames.clear();
    captureFences.clear();
  } });

  loading = 0;
  const variants = {
    get lateCompiles() { return lateCompiles; },
    /** Whether the canvas frame draws into bloom's scene target instead of the engine's own. */
    get bloomEnabled() { return bloom?.enabled ?? false; },
    bloomMode: bloom ? bloom.hdr ? 'hdr' as const : 'sdr' as const : 'off' as const,
    get bloomRadius() { return bloom?.radius ?? 0; },
    get passCount() { return passCount; },
    configureBloom(strength: number, radius: number): void {
      bloom?.configure(strength, radius);
      if (strength > 0) base.releaseTarget();
    },
    /** A render target's framebuffer over `texture`, which it releases if the framebuffer fails. */
    makeTarget(width: number, height: number, format: TextureFormat2D, formatInfo: TextureFormatInfo2D, texture: GlTexture): GlTextureRecord {
      const target = gl.createFramebuffer();
      try {
        if (!target) throw new EngineError('2D WebGL 2 could not create a framebuffer');
        gl.bindFramebuffer(gl.FRAMEBUFFER, target);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture.handle, 0);
        const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
        if (status !== gl.FRAMEBUFFER_COMPLETE) throw new EngineError('2D WebGL 2 render target is incomplete');
        targetFrames.add(target);
        return { width, height, format, formatInfo, renderTarget: true, texture, framebuffer: target, users: 0 };
      } catch (error) {
        if (target) gl.deleteFramebuffer(target);
        release(mem, texture);
        throw error;
      } finally {
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      }
    },
    releaseTexture(texture: GlTextureRecord): void {
      texture.layer?.release();
      bloom?.remove(texture);
      if (texture.framebuffer && targetFrames.delete(texture.framebuffer) && !record.lost) gl.deleteFramebuffer(texture.framebuffer);
      if (texture.readback) release(mem, texture.readback);
    },
    prepareStyles,
    draw(scene: DrawScene<GlTextureRecord, GlBuffer>, projection: Float32Array, upload: number, frame: number,
      destination?: GlTextureRecord, pixelWorld = 1): number {
      const { quad, camera, framebuffer } = base;
      const layer = destination?.layer;
      // The drawing buffer can be smaller than the canvas attributes request.
      const width = destination?.width ?? gl.drawingBufferWidth;
      const height = destination?.height ?? gl.drawingBufferHeight;
      const shapes = scene.shapeStream, emission = scene.emissionBuffer, batching = scene.features;
      let glowFrame;
      let extraUpload = 0;
      try {
        glowFrame = !layer && bloom?.enabled ? bloom.frame(width, height, destination) : null;
        if (!destination && !glowFrame) base.fitTarget(width, height);
        if (!destination) timer?.begin(frame);
        passCount = 1;
        gl.bindFramebuffer(gl.FRAMEBUFFER, glowFrame?.framebuffer ?? (layer?.scratch as GlTextureRecord | undefined)?.framebuffer ?? destination?.framebuffer ?? framebuffer);
        gl.viewport(0, 0, width, height);
        gl.clearBufferfv(gl.COLOR, 0, scene.clear);
        if (glowFrame) bloom!.clearEmission();
        gl.bindBuffer(gl.ARRAY_BUFFER, scene.buffer.handle);
        if (batching?.glyphBuffer) {
          const previous = batching.glyph;
          const plain = scene.batchCount === 1 && batching.slotCounts[0] === 1 && !scene.batchEffect?.[0] && !scene.batchBlend?.[0] &&
            !scene.batchTexture[0]!.linear && !scene.batchTexture[0]!.layer;
          const patch = plain && upload === QUAD_BYTES && batching.editStart >= 6 && batching.editWords &&
            batching.editStart + batching.editWords <= 10;
          const next = patch ? scene.firstUpload : !upload && plain && previous < scene.visible ? previous : -1;
          const replaced = upload && (!batching.editWords || upload > QUAD_BYTES) &&
            previous >= scene.firstUpload && previous < scene.firstUpload + scene.uploadCount;
          if (previous !== next && !replaced && previous >= 0 && previous < scene.visible) {
            const uv = previous * QUAD_BYTES / 4 + 6;
            gl.bufferSubData(gl.ARRAY_BUFFER, uv * 4, scene.upload, uv, 4);
            extraUpload += 16;
          }
          if (patch) {
            gl.bindBuffer(gl.UNIFORM_BUFFER, batching.glyphBuffer.handle);
            gl.bufferData(gl.UNIFORM_BUFFER, scene.upload, gl.STREAM_DRAW, next * QUAD_BYTES / 4 + 6, 4);
            extraUpload += 16 - upload;
            upload = 0;
          }
          batching.glyph = next;
        }
        if (upload > 0) {
          const start = scene.firstUpload * QUAD_BYTES;
          if (upload === QUAD_BYTES && batching?.editWords) {
            const first = start / 4 + batching.editStart;
            gl.bufferSubData(gl.ARRAY_BUFFER, first * 4, scene.upload, first, batching.editWords);
            extraUpload += batching.editWords * 4 - upload;
          } else gl.bufferSubData(gl.ARRAY_BUFFER, start, scene.upload, start / 4, upload / 4);
          if (emission) {
            gl.bindBuffer(gl.ARRAY_BUFFER, emission.handle);
            gl.bufferSubData(gl.ARRAY_BUFFER, scene.firstUpload * 4, scene.uploadEmission!, scene.firstUpload, scene.uploadCount);
            extraUpload += scene.uploadCount * 4;
          }
          if (batching) extraUpload += features!.upload(scene);
        }
      } catch (error) {
        // The CPU already gathered the next records. A partial write leaves no trustworthy
        // baseline for shifts, reused slots or a text scene's sparse upload comparison.
        if (batching && upload) {
          batching.retryUpload = true;
          batching.reuseSlots = false;
          scene.touch();
        }
        if (!destination) timer?.end(true);
        throw error;
      }
      const baseQuad = glowFrame?.emissive ? quadSdr! : quad;
      const baseCamera = glowFrame?.emissive ? cameraSdr : camera;
      if (batching && batching.glyph >= 0) features!.drawGlyph(scene, projection, destination ? -1 : 1);
      else if (scene.batchCount > 0 && !shapes && !emission && !batching && !scene.batchBlend && !scene.batchEffect) {
        let current: WebGLProgram | undefined;
        // Offscreen textures keep the top world row at v=0, just like uploaded textures.
        const y = destination ? -1 : 1;
        gl.bindVertexArray(quadArray);
        gl.enable(gl.BLEND);
        for (let i = 0; i < scene.batchCount; i++) {
          const start = scene.batchStart[i];
          const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
          const texture = scene.batchTexture[i]!;
          const scratch = !texture.linear && texture.layer?.source as GlTextureRecord | undefined;
          const selected = scratch ? layerQuad : baseQuad;
          if (current !== selected) {
            gl.useProgram(current = selected);
            gl.uniform4f(scratch ? layerCamera : baseCamera, projection[0], y * projection[1], projection[2], y * projection[3]);
          }
          gl.bindTexture(gl.TEXTURE_2D, (scratch || texture).texture.handle);
          base.pointQuadAttributes(start * QUAD_BYTES);
          gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
        }
        gl.disable(gl.BLEND);
      } else if (scene.batchCount > 0) {
        const y = destination ? -1 : 1;
        const styledQuad = emission ? emissive!.program : baseQuad;
        let currentProgram: WebGLProgram | undefined, currentBlend = 0;
        gl.enable(gl.BLEND);
        for (let i = 0; i < scene.batchCount; i++) {
          const shapeIndex = (scene.batchShape?.[i] ?? 0) - 1;
          const batch = shapeIndex >= 0 ? shapes!.batches[shapeIndex] : null;
          if (batch && !batch.count) continue;
          const blend = batch?.code ?? scene.batchBlend?.[i] ?? 0;
          if (blend !== currentBlend) {
            scene.styles!.blendGl(gl, blend);
            currentBlend = blend;
          }
          if (batch?.triangles) {
            extraUpload += batch.triangles.draw(projection, y);
            currentProgram = undefined;
          } else if (batch) {
            if (currentProgram !== shape!.program) {
              currentProgram = shape!.program;
              gl.useProgram(currentProgram);
              gl.uniform4f(shape!.camera, projection[0], y * projection[1], projection[2], y * projection[3]);
              gl.uniform1f(shape!.pixel, pixelWorld);
              gl.bindVertexArray(shape!.array);
            }
            gl.bindBuffer(gl.ARRAY_BUFFER, shapes!.buffer.handle);
            const offset = shapes!.offsets[shapeIndex];
            if (batch.dirty) {
              gl.bufferSubData(gl.ARRAY_BUFFER, offset, batch.records, 0, batch.count * SHAPE_FLOATS);
              batch.uploaded();
              extraUpload += batch.count * SHAPE_BYTES;
            }
            for (let location = 0; location < 3; location++) {
              gl.vertexAttribPointer(location, 4, gl.FLOAT, false, SHAPE_BYTES, offset + location * 16);
            }
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, batch.count);
          } else {
            const texture = scene.batchTexture[i]!, effect = scene.batchEffect?.[i];
            const map = effect?.kind === 'map' ? effect : undefined, hook = effect?.kind === 'hook' ? effect : undefined;
            const index = emission ? 1 : 0;
            const mapping = map ? mapPrograms[texture.format === 'r16uint' ? 'uint' : 'float'][index] : undefined;
            const hooked = hook ? hooks!.get(hook.definition)!.programs[index] : undefined;
            // A batch of several textures reads each quad's by its slot; one of a single texture draws as before.
            const several = batching !== null && batching.slotCounts[i] > 1 ? features!.batched[index] : undefined;
            const scratch = !blend && !emission && !shapes && !several && !effect && !texture.linear && texture.layer?.source as GlTextureRecord | undefined;
            const selected = scratch ? layerQuad : several?.program ?? mapping?.program ?? hooked?.program ?? styledQuad;
            if (currentProgram !== selected) {
              currentProgram = selected;
              gl.useProgram(selected);
              const uniform = scratch ? layerCamera : several?.camera ?? mapping?.camera ?? hooked?.camera ?? (emission ? emissive!.camera : baseCamera);
              gl.uniform4f(uniform, projection[0], y * projection[1], projection[2], y * projection[3]);
              if (hooked && hooked.derivativeY !== null) gl.uniform1f(hooked.derivativeY, -y);
              gl.bindVertexArray(several?.array ?? (emission ? emissive!.array : quadArray));
            }
            const start = scene.batchStart[i];
            const end = i + 1 < scene.batchCount ? scene.batchStart[i + 1] : scene.visible;
            if (emission) {
              gl.bindBuffer(gl.ARRAY_BUFFER, emission.handle);
              gl.vertexAttribPointer(EMISSION, 1, gl.FLOAT, false, 4, start * 4);
            }
            if (several) {
              features!.bind(scene, i, start, several);
              gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
              continue;
            }
            // Hook-only quads still have the scene's buffer from the pass setup.
            if (shapes || emission || !hooked || batching) gl.bindBuffer(gl.ARRAY_BUFFER, scene.buffer.handle);
            if (map) {
              gl.uniform4fv(mapping!.lookup, map.words);
              gl.activeTexture(gl.TEXTURE1);
              gl.bindTexture(gl.TEXTURE_2D, map.palette.texture.handle);
              gl.activeTexture(gl.TEXTURE2);
              gl.bindTexture(gl.TEXTURE_2D, (map.emission ?? white).texture.handle);
              gl.activeTexture(gl.TEXTURE0);
            } else if (hook) {
              if (hook.words.length) gl.uniform4fv(hooked!.words, hook.words);
              for (let unit = 1; unit < hook.textures.length; unit++) {
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.bindTexture(gl.TEXTURE_2D, hook.textures[unit].texture.handle);
              }
              if (hook.textures.length > 1) gl.activeTexture(gl.TEXTURE0);
            }
            gl.bindTexture(gl.TEXTURE_2D, (scratch || texture).texture.handle);
            base.pointQuadAttributes(start * QUAD_BYTES);
            gl.drawArraysInstanced(gl.TRIANGLES, 0, 6, end - start);
          }
        }
        if (currentBlend !== 0) gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        gl.disable(gl.BLEND);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, null);
      if (glowFrame || destination) gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (glowFrame) {
        passCount += bloom!.encode(glowFrame, emptyArray!, destination?.framebuffer ?? null);
        gl.bindSampler(0, sampler);
        gl.bindSampler(1, sampler);
        gl.bindVertexArray(null);
        if (!destination) timer?.end();
        return extraUpload;
      }
      if (destination) {
        if (layer) {
          layer.resolve(layer.scratch, destination);
          layer.useScratch(destination, !!options.transparent);
          passCount += 1 + (layer.extraPasses ?? 0);
        }
        gl.bindVertexArray(null);
        return extraUpload;
      }
      base.present();
      if (framebuffer) passCount++;
      timer?.end();
      return extraUpload;
    },
    async readTexture(target: GlTextureRecord, out: Uint8Array): Promise<Uint8Array> {
      const { width, height } = target;
      const buffer = target.readback ??= createGlBuffer(record, mem, '2D capture readback', width * height * 4, gl.PIXEL_PACK_BUFFER, gl.STREAM_READ);
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.framebuffer);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer.handle);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, 0);
      const fence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      if (!fence) throw new EngineError('2D WebGL 2 could not create a capture fence');
      captureFences.add(fence);
      gl.flush();
      try {
        let status: GLenum;
        do {
          // Leave time for the copy before polling again. Repeated zero-delay
          // polls reach the browser's nested-timer minimum before a large copy completes.
          await new Promise<void>(resolve => setTimeout(resolve, 1));
          base.checkActive();
          status = gl.clientWaitSync(fence, 0, 0);
        } while (status === gl.TIMEOUT_EXPIRED);
        if (status === gl.WAIT_FAILED) throw new EngineError('2D WebGL 2 capture fence failed');
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer.handle);
        try {
          gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out, 0, width * height * 4);
        } finally {
          gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        }
        return out;
      } finally {
        if (captureFences.delete(fence) && !record.lost && !gl.isContextLost()) gl.deleteSync(fence);
      }
    },
  };
  if (options.transparent) {
    // GL mutates scratch immediately. Keep the last resolved target readable if the new draw fails.
    const draw = variants.draw;
    variants.draw = (scene, projection, upload, frame, destination, pixelWorld) => {
      try {
        return draw(scene, projection, upload, frame, destination, pixelWorld);
      } catch (error) {
        if (destination?.layer) {
          destination.layer.useScratch(destination, false);
          gl.activeTexture(gl.TEXTURE0);
          gl.disable(gl.BLEND);
          gl.bindVertexArray(null);
          gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
        throw error;
      }
    };
  }
  return variants;
}
