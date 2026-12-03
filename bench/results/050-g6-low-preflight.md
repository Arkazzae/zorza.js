# G6 low-tier glass preflight on Apple M5

The attempt used revision `e890c53` on December 3, 2026, from 20:06:32 to 20:11:36 CET. It requested one attenuating sphere at 2560×1664, five interleaved pairs and uncapped rendering.

```sh
node tools/bench.ts --suite render --scenes 'glass:count=1' \
  --engines 'zorza:tier=low&opaqueColor=exact,zorza:tier=low&opaqueColor=previous' \
  --res 2560x1664 --strict --quiet-wait 300 --reps 5 --uncapped-only \
  --out 050-g6-glass-split-low
```

The strict preflight exhausted the 300-second quiet window and exited with code 2 before calibration or timed launches. All 82 waiting checks reported foreign CPU use above the 0.5-core limit, ranging from 0.59 to 7.56 cores. The log reported pre-launch GPU use above the 10% limit in 32 of those checks, ranging from 11% to 20%. The final check reported 1.23 foreign CPU cores and 16% GPU use.

There were zero qualified pairs. The low-tier decision under the [G6 threshold](../../docs/design/20-custom-shaders.md#g6-benchmark-and-tier-decision) remains open.
