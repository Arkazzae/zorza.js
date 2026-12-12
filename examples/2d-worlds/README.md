# Two worlds drawn from data

The sandbox and the larger terrain share a 2D engine. The simulation changes values in a grid. The renderer maps the values to colours and uploads the tiles that changed.

## Run locally

From the repository root, run `node tools/build.ts`, then `node tools/serve.ts --mode plain`. Open [the sandbox](http://localhost:4180/examples/2d-worlds/index.html) or [the terrain](http://localhost:4180/examples/2d-worlds/index.html?world=artillery). Add `backend=webgpu` or `backend=webgl2` to the query string to select the renderer.

## What to try

- **Sandbox.** Drag across the 448 × 252 board. Switch between Matter, Temperature and Flow to see the same world through a palette, a scalar field and arrow batches. Toggle Lava glow in Matter view.
- **Artillery.** The 8192 × 2048 terrain spans multiple texture pages. Watch the minimap and labels while the terrain changes. The example uses a fixed step for physics and marks the changed tiles for upload.
- **Both worlds.** Scroll to zoom around the pointer. Fit view restores the framing. Pause stops the simulation. Save PNG captures the current world.

## How to check it

The [source](main.ts) includes two modes for automated checks. Add `fixture=1` for the rendering checks or `exercise=1` to drive the selected world through a repeatable sequence. Run them separately. See the [2D API](../../docs/reference/api/2d.md) for formats, dirty regions and capture, and [GPU testing](../../docs/development/gpu-testing.md) for the page runner.
