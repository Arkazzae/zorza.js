# HLOD experiment

A town of 576 unique buildings in 16 districts, seen from far. It compares each building's own coarse cut with one proxy per district, both cut at one pixel of error. The decision is in the [record](../../docs/development/experiments/hlod.md).

Run `node tools/build.ts`, then `node tools/shot.ts --page examples/hlod-experiment/index.html --size 1920x1080 --url-params "backend=webgpu&mode=proxy"`. `mode` is `individual` or `proxy`; `distance` moves the camera and sets the error.
