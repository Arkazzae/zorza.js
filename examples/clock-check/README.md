# Rain clock

Build with `node tools/build.ts` and serve with `node tools/serve.ts --root dist --mode plain --port 4217`. Open `/examples/clock-check/index.html`. The example starts silently. Press M for sound, Space for pause or resume, and use the sliders to seek and change gain. Add `?ease=0` to remove the camera's speed curve while keeping the rain, lighting and audio cues fixed.

The clock uses one looping audio element and samples its playhead on each presentation. Muting or taking gain to zero anchors the silent timeline to `performance.now()`. A hidden tab suspends both paths. Returning only resumes playback if the user left it running.

## Capture

Open `?capture=1` to suppress controls, sound and the animation loop. The page draws the first frame and sets `globalThis.__zorza.ready`. Call `globalThis.renderFrame(i)` for integer indices 0 through 2111. Read the canvas in the same task as the draw. Each image starts at `i / 24` seconds. The 88-second endpoint belongs to the next loop.

To save the same synthetic PCM that the live player uses, run this from the repository root. The command refuses to overwrite an existing file.

```sh
node --input-type=module -e "import { writeFileSync } from 'node:fs'; import { soundtrack } from './examples/clock-check/soundtrack.ts'; writeFileSync('rain-clock.wav', soundtrack(), { flag: 'wx' })"
```

One picture spans 2,000 stereo PCM frames. The uncompressed track contains 4,224,000 stereo frames at 48 kHz. Image encoding and muxing belong to the capture application.

## Verify

```sh
node --test test/examples/clock.test.ts
for backend in webgpu webgl2; do
  node tools/shot.ts --page examples/clock-check/index.html \
    --url-params "backend=$backend&verify=1" --frames 2
done
```

The verification page renders the entire sequence at 256 × 144, checks the decoded track format and compares eight readbacks against irregular presentation times. It reports its checks before the harness starts counting the two final animation callbacks. The Node tests cover all 2,112 camera samples, transport transitions and superseded play requests.
