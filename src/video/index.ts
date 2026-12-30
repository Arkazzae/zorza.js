// Package entry of `zorzajs/video`: a scene texture that follows a video. Nothing of it is part of `zorzajs`.
//
// A frame is copied when it has arrived and the scene is drawn: requestVideoFrameCallback marks each frame the element
// presents (and 'loadeddata', 'seeked' and 'resize' mark the changes it does not), and `push` hands over a VideoFrame.
// So a paused or ended video costs nothing, and a frame nobody draws is never copied. The copy itself is each
// backend's: copyExternalImageToTexture and the mip pipeline on WebGPU, texSubImage2D and generateMipmap on WebGL 2.
// A WebGPU queue may refuse a video as the source (Firefox: a TypeError); that engine's pictures then go through a canvas.

import { fail } from '../core/assert.ts';
import type { HeldTextures } from '../render/texture-holders.ts';
import type { Engine, Scene } from '../engine.ts';
import type { Gl } from '../gpu/gl.ts';
import type { GlTexture } from '../gpu/resources.ts';
import { addFrameHook } from '../render/frame-hooks.ts';
import type { GlRenderScene } from '../render/gl/scene.ts';
import type { Renderer } from '../render/renderer.ts';
import { createGlCopy } from './gl.ts';
import { createCopy } from './webgpu.ts';

/** What a backend copies: a picture of the texture's own size. */
export type VideoPicture = HTMLVideoElement | VideoFrame | OffscreenCanvas;

// Learnt from the first refusal rather than the browser's name, so a browser that starts taking videos is used as it is.
const throughCanvas = new WeakSet<Engine>();

/** A scene texture that follows a video. */
export interface VideoTexture {
  /**
   * - 'waiting': no frame was copied yet; the texture holds what the scene was created with.
   * - 'playing', 'paused', 'ended': as the element is; with 'frames', 'playing' once a frame was copied.
   * - 'refused': the video is from another origin without CORS. Reported once to onError, and not tried again.
   */
  readonly status: 'waiting' | 'playing' | 'paused' | 'ended' | 'refused';
  /** Frames copied into the texture so far. */
  readonly uploads: number;
  /**
   * With 'frames': the frame the next drawn frame of the scene copies, scaled to the texture's size. The engine owns it
   * and closes it, at the copy or when a later one replaces it. Throws for a texture that follows an element.
   */
  push(frame: VideoFrame): void;
  /** Stops following; the texture keeps its last picture. A second call does nothing; destroying the scene does it too. */
  destroy(): void;
}

/**
 * Makes `texture` of `scene` follow `video`: a picture texture of the scene (usage 'color' or 'emissive', sRGB), of the
 * size you want the video at, holding what to show before the first frame. Frames of another size are scaled to it. A
 * texture with mipmaps gets them for every frame.
 *
 * @param texture Its index in SceneContent.textures.
 * @param video An element you play, pause and seek, or 'frames' for VideoFrames you push.
 * @example
 * const screen = createVideoTexture(engine, scene, 0, document.querySelector('video')!);
 */
export function createVideoTexture(engine: Engine, scene: Scene, texture: number, video: HTMLVideoElement | 'frames'): VideoTexture {
  const where = `createVideoTexture: texture ${String(texture)}`;
  if (engine.destroyed) fail('createVideoTexture: the engine was destroyed');
  if (scene.destroyed) fail('createVideoTexture: the scene was destroyed');
  const core = scene.internal, webgl = engine.backend === 'webgl2';
  const target = core.textures[texture] as (GPUTexture | GlTexture) | undefined;
  if (target === undefined) fail(`${where} is not a texture of the scene`);
  const format = webgl ? (core as unknown as GlRenderScene).textureFormats[texture] : (target as GPUTexture).format;
  if (core.viewTargets.some((t) => t.index === texture) || 'writeLayer' in target || format !== 'rgba8unorm-srgb') {
    fail(`${where} must be an uncompressed sRGB picture (usage 'color' or 'emissive'), not ${format}`);
  }
  if (video !== 'frames') {
    if (typeof video !== 'object' || video === null || typeof video.addEventListener !== 'function') fail(`${where}: video must be an HTMLVideoElement or 'frames'`);
    if (typeof video.requestVideoFrameCallback !== 'function') fail(`${where}: this browser has no requestVideoFrameCallback; give 'frames' and push VideoFrames`);
  }
  const element = video === 'frames' ? null : video;
  const { width, height } = target;

  let uploads = 0, stopped = false, refused = false, reported = false, due = true, request = 0;
  let pushed: VideoFrame | null = null;
  let canvas: OffscreenCanvas | null = null;
  let copy: ((picture: VideoPicture) => boolean) | null = null;
  let report: (message: string) => void = (message) => console.error('[zorza]', message);

  const presented = (): void => {
    due = true;
    request = element!.requestVideoFrameCallback(presented);
  };
  const changed = (): void => { due = true; };
  const events = ['loadeddata', 'seeked', 'resize'] as const;

  /** `picture` of w × h into the texture; false to try again at the next frame. */
  function upload(picture: HTMLVideoElement | VideoFrame, w: number, h: number): boolean {
    try {
      let direct = w === width && h === height && !throughCanvas.has(engine);
      if (direct) {
        try {
          if (!copy!(picture)) return false;
        } catch (error) {
          if (!(error instanceof TypeError)) throw error;
          throughCanvas.add(engine);
          direct = false;
        }
      }
      if (!direct) {
        canvas ??= new OffscreenCanvas(width, height);
        // A CPU canvas: Chrome's WebGPU copy of an accelerated one gives black on Linux with Vulkan.
        const ink = canvas.getContext('2d', { willReadFrequently: true })!;
        // In place of the last frame, not over it: a frame can be transparent.
        ink.globalCompositeOperation = 'copy';
        ink.drawImage(picture, 0, 0, width, height);
        if (!copy!(canvas)) return false;
      }
      uploads++;
      if (core.materials.maskTextures?.has(texture)) core.materials.shadowsStale = true;
    } catch (error) {
      // An element that has presented nothing yet has no picture to hand over, whatever its readyState says (Chrome on
      // WebGPU).
      const { name, message } = error as Error;
      if (picture === element && (name === 'OperationError' || name === 'InvalidStateError')) return false;
      // Another origin's video without CORS: the browser never lets its pixels be read, so it is not tried again.
      refused = name === 'SecurityError';
      if (!reported) {
        reported = true;
        report(refused
          ? `${where}: the video is from another origin without CORS, so its frames cannot be used; serve it with Access-Control-Allow-Origin and set crossOrigin = 'anonymous'`
          : `${where}: a video frame could not be copied: ${message}`);
      }
    }
    return true;
  }

  // The copy is built for this texture's size and format: an edit may neither release nor replace it until destroy().
  const held = (core.textures as HeldTextures).holders ??= [];
  const holder = { texture, what: 'a video texture (createVideoTexture)', follows: false };
  held.push(holder);
  const stop = addFrameHook(core, (backend) => {
    if (refused || (element === null ? pushed === null : !due || element.readyState < 2 || element.videoWidth === 0)) return;
    if (copy === null) {
      const to = webgl ? (backend as Gl).onError : (backend as Renderer).gpu.onError;
      if (to !== null) report = to;
      copy = webgl ? createGlCopy(backend as Gl, target as GlTexture) : createCopy(backend as Renderer, target as GPUTexture);
    }
    if (element !== null) due = !upload(element, element.videoWidth, element.videoHeight);
    else if (upload(pushed!, pushed!.displayWidth, pushed!.displayHeight)) {
      pushed!.close();
      pushed = null;
    }
  }, () => {
    // splice(-1) would take another holder, so a second call must find nothing to do.
    const at = held.indexOf(holder);
    if (at >= 0) held.splice(at, 1);
    stopped = true;
    // A VideoFrame holds decoder memory until it is closed.
    pushed?.close();
    pushed = null;
    canvas = null;
    if (element === null) return;
    element.cancelVideoFrameCallback(request);
    for (const type of events) element.removeEventListener(type, changed);
  });
  if (element !== null) {
    for (const type of events) element.addEventListener(type, changed);
    request = element.requestVideoFrameCallback(presented);
  }

  return {
    get status() {
      if (refused) return 'refused';
      if (uploads === 0) return 'waiting';
      return element === null ? 'playing' : element.ended ? 'ended' : element.paused ? 'paused' : 'playing';
    },
    get uploads() { return uploads; },
    push(frame) {
      if (element !== null || stopped) {
        frame.close();
        fail(element !== null
          ? `${where}: push takes frames for 'frames' only; this texture follows its video element`
          : `${where}: push: this video texture or its scene was destroyed`);
      }
      pushed?.close();
      pushed = frame;
    },
    destroy: stop,
  };
}
