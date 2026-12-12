# Ground-mist shadow transport oracle

This untimed probe reuses the M12 scene's 52³ R8 bytes, box, opaque caster geometry, directional light and perspective camera. At 480 × 270 it samples a fixed pixel lattice. The CPU oracle reconstructs perspective rays, intersects the opaque boxes, clips the ray to the mist, and integrates clamped trilinear density. A geometric test towards the sun supplies hard visibility. Separate midpoint quadrature measures the density on the remaining path to the sun.

The comparison uses the change in linear red light between native shadowed and unshadowed renders. The attenuated opaque backdrop cancels because both renders use the same scene and extinction. View transmittance still weights every radiance sample along the ray. At each blocked sample the oracle integrates the in-scattered directional radiance that the geometry removes. Clear rays provide an independent support check. This leaves the native cascade filters and their edge falloff free to differ from the CPU's hard visibility.

The limits are fixed before hardware capture. At least 200 mist rays must yield a coarse-to-fine RMS deficit change of at most 0.003 in linear red. The oracle must predict a deficit of at least 0.02 on 20 or more rays. At least 80% of these must show a native deficit of 0.007 or greater, and the total mist-ray RMS error must stay at or below 0.035. At least 100 clear rays must agree across the two renders to within two display codes.

## Reproduce

```sh
stage=$(mktemp -d)
node --input-type=module -e '
  import { build } from "./tools/build.ts";
  await build({ root: process.cwd(), outDir: process.argv[1],
    dirs: ["src", "shaders", "bench/volume", "examples/lifecycle"] });
' "$stage/site"
for backend in webgpu webgl2; do
  node tools/shot.ts --root "$stage/site" --mode plain --size 480x270 \
    --page bench/volume/shadow-oracle/index.html --url-params "backend=$backend" \
    --frames 1 --out "$stage/$backend.png" > "$stage/$backend.json"
done
```

This checks Zorza's transport. For the third-party release decision and quality limits see the [M12 shadow comparison](../shadow-comparison.md).

## h3 result

Chrome 158 and the AMD Radeon AI Pro R9700 passed all five checks on each backend. The coarse and fine integrals differed by 0.000516 RMS across 560 mist rays. Both backends showed the predicted sign and minimum deficit on 186 of 187 strong rays. The deficit RMS was 0.00577 on WebGPU and 0.00575 on WebGL 2. All 320 clear rays matched exactly in display RGB. Both launches recorded zero GPU errors and late compiles.

The raw files behind this page are in the repository's history at commit [`734cc9fe`](https://github.com/Arkazzae/zorza.js/tree/734cc9fef09c4f27a6c1b619a8e006c64dad024d/bench/results), in `bench/results/070-volume-diagnostics/`.
