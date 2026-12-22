# Find what makes a frame slow

`analyzeScene` from `zorzajs/devtools` starts from frames that miss your budget, names what their counters point at and tests one change at a time against the original. Use it when a trace shows that a camera turn or a level misses its budget and you do not know why. It applies nothing to your game.

```ts
import { analyzeScene, adviceText, engineRun, engineSwitches } from 'zorzajs/devtools';

const run = engineRun(engine, {
  reset: () => { turn = 0; engine.cut(); },
  frame: i => { lookAlong(camera, i); engine.frame(scene, camera, i * 16); },
});
const switches = await engineSwitches(engine, { scene });
const advice = await analyzeScene({ run, switches }, { budgetMs: 8 });
console.log(await adviceText(advice));
```

## Make the track repeatable

`reset` puts back everything the frames depend on: camera, clocks, seeds, animation time and temporal history. `frame(index)` draws the same frame for the same index. Create the engine with `fixedDt` so that the simulation does not follow the wall clock.

Close the overlay and detach any frame debugger while the advisor times frames.

## Offer your own switches

The engine can switch off shadows, lower the render scale and turn off post effects while a scene runs. Your application offers everything else, such as a simpler material or slower animation.

```ts
const halfRate = {
  id: 'animation-half-rate', kind: 'animation' as const, change: 'pose characters every second frame',
  apply() {
    crowd.rate = 2;
    return () => { crowd.rate = 1; };
  },
};
```

`apply` returns the function that puts the setting back. The advisor calls it after every run, also after an error or a cancel.

## Read the report

| Part | What it means |
| --- | --- |
| `affected` | The frames over budget, the costliest first |
| `candidates` | What those frames have more of. These are observations |
| `findings` | One trial per switch. Only `confirmed` recommends a change |
| `skipped` | Switches that did not run, and why |
| `retained` | GPU resources that stayed after a load and release |

A saving from a lower render scale says that pixels cost the time. It does not say which shader. Two confirmed savings do not add up: offer a switch that makes both changes and run it as its own trial.

## Check for resources that stay

Turn the memory inspector on before `createEngine`, and give the advisor one load and release.

```ts
const inspector = inspectMemory();
const memory = {
  snapshot: () => inspector.snapshot(),
  cycle: async () => { (await engine.createScene(level)).destroy(); },
};
await analyzeScene({ run, memory }, { budgetMs: 8 });
```

The report names each resource that every cycle left behind, with its owner and size.

## Related

- [Performance advisor](../reference/api/devtools.md#performance-advisor) in the devtools reference
- [Performance rules](performance.md)
