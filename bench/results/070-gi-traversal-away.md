# Diffuse GI root-slab rejection follow-up

With a positive minimum hit distance, a ray that starts outside one axis of a mesh's root bounds and points further away cannot enter that root. Rejecting that case before the slab divisions preserves the scalar traversal's numerical rules for all remaining rays. Rays that allow hits behind their origin still follow the existing slab test.

The same standalone Node 26.13.0 room probe ran four fresh processes in ABBA order, comparing the scalar BVH traversal against the scalar traversal plus this root-slab test. It measured 300 updates per variant after warmup. The median was 6.724 → 6.168 ms (−8.3%) and p99 was 9.118 → 8.691 ms (−4.7%). Every irradiance buffer, distance moment and update record matched the pre-change solve. The digest remained `8aaab4d212ebbbf6bb2b5d014bebb94d050646aa1a528f397544734de030d285`. [CPU samples](070-gi-traversal-away/cpu-away.jsonl)

The installed package was built independently on h3 with SHA-256 `bde18ed06366152de7bc6fe20e7ede7bd5ece71a2f0fc75a7b9fa503b1e52cea`. Focused producer and independent reference tests passed 10/10. The regression test exercises forward intervals pointing away and signed hit distances before the ray origin. A separate differential check compared 32,768 mixed transformed hit queries, including duplicate ties, parallel axes, both query modes and near intervals before and after the origin. Hit status, mesh, distance, triangle and face orientation all matched. [Reproduced package build and focused tests](070-gi-traversal-away/build-away.log)

## Installed measurements

The two WebGPU launches' median solves were 7.05 and 6.90 ms, compared with 6.95 and 6.85 ms for the scalar traversal. The browser CPU timing did not reproduce the Node gain. The two DDGI pairs passed the diagnostics, motion quality checks and launch telemetry. DDGI led both in fenced service and worst first frame, so the extra root-slab test was dropped from the producer.

| Launch order | Extra slab test fenced service | DDGI fenced service | Extra test / DDGI worst first frame | Extra test / DDGI frame p99 |
| --- | ---: | ---: | ---: | ---: |
| Zorza → DDGI | 1089.8 ms | 1069.0 ms | 9.2 / 3.7 ms | 16.8 / 16.8 ms |
| DDGI → Zorza | 1121.4 ms | 1080.4 ms | 8.8 / 3.7 ms | 16.8 / 16.8 ms |

Cells give the min–max fenced service sum for 60 frames, then the min–max first-frame service, all in ms. [First pair](070-gi-traversal-away/eligibility-e.json) · [Reverse pair](070-gi-traversal-away/eligibility-f.json)

| Motion state | Extra slab test total / first | Pinned DDGI total / first |
| --- | ---: | ---: |
| Red partition | 233.5–237.8 / 8.5–8.6 | 212.1–214.6 / 3.5–3.7 |
| Red shutter | 231.7–238.7 / 8.4–8.6 | 212.7–213.8 / 3.7 |
| Blue partition | 208.6–212.5 / 8.3–8.4 | 214.8–220.8 / 3.6–3.7 |
| Blue open | 201.6–214.0 / 8.2–8.4 | 217.2–218.5 / 3.5–3.6 |
| Red restored | 210.5–222.3 / 8.8–9.2 | 212.2–212.7 / 3.3 |

All three installed Zorza runs passed 13 checks with zero late compiles and GPU errors. Receiver observations and ordered ray counts were identical within each backend. Both WebGPU and WebGL 2 full snapshots matched the scalar traversal byte for byte. All five transitions still responded and settled by frame two. WebGL 2 median solve was 6.55 → 6.10 ms, with 16.8 ms steady GI frame p99 in both launches. [WebGPU snapshot](070-gi-traversal-away/away-a.png) · [WebGL 2 snapshot](070-gi-traversal-away/away-gl.png)
