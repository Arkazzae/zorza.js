# Safari WebGL 2 smoke check

Safari 27.0 on macOS 27.0 (build 26A428, Apple M5) ran seven repository fixtures from `133dbf1`. Each page requested WebGL 2 through its backend option and completed without a harness error. SafariDriver read the page's final result. The volume and safe-area fixtures used their default settings.

| Fixture | Result |
| --- | --- |
| Data textures | All four formats matched the CPU reference exactly. |
| Shapes | All 21 pixel and ordering probes passed. |
| Sprite hooks | Eight probes passed. |
| Render targets and capture | Nine probes passed. |
| Bloom | HDR glow rendered with nine passes. Switching it off restored the original target bytes. |
| Volume | Seven medium-tier probes passed, including opaque depth, strided uploads and the view from inside the box. |
| Safe-area framing | Four probes passed across the two projections. |

With the later `93ee731` candidate, the same browser passed 26 checks in the combined medium-tier fixture. Clear and rough glass, cascaded shadows, local lights and fading of alpha-blended and additive meshes and particles ran together. The fixture reported zero GPU errors and late compiles.

The raw files behind this report are in the repository's history at commit `12ae0d53677d10baee14298b05f870e00b20657f`, in `bench/results/070-safari/`.
