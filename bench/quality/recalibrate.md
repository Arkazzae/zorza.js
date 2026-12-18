# Replay the reference verdicts

After a complete quality run on both backends, keep its `summary.json`, `steps.json` and the matching `bench/.runs/q072-*/quality/{report.json,raw/models.json}` files. From the repository root, pass the directory that holds the summary.

```sh
node bench/quality/recalibrate.ts .shots/qualify-072 > .shots/recalculated.json
```

The report keeps the historical `g6-khronos-full` limits and verdicts under `original`. Each backend also gets a `fresh` calibration across all chunks. Each limit is the largest difference between three.js and Babylon.js on the 12 designated calibration models. The same tile rule judges all 51 models twice, including every launch of an unstable reference. The local result never replaces the historical one.

Read `backends.webgpu.changes` and `backends.webgl2.changes` for changes in overall verdict. `detailsChanged` also lists models whose groups, reference choices or notes changed. Each entry in `models` contains both full judgements.

Exit 0 means the historical verdicts reproduced, even if the two calibrations disagree. Exit 2 means missing or inconsistent evidence, or invalid arguments. The tool reads the stored measurements. The original qualification checks the PNGs.
