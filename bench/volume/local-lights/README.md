# Corridor smoke local-light parity

The probe calls the timing fixture's backdrop, 32³ density generator and light placement builder at 1920 × 1080. It records full-frame RGB differences for the four smoke phases with 4, 16 and 64 lights. The check allows one display code per channel. Both frames must report the expected live light count, the requested culling mode, zero cluster overflow and exactly 32,768 bytes of density upload. The flat pass is also drawn once with each light muted at phase zero. A difference of more than one code in at least one pixel confirms that the light contributes to the flat reference.

Use a hardware WebGPU browser. On Linux, configure Chrome with the [GPU testing guide](../../../docs/development/gpu-testing.md). On a shared benchmark machine, hold its benchmark lock. Set `TMPDIR` to the intended scratch disk before creating the stage.

```sh
stage=$(mktemp -d)
node tools/build-package.ts --out "$stage/package"
npm pack "$stage/package" --quiet --pack-destination "$stage"
mkdir "$stage/unpacked"
tar -xzf "$stage/zorzajs-0.7.0-dev.tgz" -C "$stage/unpacked"
node --input-type=module -e '
  import { build } from "./tools/build.ts";
  await build({root: process.cwd(), outDir: process.argv[1],
    dirs: ["bench/volume", "examples/lifecycle"]});
' "$stage/site"
ln -s "$stage/unpacked/package/dist/src" "$stage/site/src"
ln -s "$stage/unpacked/package/dist/shaders" "$stage/site/shaders"
node tools/shot.ts --root "$stage/site" --mode plain --size 1920x1080 --frames 1 --timeout 150 \
  --page bench/volume/local-lights/index.html --out "$stage/smoke.png" > "$stage/parity.json"
```

The site serves the engine and shaders from the unpacked tarball at the paths consumed by the benchmark fixture. The image is a screenshot of the final clustered phase. GPU timing uses the separate [volume runner](../README.md).
