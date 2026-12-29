# Start a game with the CLI

`npx zorzajs init` creates a Vite project from a template that runs at once. The project's Vite needs Node.js 20.19, 22.12 or a later version.

```sh
npx zorzajs init my-game
cd my-game
npm install
npm run dev
```

The command asks for a template and a language; type a number or a name. Enter picks `3d` and `js`. Open the localhost URL that Vite prints: you see a lit cube turning. Edit `main.js` or `main.ts` to change the scene. The project already resizes the canvas to fit the window.

## What the project contains

```text
my-game/
  .gitignore
  index.html       the canvas and the script tag that loads main.js
  main.js          main.ts with --lang ts
  package.json
  tsconfig.json    only with --lang ts
```

`package.json` pins `zorzajs` to the CLI's version. Vite, and TypeScript for `--lang ts`, are development dependencies. The command writes the files only; `npm install` installs them.

## Choose a template

| `--template` | Starting point |
| --- | --- |
| `3d` | Rotate a lit cube. |
| `2d` | Animate a trail of tinted sprites with a single texture. |
| `physics` | Drop a ball onto a floor. Tap the canvas to bounce it again. |
| `first-person` | Walk with WASD, drag to look around and jump with Space. |
| `third-person` | Move a capsule with WASD and jump with Space. A follow camera shortens its arm near obstacles. |
| `empty` | Start with a clear background, camera and update callback. |

Both character templates use the same collision course. They also accept a gamepad's left stick and A button.

## Run without prompts

Pass both options to skip the prompts:

```sh
npx zorzajs init my-game --template third-person --lang ts
```

Use `--lang js` or `--lang ts`. With `--yes` or outside a terminal, missing choices default to `3d` and `js`. Run `npx zorzajs init --help` for the options.

`init` writes into a new folder named by its argument, in the current directory. The name is a folder name such as `my-game`, without `/` or another path separator. If a file, folder or link of that name exists, the command stops with "'my-game' already exists".

## Use another module

Every module ships in the `zorzajs` package, so a template needs no second install. Import from the module's entry:

```ts
import { createAudio } from 'zorzajs/audio';

const audio = createAudio();
```

## Share a build

Run `npm run build`. TypeScript projects check types first. Run `npm run preview` to test the result locally, then serve all of `dist/` together over HTTPS. The build uses relative paths so it can also live under a subdirectory. See [Installing](../start/installing.md) for existing projects.

To see scenes running without installing a package, [run the examples locally](../../README.md#run-the-examples-locally) from a clone.

## Try the development build

To try the generator from a source checkout, [build the tarball](../development/release-notes-0.7.2.md#try-a-local-build). Copy the resulting `.tgz` into an empty directory outside the checkout, name the copy `local.tgz` and run these commands there.

```sh
npm init -y
npm install --no-save ./local.tgz
npx --offline zorzajs init my-game
cd my-game
npm install ../local.tgz
npm run dev
```

The generated project pins Zorza.js to the CLI version, so a plain `npm install` would fetch the published package of that version. Installing the tarball first, as shown, uses the same build for the CLI and the game. Installing the development tools may need network access.
