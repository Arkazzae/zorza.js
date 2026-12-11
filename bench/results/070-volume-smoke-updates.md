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

## Correctness gate counter

At 480 × 270 on h3, the unchanged WebGL 2 smoke quality lane reported 35,048 bytes per frame and rejected four frames. GPU errors and late compiles were both zero. Its assertion read the frame's total uploads. The four-frame average agrees with one frame at 41,204 bytes followed by three at 32,996 bytes in the probe. [Original failure](070-volume-diagnostics/smoke-webgl2-before-density-counter-h3.json)

The original failure's SHA-256 is `692833f11ad6280f978f92ad9e6422192ad045fcee89474ffc9f5653d9e79f76`. Both backend density writers return their R8 texel count to the scene's pending volume upload counter. The smoke check now reads the increase in that counter across the write. Frame upload stats still include the other resources. The comparison, error limits and GPU timing windows are unchanged.

The corrected quality lane reported 32,768 bytes and zero wrong-byte frames on both backends. All four WebGL 2 error vectors matched the original run exactly. The clustered WebGPU `lights4` lane reported the same 32,768 bytes. The fixed-density WebGL 2 glass lane reported zero live density bytes. The extension observations verify the counter scope. All four checks reported zero GPU errors and late compiles. [Corrected captures](070-volume-diagnostics/smoke-density-counter-after-h3.json)
