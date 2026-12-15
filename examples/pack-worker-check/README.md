# Pack workers check

The page makes four workers, hands them to `createPackWorkers` and packs the three GLBs of `pack-in-browser-check` on them in BC, ETC2 and ASTC 6 × 6. Each pack must equal the one `buildPack` makes in the page, byte for byte, with the same TOC, stats and warnings. The page also checks that its own thread keeps running while the workers pack, that no worker fails, that a refused input arrives as the `GlbError` `buildPack` throws, and that `transferInputs` detaches the caller's buffer.

In a frame with its own origin (`--mode origin`) the page starts the worker entry directly as a module worker, as an application starts a worker module of its own. In the default opaque-origin frame a page can start workers from `blob:` URLs only, and Chrome refuses a module worker from a `blob:` URL there ("Refused to cross-origin redirects of the top-level worker script"). There each worker is a classic `blob:` script that imports the entry by its absolute URL with `import()` and holds the messages that arrive before the entry serves.

```sh
node tools/build.ts
node bench/gen/pack-in-browser-check.ts dist/examples/pack-worker-check
node tools/shot.ts --page examples/pack-worker-check/index.html
node tools/shot.ts --page examples/pack-worker-check/index.html --mode origin
```
