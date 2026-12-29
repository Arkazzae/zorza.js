# Video textures

`zorzajs/video` makes a scene texture follow a video. From 0.9.0, on WebGPU and WebGL 2. The engine never imports it.

```ts
import { createVideoTexture } from 'zorzajs/video';

const blank = { width: 640, height: 360, data: new Uint8Array(640 * 360 * 4) };
const scene = await engine.createScene({
  meshes: [wall],
  textures: [{ usage: 'color', image: blank }],
  materials: [{ name: 'screen', unlit: true, colorTexture: 0 }],
});
const screen = createVideoTexture(engine, scene, 0, document.querySelector('video')!);
```

## `createVideoTexture`

`createVideoTexture(engine, scene, texture, video): VideoTexture` makes texture number `texture` of `SceneContent.textures` follow `video`.

The texture is an uncompressed picture with usage `'color'` or `'emissive'`, in sRGB. It keeps its size and holds what you gave it until the first frame. A texture with mipmaps gets new ones for every frame.

`video` is an `HTMLVideoElement` that you play, pause and seek, or `'frames'` for WebCodecs frames you push.

A frame is copied when the scene is next drawn after the video presented it. A paused or ended video costs nothing. A video of another size is scaled to the texture on a CPU canvas.

Firefox on WebGPU copies through a canvas, as its queue takes no video or `VideoFrame`. In Firefox 161 a new 1280 × 720 picture cost 4 ms of CPU that way, measured on one desktop computer.

It throws for a destroyed engine or scene, and for a texture that is not such a picture. It also throws where the browser lacks `requestVideoFrameCallback` and you give an element.

## `VideoTexture`

<!-- members: zorzajs/video VideoTexture -->
| Member | Meaning |
| --- | --- |
| `status` | `'waiting'` until a frame was copied, then `'playing'`, `'paused'` or `'ended'` as the element is. `'refused'` for another origin without CORS |
| `uploads` | Frames copied so far |
| `push` | `push(frame: VideoFrame)`: the next drawn frame of the scene copies it. The engine closes it, at the copy or when a later one replaces it |
| `destroy` | Stops following. The texture keeps its last picture. `scene.destroy()` does this too |

`push` throws for a texture that follows an element, and after `destroy`. It closes the frame in both cases.

A video from another origin needs CORS headers and `crossOrigin` set before `src`. Without them `onError` hears why once.

## `VideoPicture`

The type of what is copied into a texture: `HTMLVideoElement | VideoFrame | OffscreenCanvas`.
