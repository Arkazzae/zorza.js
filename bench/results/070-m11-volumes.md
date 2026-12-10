# 0.7.0 milestone 11 volume pass development

The initial browser fixture checked a homogeneous emissive volume viewed from outside, a camera inside the box, an opaque pillar that clips the march, and an odd-pitch density write to the far corner of a 7 × 5 × 3 texture. Apple M5, Chrome 158.0.8127.36, WebGPU and WebGL 2, low and medium tiers. Both projections showed RGB [191, 83, 45] at the centre, matching Beer–Lambert integration through a 2 m column to display quantization. Covered pixels showed [0, 188, 0]. The 3 × 2 × 2 region added 12 bytes to the frame's upload count. The fixture reported zero GPU errors and late compiles.

The weather-map example exercised two visible density boxes, scrolling detail, HDR fog, and a perspective safe area on both backends. Tests can run through `node tools/shot.ts --page examples/volume-check/index.html --mode plain --size 400x320 --frames 2` and `node tools/shot.ts --page examples/weather-map/index.html --mode plain --size 960x640 --frames 3`; set `--url-params backend=webgl2` for WebGL 2. Run `node --test test/render/volume-density.test.ts` for the CPU/API upload checks.

On the Linux hardware runner, `taa=1` exercised the volume's reprojected low-resolution history on both backends. `shadow=1` verified directional cascades in both projections: a shaft probe fell from 244–245 to 0 in the medium tier. The low tier kept the unshadowed result exactly and reported that volume shadow maps were unavailable.

The medium-tier `locals=1` browser fixture passed on both Mac backends. At 4, 16 and 64 lights the red probe was 126 inside the cone, and zero outside it and after zeroing the light layer. Clustered WebGPU produced the same sample as its flat walk. Matched GPU timing and the cloud-bank point-light reference remain pending.

The medium-tier `glass=1` browser fixture placed clear and rough panes in front of, inside and behind an emissive smoke box with absorptive transmission. The respective red probes were 95, 172 and 200 on Mac WebGPU and 96, 173 and 201 on WebGL 2 for both panes. The combined volume, local-light, shadow and glass runs passed 20 checks per backend with zero GPU errors and late compiles. Reference images for the glasshouse and the matched performance row remain pending.

M11 release qualification is pending the representative cloud and smoke fixtures, coverage of blended surfaces by foreground volume, and the paired browser GPU gate. The M12 shadows row still needs timing against the reference godrays pass and cascade-transition image checks.
