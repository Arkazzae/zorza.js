# Writing documentation

This page is for anyone who writes a guide, a reference page or a TSDoc comment for Zorza. It sets the shape of each kind of page, the length limits, and the patterns to cut before a page is merged. The model is the PixiJS documentation: a definition in one sentence, code at once, then one fact per sentence.

## Where a page goes

| Area | Reader | What it holds |
| --- | --- | --- |
| `docs/start` | Someone who has not used Zorza | Installing, the first scene, the first game |
| `docs/guides` | Someone doing one task | How to do it, the code, and what can go wrong |
| `docs/reference/api` | Someone who knows the task and needs a name | Every export: signature, one sentence, unit, range, default, errors |
| `docs/architecture` | Someone changing the engine or tracing a cost | How a feature works inside: buffers, passes, precision, threads |
| `docs/development` | Contributors | Plans, release records, testing |

Each fact lives on one page, and other pages link to it. A guide that repeats a reference table will drift from it.

## A guide page

1. The title names the thing or the task: `# Particles`, `# Picking and lines`.
2. One to three sentences say what it is and when to use it, with no heading above them.
3. The first code block comes before the first `##`. It has its imports and does the common case in about 5 to 15 lines.
4. Each `##` section is one task, with a heading in sentence case: "Change the texture", "Sort children". It opens with one sentence, shows a short snippet and adds at most one sentence on what the reader will see.
5. Rare options and internals go to a section or page of their own, with one sentence pointing there.
6. A `> [!NOTE]` holds one or two sentences about a cost or a trap. A page has at most three.
7. The page ends with links to the reference entries it used.

Later snippets may reuse the variables of the first one. Every snippet uses the current API and compiles as written.

`test/docs/snippets.test.ts` compiles the `ts`, `js` and `html` blocks of every page against the engine, each with what the blocks above it declared. A block that cannot compile by itself, such as one line of an object, goes into `test/docs/snippets-exempt.json` with the reason.

## A reference page

The page opens with one sentence on what the module is for, its import line and one example of the common case. Name the import (`zorzajs/pack`), not the source file. Then each export gets an entry with:

- its signature;
- one sentence on what it does, in the third person: "Creates…", "Returns…", "The…", "Whether…";
- the unit and range of every number: metres, radians, CSS pixels, linear RGB, 0 to 1;
- its default;
- what bad input does: the error it throws or the value it returns;
- whether it allocates, when frame code may call it.

Give each member its own row or heading. A row that lists three members under one signature hides two of them. A cell that grows past 200 characters becomes a section of its own. How the engine does the work (buffers, passes, float precision, threads) goes to `docs/architecture` and is linked from the entry.

Mark an option or member table with `<!-- members: zorzajs/pack PackContentOptions -->` on the line above it, adding `; omit: a, b` for members documented elsewhere. `test/docs/members.test.ts` then checks that each row names a member, each member has a row, `required` matches the type, and each default equals its `@default` tag or the runtime value. Counts of unmarked tables and unchecked defaults per page are in `members-allowances.json`, and a page marked `inFlight` in `readability-allowances.json` has them reported, not enforced.

## TSDoc in the source

Every export of a package entry has a comment, and its first sentence follows the reference rule above. Add `@param name` with the unit and range, then `@returns`, `@throws` and `@default` where they apply, and one `@example` for the common case. The package's type declarations keep these comments, so they are what an editor shows on hover.

A comment that repeats the type adds nothing: `@param color The color.` Say what the value does instead: `@param color Linear RGB, each channel 0 to 1.` When a comment and its reference entry disagree, fix both in the same commit.

## Sentences

- One fact per sentence. Most sentences stay under 25 words; split any over 40.
- A paragraph stays under 80 words and a table cell under 200 characters. Inline code counts as one word.
- Write "you", the present tense and the active voice. Name who acts: the engine, the GPU or your code.
- Put the condition first: "On WebGL 2, …", "In a scene without `pick`, …".
- Give every number its unit.
- Use the API's own word. If the call is `remove()`, the text says remove, not despawn or delete. One concept keeps one name on every page.
- Every figure, and every "faster" or "smaller", names its measurement: the file, the revision and the host. Cut a claim that has none.
- Leave "now", "new", "currently" and "soon" out of guides and reference pages. Release notes say what changed and when.
- An experimental module opens with one `> [!WARNING]` that says what may change. Its sections do not repeat it.
- `test/docs/readability.test.ts` checks the three length limits and the word patterns listed in `test/docs/readability.ts` on every page under `docs/start`, `docs/guides` and `docs/reference/api`. A page over a limit today keeps its count in `test/docs/readability-allowances.json`, which may only go down.

## Patterns to cut

These patterns make a page read as generated text. Worse, they hide the fact the reader came for. Deleting the word is not enough: write the fact it stood for. A page with none of them can still be vague, so check that every sentence tells the reader something to do or to expect.

| Pattern | Looks like | Write instead |
| --- | --- | --- |
| Praise | powerful, seamless, robust, blazing fast, lightweight, crucial | The measured fact, or nothing |
| Ease words | simply, easily, just, straightforward | Delete the word |
| Announcing | "In this guide we will", "It's important to note that", "Let's" | Start with the fact |
| A contrast nobody raised | "not just a renderer, it's…", "Rather than X, you can Y" | Say Y |
| A tail on the sentence | ", ensuring smooth frames", ", highlighting its role" | The mechanism, or end the sentence |
| Lists of three for rhythm | "fast, flexible and scalable" | Only the items you can show |
| Saying it twice | A second sentence that repeats the first; "In summary", "Overall" | Delete it |
| Formatting as effort | A bold label on every bullet, emoji, Title Case Headings, a heading over two lines | Plain sentences, sentence case |
| Hedges and vague authority | "in some cases", "can potentially", "many developers" | Name the case |
| Echoing the signature | "`resize(cssW, cssH, dpr)`: Resizes." | What changes, in which unit, within which limit |
| Several names for one thing | instance, object, entity and handle for one value | The API's word, every time |
| Dashes as joints | "…stays unmerged. Later, call X — only changed ranges are uploaded." | A colon, a comma or two sentences |
| Leftovers | TODO, "Here is", placeholders, `utm_source=` in a link | Delete them |

## Before and after

Three passages from the pages at `053ebb52`, rewritten without dropping a fact.

The opening of the packer reference. Before:

> Import `buildPack` from `zorzajs/pack` (`src/pack/index.ts`). It is the packer the CLI runs (`npx zorzajs pack`), as a library: it turns GLB files into one `.bin` pack in a browser, a worker or Node, with nothing to install or configure and no WebAssembly. Open the result with `openPack` from `zorzajs/asset` or `zorzajs`. `createPackWorkers` runs the same build on workers the application makes, each importing `zorzajs/pack/worker`, so the page's thread keeps running (packing on workers). The packing in the browser guide goes from a dropped file to a loaded model, with the limits of time and memory.

After:

> `buildPack` turns GLB files into one `.bin` pack. It runs in a browser, a worker or Node, and it is the packer that `npx zorzajs pack` runs.
>
> ```ts
> import { buildPack } from 'zorzajs/pack';
>
> const glb = new Uint8Array(await (await fetch('crate.glb')).arrayBuffer());
> const { bytes, warnings } = buildPack([{ file: 'crate.glb', bytes: glb }]);
> ```
>
> Open the result with `openPack`. To keep the page's thread free, build on workers with `createPackWorkers`. The browser packing guide covers time and memory limits.

The definition comes first and the code comes before any heading. The source path is gone. "No WebAssembly" holds for the whole package and is said once, in the README.

A cell of the engine reference. Before, one row for three members, about 600 characters long:

```md
| `caps.bc`, `caps.astc`, `caps.etc2` | `boolean` | The block-compressed texture families the device samples: BC7 and BC5 (WebGPU's `texture-compression-bc`; WebGL 2's `EXT_texture_compression_bptc` and `EXT_texture_compression_rgtc`), ASTC (…), ETC2 and EAC (…). WebGPU guarantees `bc`, or both `astc` and `etc2`; WebGL 2 promises none. Pass `engine.caps` as a pack's `compression` to load its variants, and choose one pack per family by them. On WebGL 2 an extension is enabled when a texture needs it |
```

After, one row for each member and two sentences below the table:

```md
| `caps.bc` | `boolean` | Whether the device samples BC7 and BC5 textures. |
| `caps.astc` | `boolean` | Whether the device samples ASTC textures. |
| `caps.etc2` | `boolean` | Whether the device samples ETC2 and EAC textures. |

WebGPU guarantees `bc`, or both `astc` and `etc2`; WebGL 2 guarantees none. Pass `engine.caps` as a pack's
`compression` to load the variants the device can sample, or use it to choose one pack per family.
```

The WebGPU feature and WebGL 2 extension behind each flag, and when WebGL 2 enables it, move to [GPU and shaders](../architecture/gpu-and-shaders.md), beside the features the engine requests.

A sentence from the anchors guide. Before:

> Rather than rendering text on the GPU, you can build crisp HUDs and tooltips in normal HTML over the canvas and let Zorza project their 3D coordinates every frame.

After:

> Anchors keep HTML elements over the canvas at points in the scene. Zorza projects each anchor every frame, and the browser draws the element.

The contrast with GPU text and the praise word "crisp" are gone; the sentence now says what an anchor does.

## Before a page is merged

1. Run or type-check every snippet you changed.
2. Compare each number, default and unit with the source.
3. Read the page once from the top as someone who has not seen the code. Where you needed to know something the page does not say, add it.
