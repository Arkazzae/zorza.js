# RFC 16: Text and user interface (`src/text/`, `src/ui/`)

**Status:** HTML anchors (`src/ui/anchors.ts`) are built. Engine-drawn text and UI are low-priority RFCs (HTML over canvas with anchors is the primary workflow).

## Built: HTML anchors (`src/ui/anchors.ts`)

- World or instance-local offset anchors addressed by §15 handles (`addAnchor`, `addInstanceAnchor`, `setAnchorPosition`, `removeAnchor`).
- Projected once per frame after `renderFrame` into `scene.anchors.out` (`ANCHOR_FIELDS = 4`: CSS `x`, `y`, view depth, visibility) with zero allocations and zero DOM calls, independent of DPR or render scale.
- Optional DOM helper (`createAnchorElements`, `bindAnchorElement`, `applyAnchorElements`) updates `translate3d` only when moved past `threshold` (`0.1` CSS px) or visibility flips.
- Measured accuracy: ≤ `0.25` CSS px (Node), ≤ `0.0001` CSS px (browser), ≤ `0.43` CSS px against rendered marker centroids; 5,000 anchors project in `0.11 ms` (Node).

## Planned: Engine-drawn text and UI

### Rendering
- Single UI pass in the `overlay` frame slot after the output pass at native canvas resolution in display-referred premultiplied sRGB.
- One instanced-quad pipeline covering solid rectangles, rounded rectangles, glyphs, images, and nine-slices with fragment clip-rect indexing (`1` draw call per atlas page; `0` JS work when unchanged).
- World-anchored labels draw in the UI pass for sharpness (Decision 3); lit 3D world text later.

### Text
- No font bundled in repo; default CSS stacks (Decision 1), plus caller-loaded font bytes (opaque-origin loading must be verified first).
- Browser 2D canvas rasterizes glyphs into a shelf-packed 8-bit coverage atlas with `preload` support (Decision 2; SDF variant for scaled text).
- Grapheme clustering via `Intl.Segmenter`. v1 targets LTR scripts without complex shaping (RTL/complex scripts fail visibly).
- Zero per-frame string allocations via numeric/codepoint setters (`setNumber`, `setCodes`).

### Retained tree & input
- Flat SoA handle-addressed tree with dirty-tracked subtree layout (row/column flex, absolute/anchors, scroll containers, DPR × UI scale, safe areas).
- Plain-data styling plus one neutral built-in theme; widgets include virtualized lists and a multi-line code editor (game supplies tokenizer callback).
- Input integrates with `src/input` claims; text entry uses a hidden native `<input>` for IME, mobile keyboards, and clipboard (in-memory fallback if clipboard is denied).
- No screen-reader support for canvas-drawn UI (Decision 4; use HTML + anchors when accessibility is required).
