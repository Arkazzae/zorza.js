# RFC 16: Text and user interface (`src/text/`, `src/ui/`)

HTML anchors (`src/ui/anchors.ts`) are already built and shipped. Engine-drawn text and a canvas UI tree are lower-priority RFCs because HTML over the canvas with projected anchors already handles most HUD and label needs cleanly.

## Built: HTML anchors (`src/ui/anchors.ts`)

Anchors attach to world points or instance-local offsets using §15 handles (`addAnchor`, `addInstanceAnchor`, `setAnchorPosition`, `removeAnchor`). Once per frame after `renderFrame`, the engine projects all active anchors into `scene.anchors.out` (`ANCHOR_FIELDS = 4`: CSS `x`, `y`, view depth, and visibility) with no allocations and no DOM calls, independent of DPR or render scale.

An optional DOM helper (`createAnchorElements`, `bindAnchorElement`, `applyAnchorElements`) only updates `translate3d` when an anchor moves past `threshold` (`0.1` CSS px) or flips visibility. Measured projection accuracy is within `0.25` CSS px in Node, `0.0001` CSS px in the browser, and `0.43` CSS px against rendered marker centroids. Projecting 5,000 anchors takes `0.11 ms` in Node.

## Planned: Engine-drawn text and UI

### Rendering

Engine UI will draw in a single pass inside the `overlay` frame slot after the output pass, at native canvas resolution in display-referred premultiplied sRGB. One instanced-quad pipeline covers solid rectangles, rounded rectangles, glyphs, images, and nine-slices using fragment clip-rect indexing, which gives one draw call per atlas page and zero JS work when the UI hasn't changed. World-anchored labels draw in this pass so they stay crisp (Decision 3); lit 3D world text comes later.

### Text

The repository won't bundle a font file. Default CSS stacks handle system UI and monospace text (Decision 1), with support for caller-loaded font bytes once opaque-origin loading is verified. The browser's 2D canvas rasterizes glyphs into a shelf-packed 8-bit coverage atlas with `preload` support (Decision 2), with an SDF variant for scaled text.

Grapheme clustering uses `Intl.Segmenter`. Version 1 targets LTR scripts without complex shaping and fails visibly on RTL or complex scripts rather than misrendering them. Numeric and codepoint setters (`setNumber`, `setCodes`) avoid per-frame string allocations.

### Retained tree and input

The UI tree will live in flat SoA arrays addressed by handles, with dirty-tracked subtree layout covering row/column flex, absolute and anchored positioning, scroll containers, DPR times UI scale, and safe areas. Styling is plain data plus one neutral built-in theme, and widgets include virtualized lists and a multi-line code editor whose tokenizer callback comes from the game.

Input hooks into `src/input` claims. Text entry uses a hidden native `<input>` for IMEs, mobile keyboards, and clipboard access, falling back to an in-memory buffer if clipboard access is denied. Canvas-drawn UI won't include screen-reader support (Decision 4); use HTML over anchors whenever accessibility matters.
