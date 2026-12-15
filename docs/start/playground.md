# Playground

Open the playground to edit a scene and see it run. The Pages workflow builds it with the examples for a stable GitHub release. The [hosted playground](https://arkazzae.github.io/zorza.js/playground/) becomes available with the first release that includes it. For a development preview, open `index.html` in the extracted playground folder or build it locally.

## Edit a scene

Start with **Twisting tower**. Change one of the hex colours and press **Run** or Ctrl/⌘ + Enter. The scene uses the optional [simple entry](../reference/api/simple.md). The other six examples share their source with [the project generator](../guides/init.md). Click the preview to use keyboard controls. The empty example draws only a background.

- **JavaScript** and **TypeScript** keep separate edits in this tab until you reload. The six project templates use the same source in both languages. Switching to TypeScript loads the compiler locally and removes type annotations on execution. Use `npm run build` in a generated TypeScript project for type checking.
- **Copy** puts the current source on the clipboard. **Reset** restores the selected language and example. **Stop** removes the preview frame.
- **Search docs & API** or `/` finds exports, methods, guide headings and code snippets in this build. Open a guide to switch language on an example or send it to the editor. Snippets can refer to objects or assets introduced earlier in the guide. Check **Read in context** before running one. Signature lists and type-only definitions stay in TypeScript.
- The version menu links to the original documentation for older tags. It leaves the engine in the preview unchanged.

Each run starts in a fresh sandboxed frame with its own canvas. Select it with `document.querySelector('canvas')`. The starter guides use the ID `view`, and the simple examples use `canvas`. Add any other HTML elements a guide needs yourself.

The preview runs scripts in a separate, opaque origin. Its content security policy restricts fetches and script loading. **Run only code you trust.** The sandbox does not guarantee network isolation, and a tight loop can still hang the tab. The editor includes the browser modules except the dedicated GI worker. Use a project for remote assets, workers or third-party imports.

## Build the site

Use Node.js 24 or later in a checkout with the development dependencies installed. The playground uses the version of esbuild pinned in `bench/vendor-package.json`. If you've already installed the benchmark tools, run the following.

```sh
node tools/build.ts
node tools/build-playground.ts
node tools/serve.ts --mode plain
```

Open [the local playground](http://localhost:4180/playground/index.html). To build just the playground with another copy of the pinned esbuild, pass `--esbuild /path/to/esbuild`. The output is self-contained in `dist/playground/`. Keep its licence files when sharing it. Rebuild the playground after running `tools/build.ts`, which refreshes the browser output.

The playground includes its own examples, compiler and search data. None of those files enter the engine modules or the npm tarball.
