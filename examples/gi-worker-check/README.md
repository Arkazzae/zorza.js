# Diffuse GI worker check

The page compares two application-created module workers against the synchronous diffuse GI producer. It checks every canvas channel after an initial bake and after a dynamic sky change that supersedes a solve already in flight. A dark control and a relighting check verify that the grid changes the image. Worker replies are counted to detect accidental main-thread fallback.

Run the page on both backends in a sandboxed iframe with a non-opaque origin. Use a same-origin worker script when integrating this example into an application.

```sh
node tools/build.ts
node tools/shot.ts --page examples/gi-worker-check/index.html --mode origin --frames 3
node tools/shot.ts --page examples/gi-worker-check/index.html --mode origin --url-params backend=webgl2 --frames 3
```
