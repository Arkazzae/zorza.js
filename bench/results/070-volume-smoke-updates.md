# Corridor smoke update comparison

The existing M11 comparison answers how much GPU rendering work the live native volume needs against an equally accurate, resident slice stack. A comparison of two live density updates has a separate measurement scope. The native lane writes one 32³ R8 field before every draw. The slice lane uploads four RGBA8 atlases during scene creation and selects a texture phase by changing slice materials during the frame. It can still update instance data. Its density texture writes occur during scene creation. Both lanes use four prepared density phases. [Existing M5 diagnostic](070-volume-diagnostics.md#dynamic-smoke-and-linux-supplement) · [Release gate](../../docs/development/plan-0.7.0.md#performance-gates)

## What the timer covers

| Measurement | Included in the existing smoke row |
| --- | --- |
| WebGPU busy | Union of the instrumented render and compute pass intervals for the whole engine frame, including the split main pass and final output. The native `queue.writeTexture()` runs before drawing. Transfer timing needs separate instrumentation. |
| WebGL 2 elapsed | Hardware elapsed query around the frame callback, which submits the native texture write and draws within the same query. It provides no separate transfer duration and excludes the JavaScript cost of preparing or making the call. |
| First-frame and warmed CPU | Wall time in the frame callback, including native upload submission or the resident material switches. It excludes scene creation, atlas construction and GPU completion. |
| Density traffic | The native lane checks that each written frame reports 32,768 R8 bytes. The resident slice control has no per-frame density texture transfer. |

## Live atlas observation

The [independent probe](../volume/live-smoke/README.md) uses the same eight slices and alternates the same density phases at 480 × 270. It writes the complete RGBA8 atlas to one existing texture through the scene edit API. The 102 × 102 atlas includes padding and one unused tile, so this full upload requires 41,616 bytes per phase. The native 32³ update requires 32,768 bytes. Both figures are logical texture payloads with the atlas’s tile padding included. The probe also verifies that the native copy uses a tightly packed 32,768-byte source span, including any stride bytes at the API boundary. The probe prepares the atlas bytes in advance and waits for each edit to publish.

On h3, Chrome 158 and the AMD Radeon AI Pro R9700 passed all seven checks on each backend. Every phase matched the resident slices pixel for pixel on its first published frame. The final phase repeated the opening field after three changes. The native WebGL 2 frame counter reported 41,204 bytes in the first frame and 32,996 bytes in the four later frames, while the observed density copy stayed at 32,768 bytes. [Captured assertions and counters](070-volume-diagnostics/live-smoke-uploads-h3.json)

This probe checks upload bytes and published pixels. Sustained cadence and GPU or end-to-end timing of both live paths require a separate measurement. The official matched-error timing protocol and renderer code are unchanged.
