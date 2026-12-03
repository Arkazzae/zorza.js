# Render look parity

Frame size 1920×1080. Mean tolerance 6.17 and local tolerance 18.46.
Release resolution.

| Scene | Frame | zorza ↔ three.js | zorza ↔ Babylon.js | References | Verdict |
|---|---:|---:|---:|---:|---|
| static10k:fog=1 | 60 | 1.33 / 13.17 | 2.97 / 15.12 | 2.98 / 14.68 | agrees |
| static10k:fog=1 | 180 | 1.47 / 14.81 | 2.79 / 12.68 | 2.88 / 13.39 | agrees |
| static10k:fog=1 | 420 | 1.35 / 15.80 | 2.78 / 13.80 | 2.93 / 15.81 | agrees |
