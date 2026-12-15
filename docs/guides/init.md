# Start a game with the CLI

The `init` command is new in 0.7.2. Use Node.js 24 or later. Run the following in the directory that should contain your game.

```sh
npx zorzajs init moja-gra
cd moja-gra
npm install
npm run dev
```

Choose a template and language by number or name. Press Enter for a spinning cube in JavaScript. Open the localhost URL that Vite prints. Edit `main.js` or `main.ts` to change the scene. The project already resizes the canvas to fit the window. You can try the same examples in the [playground](../start/playground.md).

For a local development build, [build the tarball](../development/release-notes-0.7.2.md#try-a-local-build) and install it in an empty directory with `npm install --no-save ./your-build.tgz`. Use `npx --offline zorzajs init my-game` there. Inside `my-game`, run `npm install ../your-build.tgz` so the game uses that same build. Substitute the actual filename in both commands.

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

```sh
npx zorzajs init my-game --template third-person --lang ts
```

Use `--lang js` or `--lang ts`. With `--yes` or outside a terminal, missing choices default to `3d` and `js`. Run `npx zorzajs init --help` for the options.

Choose a new folder name such as `my-game`. The command refuses existing files, folders and links, as well as paths containing directory separators. It writes the project files and leaves installation to `npm install`. The project pins `zorzajs` to the CLI version. Vite and, for TypeScript projects, the compiler are development dependencies.

## Share a build

Run `npm run build`. TypeScript projects check types first. Run `npm run preview` to test the result locally, then serve all of `dist/` together over HTTPS. The build uses relative paths so it can also live under a subdirectory. See [Installing](../start/installing.md) for existing projects.
