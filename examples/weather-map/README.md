# Weather map

Run `node tools/build.ts` from the repository root, then serve `examples/weather-map/index.html` through the development server. Open the weather panel, change projection, or select the glasshouse to fit it into the part of the view beside the panel.

The example uses `createEngine`, camera and orbit helpers, and anchor methods from `zorzajs`. It loads the cloud with `fetchPackStream` from `zorzajs/asset`, builds the relief with `zorzajs/geometry`, and picks the glasshouse using `rayFromCss` from `zorzajs/input`.

The frame update writes one 16³ R8 smoke grid, scrolls the cloud's detail texture, and changes the camera's safe area before rendering. After the frame it positions the glasshouse label using the projected anchor. Regenerate the named cloud grid with `node tools/pack/weather-example.ts`.

The browser fixture at `?exercise=1` opens the panel, projects the glasshouse and picks it through the shifted camera. Use `projection=orthographic` to exercise the other projection, and `backend=webgl2` to request WebGL 2.

The allocation recorder can use `?allocations=steady` for the focused glasshouse with a stationary panel, or `?allocations=motion` to alternate the panel and select the glasshouse while it moves. Both use the normal density writer on every render and keep GPU timestamps off. The test parameters leave ordinary interactive use unchanged.
