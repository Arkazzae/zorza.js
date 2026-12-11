import { createEngine, type Scene } from '../../../src/engine.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../../../examples/lifecycle/harness.ts';
import { backdrop, makeField, slices } from '../field.ts';

async function main(): Promise<void> {
  const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';
  const canvas = document.querySelector('canvas')!;
  const engine = await createEngine(canvas, { tier: 'medium', backend, fixedDt: 1 / 60, transparent: true, timestamps: false });
  engine.post.directOutput = false;
  engine.post.dither = 0;
  engine.post.toneMapper = 'none';
  engine.post.renderScale = 1;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [0, 0, 9], target: [0, 0, 0],
    projection: 'orthographic', height: 6, near: 0.1, far: 30 });
  const gl = backend === 'webgl2' ? canvas.getContext('webgl2')! : null;
  const info = gl?.getExtension('WEBGL_debug_renderer_info');
  const glRenderer = gl && info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : null;
  check('requested backend draws on hardware', engine.backend === backend && !engine.caps.isFallbackAdapter,
    { backend: engine.backend, fallback: engine.caps.isFallbackAdapter, renderer: glRenderer ?? engine.caps.architecture });

  // Frame upload stats include other scene resources. Observe only the native density copy.
  const densityCopies: { bytes: number; sourceSpanBytes: number }[] = [];
  let observeDensity = false;
  function recordDensityCopy(width: number, height: number, depth: number, rowStride: number, imageRows: number): void {
    densityCopies.push({ bytes: width * height * depth,
      sourceSpanBytes: (depth - 1) * rowStride * imageRows + (height - 1) * rowStride + width });
  }
  if (gl) {
    gl.texSubImage3D = new Proxy(gl.texSubImage3D, {
      apply(target, context, args) {
        if (observeDensity && args[0] === gl.TEXTURE_3D && args[8] === gl.RED && args[9] === gl.UNSIGNED_BYTE) {
          const row = gl.getParameter(gl.UNPACK_ROW_LENGTH) || args[5];
          const alignment = gl.getParameter(gl.UNPACK_ALIGNMENT);
          recordDensityCopy(args[5], args[6], args[7], Math.ceil(row / alignment) * alignment,
            gl.getParameter(gl.UNPACK_IMAGE_HEIGHT) || args[6]);
        }
        return Reflect.apply(target, context, args);
      },
    });
  } else {
    GPUQueue.prototype.writeTexture = new Proxy(GPUQueue.prototype.writeTexture, {
      apply(target, context, args) {
        const texture = args[0].texture as GPUTexture;
        if (observeDensity && texture.dimension === '3d' && texture.format === 'r8unorm') {
          const extent = args[3] as GPUExtent3DDict, layout = args[2] as GPUTexelCopyBufferLayout;
          recordDensityCopy(extent.width, extent.height ?? 1, extent.depthOrArrayLayers ?? 1,
            layout.bytesPerRow ?? extent.width, layout.rowsPerImage ?? extent.height ?? 1);
        }
        return Reflect.apply(target, context, args);
      },
    });
  }

  const field = makeField('smoke'), stage = backdrop('smoke'), count = 8;
  const geometry = slices(stage, field, count);
  const atlases = geometry.content.textures.map(texture => texture.image);
  const { width, height } = atlases[0];
  const region = { x: 0, y: 0, width, height };
  const blank = new Uint8Array(width * height * 4);
  const resident = await engine.createScene(geometry.content);
  const live = await engine.createScene({
    ...geometry.content,
    textures: [{ ...geometry.content.textures[0], editable: true, image: { width, height, data: blank } }],
    materials: geometry.content.materials.slice(0, geometry.originalCount + count),
  }, { editable: true });
  const native = await engine.createScene(stage, { volumes: [{ ...field.volume, density: undefined }] });
  for (const scene of [native, resident, live]) {
    scene.clearColor.fill(0);
    scene.envIntensity = 0;
  }
  const spawn = (scene: Scene) => Array.from({ length: count }, (_, i) =>
    scene.spawn(geometry.mesh, { position: geometry.position(i), materials: [geometry.originalCount + i] }));
  const residentSlices = spawn(resident);
  spawn(live);

  function draw(scene: Scene, read: boolean) {
    return new Promise<Uint8ClampedArray | null>((resolve, reject) => {
      requestAnimationFrame(now => {
        try {
          engine.frame(scene, camera, now);
          harness.frame++;
          resolve(read ? readCanvas(canvas) : null);
        } catch (error) {
          reject(error);
        }
      });
    });
  }

  const rows = [];
  let previous: Uint8ClampedArray | null = null;
  for (const phase of [0, 1, 2, 3, 0]) {
    densityCopies.length = 0;
    observeDensity = true;
    native.writeVolume(0, field.fields[phase]);
    observeDensity = false;
    await draw(native, false);
    const volumeBytes = densityCopies.reduce((sum, copy) => sum + copy.bytes, 0);
    const volumeSourceSpanBytes = densityCopies.reduce((sum, copy) => sum + copy.sourceSpanBytes, 0);
    const volumeFrameUploadBytes = engine.stats.uploadBytes;

    for (let i = 0; i < count; i++) resident.setMaterial(residentSlices[i], geometry.originalCount + phase * count + i);
    const reference = (await draw(resident, true))!;

    const edit = live.edit();
    edit.writeTextureRegion(0, region, atlases[phase].data);
    const committed = edit.commit();
    // Read the published frame in the draw callback, before the next browser presentation.
    const picture = await new Promise<{ pixels: Uint8ClampedArray; frames: number }>((resolve, reject) => {
      let frames = 0;
      const paint = (now: number): void => {
        try {
          engine.frame(live, camera, now);
          harness.frame++;
          frames++;
          if (edit.state === 'published') resolve({ pixels: readCanvas(canvas), frames });
          else if (frames < 30) requestAnimationFrame(paint);
          else reject(new Error('The atlas edit did not publish within 30 animation frames'));
        } catch (error) {
          reject(error);
        }
      };
      committed.catch(reject);
      requestAnimationFrame(paint);
    });
    const report = await committed;
    const match = diffImages(picture.pixels, reference, canvas.width);
    const changed = previous ? diffImages(reference, previous, canvas.width).pixels : null;
    const row = { phase, volumeBytes, volumeSourceSpanBytes, volumeFrameUploadBytes, densityCopyCalls: densityCopies.length, atlasBytes: report.uploadBytes, framesUntilPublished: picture.frames,
      differentPixels: match.pixels, maxCodeDifference: match.maxDiff, pixelsChangedFromPreviousPhase: changed };
    rows.push(row);
    check(`phase ${phase} replaces the density and matches the resident slices`,
      volumeBytes === 32_768 && volumeSourceSpanBytes === volumeBytes && report.uploadBytes === blank.byteLength && match.pixels === 0 && (changed === null || changed > 0),
      { phase, volumeBytes, volumeSourceSpanBytes, volumeFrameUploadBytes, atlasBytes: report.uploadBytes, maxCodeDifference: match.maxDiff, changedPixels: changed ?? 0 });
    previous = reference;
  }
  check('no GPU errors or late compiles', engine.stats.gpuErrors === 0 && engine.stats.lateCompiles === 0,
    { gpuErrors: engine.stats.gpuErrors, lateCompiles: engine.stats.lateCompiles });
  harness.stats.liveSmoke = { backend, glRenderer, slices: count, atlas: { width, height }, rows };
  harness.stats.checks = checks;
  finishChecks();
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
}

void main().catch(problem => fail(problem instanceof Error ? problem.message : String(problem)));
