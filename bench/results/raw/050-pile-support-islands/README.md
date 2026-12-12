# Connected support island qualification data

These reports were recorded on an Apple M5 on December 3, 2026. Node 26.13.0 and headless Chrome 158.0.8127.36 used the release benchmark with pinned Rapier 2D 0.21.0.

- `gates/` has the baseline at `2f74b43` and every controlled attempt for the candidate, a revision that is no longer in this branch's history, including incomplete A/A validation and the Node ties. The nine paired samples and A/A calibration and validation arrays are present in each report.
- `fixtures/` has the runs for all five matched-quality fixtures. A qualification run and the later matched comparison serve different purposes and both remain available.
- `replay/` contains the Node and Chrome results for the dense horizontal-gravity replay after restoring at ticks 300 and 600.
- `exploratory/` has the earlier global-threshold experiment at a revision that is no longer in this branch's history and untimed diagnostic counters and quality screens. The global timing session overlapped with S1. It is included for traceability. The candidate gate uses the connected-island implementation.

Use `node bench/physics2d/run.ts --pile-gate` for the controlled pile comparison. Use `node bench/physics2d/run.ts --reps 7 --rapier-iterations 4 --rapier-stack-frequency 60 --rapier-ccd-length-unit 0.1` for all five scenes. The [qualification report](../../050-native-2d.md) explains the outcome and the per-fixture error definitions.
