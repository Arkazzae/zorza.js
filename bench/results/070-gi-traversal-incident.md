# Diffuse GI scalar incident colour

The experiment keeps the three incident colour channels in scalar doubles during one ray's bounce. It removes the typed-array clear and copy from the ray loop and leaves the light, channel and floating-point accumulation order intact. Each solve still starts rays with zero incident colour and copies the hit material's emission before visiting lights.

The standalone h3 room probe reported 6.436 → 5.912 ms (−8.1%) median and 8.799 → 8.059 ms (−8.4%) p99 in the counterordered comparison. Four fresh processes each completed two warmups and three measured room runs for 300 timed updates per version. The joint digest of irradiance, visibility and ordered update records matched at `8aaab4d212ebbbf6bb2b5d014bebb94d050646aa1a528f397544734de030d285`. [CPU samples](070-gi-traversal-incident/cpu-incident.jsonl)

The independently built installed package SHA-256 was `27fa2689bee4a625d5afde18e7fff2cefbd0469b9a7139d8bc9e84a8859eb4ee`. The focused producer and independent reference suite passed 10/10. [Package build and tests](070-gi-traversal-incident/build-incident.log)

## Installed measurements

The WebGPU diagnostic CPU solve totals improved from 351.2 and 352.9 ms with scalar traversal alone to 325.4 and 324.1 ms with scalar incident colour. Per-step medians were 6.95 → 6.60 and 6.85 → 6.55 ms. Upload submission totalled 2.3 and 2.0 ms across the 50 updates in each launch. Paired quality and launch telemetry passed in both orders.

| Launch order | Zorza fenced service | DDGI fenced service | Zorza / DDGI worst first frame | Zorza / DDGI frame p99 |
| --- | ---: | ---: | ---: | ---: |
| Zorza → DDGI | 1053.5 ms | 1074.5 ms | 8.1 / 3.8 ms | 16.8 / 16.8 ms |
| DDGI → Zorza | 1105.5 ms | 1080.8 ms | 8.9 / 4.0 ms | 16.8 / 16.8 ms |

One pair favoured each engine. Zorza's mean fenced service was 1079.5 ms, compared with 1077.7 ms for DDGI, and DDGI led both first-frame measurements. [First pair](070-gi-traversal-incident/eligibility-g.json) · [Reverse pair](070-gi-traversal-incident/eligibility-h.json)

Cells give the min–max fenced service sum for the 60 frames of each transition, then the min–max first-frame service, all in ms.

| Motion state | Zorza total / first | Pinned DDGI total / first |
| --- | ---: | ---: |
| Red partition | 220.3–230.8 / 8.1 | 214.3–216.1 / 3.6–4.0 |
| Red shutter | 205.0–235.1 / 7.8–8.4 | 215.0–218.0 / 3.5–3.7 |
| Blue partition | 218.4–227.4 / 8.1–8.9 | 214.9–216.3 / 3.6–3.7 |
| Blue open | 194.2–205.6 / 8.0 | 212.3–220.2 / 3.6–3.8 |
| Red restored | 206.6–215.6 / 8.0–8.2 | 208.7–219.5 / 3.5–3.8 |

Both WebGPU launches and the WebGL 2 launch passed 13 checks with zero late compiles and GPU errors. Direct hashes, full captured images and per-step probe ranges, ray counts and sampled pixels matched scalar traversal within each backend. The WebGPU motion validation windows matched as well. The receiver responded and settled by frame two in each transition. WebGL 2 median solve was 6.55 → 5.90 ms and steady GI frame p99 was 16.8 ms in both launches. [WebGPU snapshot](070-gi-traversal-incident/incident-a.png) · [WebGL 2 snapshot](070-gi-traversal-incident/incident-gl.png)

The complete M5 gate uses a new package and both pinned sites prepared from the approved integrated revision. [M5 qualification and reproduction](070-gi-traversal.md#m5-qualification)
