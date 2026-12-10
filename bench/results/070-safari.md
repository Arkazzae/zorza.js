# Safari WebGL 2 smoke check

Safari 27.0 on macOS 27.0 (build 26A428, Apple M5) ran seven repository fixtures from `133dbf1`. Each page requested WebGL 2 through its backend option and completed without a harness error. SafariDriver read the page's final result. The volume and safe-area fixtures used their default settings.

| Fixture | Result |
| --- | --- |
| [Data textures](070-safari/2d-data-check.json) | All four formats matched the CPU reference exactly. |
| [Shapes](070-safari/2d-shape-check.json) | All 21 pixel and ordering probes passed. |
| [Sprite hooks](070-safari/2d-hook-check.json) | Eight probes passed. |
| [Render targets and capture](070-safari/2d-target-check.json) | Nine probes passed. |
| [Bloom](070-safari/2d-bloom-check.json) | HDR glow rendered with nine passes. Switching it off restored the original target bytes. |
| [Volume](070-safari/volume-check.json) | Seven medium-tier probes passed, including opaque depth, strided uploads and the view from inside the box. |
| [Safe-area framing](070-safari/safe-area-check.json) | Four probes passed across the two projections. |

With the later `93ee731` candidate, the same browser passed 26 checks in the combined medium-tier fixture. Clear and rough glass, cascaded shadows, local lights and fading of alpha-blended and additive meshes and particles ran together. The fixture reported zero GPU errors and late compiles. [Combined volume fixture](070-safari/volume-extensions.json)
