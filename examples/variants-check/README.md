# Material variants

Build the examples and run the check on both backends in Chrome with a real adapter.

```sh
node tools/build.ts
node tools/gpu-pass.ts --only variants-check
```

Two copies of one door with three panels stand before a lit wall. The page selects a variant on each, swaps the choices and resets them. It reads the colour of each panel and of its shadow: a texture, an alpha-tested half, a blended panel and a double-sided one. With both doors reset the picture must equal the first one. No shader or pipeline may be made after the scene loaded.
