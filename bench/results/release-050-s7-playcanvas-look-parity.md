# Render look parity

Frame size 1920×1080. Mean tolerance 6.17 and local tolerance 18.46.
Release resolution.

| Scene | Frame | playcanvas-webgpu ↔ three.js | playcanvas-webgpu ↔ Babylon.js | References | Verdict |
|---|---:|---:|---:|---:|---|
| static10k:fog=1 | 60 | 2.75 / 15.37 | 4.27 / 14.63 | 2.98 / 14.68 | agrees |
| static10k:fog=1 | 180 | 2.69 / 17.14 | 3.89 / 12.33 | 2.88 / 13.39 | agrees |
| static10k:fog=1 | 420 | 2.56 / 18.26 | 3.86 / 14.07 | 2.93 / 15.81 | agrees |
