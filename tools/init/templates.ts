// The examples use the public package entries. Their JavaScript also passes strict TypeScript.
export const templates = ['3d', '2d', 'physics', 'first-person', 'third-person', 'empty'] as const;
type Template = typeof templates[number];

const meshImport = "import { buildMesh, createEngine, geometry } from 'zorzajs';";
interface Example { imports: string; body: string; hint?: string }

const cube: Example = {
  imports: meshImport,
  body: `const scene = await engine.createScene({
  meshes: [buildMesh({ name: 'cube', ...geometry.box() })],
  materials: [{ baseColorFactor: [0.85, 0.21, 0.06, 1], roughnessFactor: 0.4 }],
  lights: [{ kind: 'directional', direction: [-0.45, -1, -0.35], intensity: 3 }],
});
const cube = scene.spawn('cube');
const camera = engine.createCamera({ position: [2, 1.5, 2.5] });
engine.start(scene, camera, (_dt, time) => scene.setRotation(cube, 'y', time));`,
};

const empty: Example = {
  imports: "import { createEngine } from 'zorzajs';",
  body: `const scene = await engine.createScene({ meshes: [] });
scene.clearColor.set([0.04, 0.12, 0.22]);
const camera = engine.createCamera();
engine.start(scene, camera, (dt, time) => {
  // Update your game here. Both values are in seconds.
});`,
};

const sprites: Example = {
  imports: "import { createEngine2D } from 'zorzajs/2d';",
  body: `const scene = engine.createScene({ clearColor: [0.01, 0.02, 0.05] });
const camera = engine.createCamera({ x: 0, y: 0 });
const pixel = engine.createTexture({ width: 1, height: 1, data: Uint8Array.of(255, 255, 255, 255) });

const trail = Array.from({ length: 16 }, (_, i) => scene.addSprite({
  texture: pixel, x: 0, y: 0, width: 8 + i * 2, height: 8 + i * 2,
  pivotX: 0.5, pivotY: 0.5, tint: [0.05, 0.1 + i * 0.05, 1, 1],
}));

const draw = (ms = 0) => {
  const radius = Math.min(canvas.clientWidth, canvas.clientHeight) * 0.3;
  for (let i = 0; i < trail.length; i++) {
    const angle = ms * 0.0015 + i * 0.14;
    scene.setSpritePose(trail[i], Math.cos(angle) * radius, Math.sin(angle) * radius, angle);
  }
  engine.render(scene, camera);
  requestAnimationFrame(draw);
};
await scene.ready;
requestAnimationFrame(draw);`,
};

const physics: Example = {
  imports: `${meshImport}
import { World, boxShape, sphereShape } from 'zorzajs/physics';`,
  hint: 'Tap the canvas to bounce the ball.',
  body: `const scene = await engine.createScene({
  meshes: [
    buildMesh({ name: 'floor', ...geometry.box(8, 1, 8), material: 0 }),
    buildMesh({ name: 'ball', ...geometry.sphere(0.5), material: 1 }),
  ],
  materials: [
    { baseColorFactor: [0.14, 0.27, 0.42, 1] },
    { baseColorFactor: [1, 0.32, 0.03, 1] },
  ],
  statics: [{ mesh: 0, position: [0, -0.5, 0] }],
  lights: [{ kind: 'directional', direction: [-0.5, -1, -0.3], intensity: 3, castShadows: true }],
});
const ball = scene.spawn('ball');
const camera = engine.createCamera({ position: [4, 4, 8], target: [0, 1.6, 0] });

const world = new World();
world.createBody({ type: 'static', shape: boxShape(8, 1, 8), position: [0, -0.5, 0], restitution: 0.7 });
const body = world.createBody({ shape: sphereShape(0.5), position: [0, 3, 0], mass: 1, restitution: 0.7 });
const bounce = () => {
  world.setTransform(body, [0, 0.5, 0]);
  world.setLinearVelocity(body, 0, 7, 0);
};
canvas.addEventListener('pointerdown', bounce);
detachControls = () => canvas.removeEventListener('pointerdown', bounce);

engine.start(scene, camera, dt => {
  world.step(dt);
  scene.syncBody(ball, world, body);
});`,
};

function character(third: boolean): Example {
  const imports = third
    ? `import { buildMesh, createEngine, createFollowCamera, geometry, updateFollowCamera } from 'zorzajs';
import { createActionMap, createInput } from 'zorzajs/input';
import { CharacterController, World, boxShape, cameraObstruction } from 'zorzajs/physics';`
    : `${meshImport}
import { createActionMap, createInput, createLook } from 'zorzajs/input';
import { CharacterController, World, boxShape } from 'zorzajs/physics';`;
  const setup = third
    ? `const avatar = scene.spawn('avatar');
const rig = createFollowCamera({ anchor: [0, 0.4, 0], offset: [0, 2, 5] });
const obstruction = cameraObstruction(world, { filter: { excludeBody: hero.body } });
const pose = new Float64Array([0, 0, 0, 0, 0, 0, 1]);`
    : `const look = createLook(input, { pointerLock: false, pitch: -0.16 });`;
  const move = third
    ? `hero.move(right, vy * dt, -forward, dt);`
    : `const c = Math.cos(look.yaw), s = Math.sin(look.yaw);
  hero.move(c * right - s * forward, vy * dt, -s * right - c * forward, dt);`;
  const view = third
    ? `pose.set(hero.position);
  scene.setPosition(avatar, pose[0], pose[1], pose[2]);
  updateFollowCamera(rig, camera, pose, dt, obstruction);`
    : `camera.position.set(hero.position);
  camera.position[1] += 0.65;
  look.forward(camera.target);
  for (let i = 0; i < 3; i++) camera.target[i] += camera.position[i];`;
  return {
    imports,
    hint: 'WASD to move. Space to jump.' + (third ? '' : ' Drag to look around.'),
    body: `const scene = await engine.createScene({
  meshes: [
    buildMesh({ name: 'floor', ...geometry.box(18, 1, 18), material: 0 }),
    buildMesh({ name: 'block', ...geometry.box(1.5, 1, 1.5), material: 1 }),${third ? `
    buildMesh({ name: 'avatar', ...geometry.capsule(0.3, 1.2, 8, 24), material: 2 }),` : ''}
  ],
  materials: [
    { baseColorFactor: [0.12, 0.24, 0.34, 1] },
    { baseColorFactor: [0.95, 0.4, 0.08, 1] },${third ? `
    { baseColorFactor: [0.06, 0.77, 0.62, 1] },` : ''}
  ],
  statics: [{ mesh: 0, position: [0, -0.5, 0] }],
  lights: [{ kind: 'directional', direction: [-0.5, -1, -0.35], intensity: 3, castShadows: true }],
});
scene.clearColor.set([0.3, 0.52, 0.75]);
const camera = engine.createCamera({ fovY: 1.1 });
const world = new World();
world.createBody({ type: 'static', shape: boxShape(18, 1, 18), position: [0, -0.5, 0] });
for (const [x, z] of [[0, 0], [-2, -2], [2, -3], [2, 2], [-3, 3]]) {
  scene.setPosition(scene.spawn('block'), x, 0.5, z);
  world.createBody({ type: 'static', shape: boxShape(1.5, 1, 1.5), position: [x, 0.5, z] });
}
const hero = new CharacterController(world, { radius: 0.3, halfHeight: 0.6, position: [0, 1, 4] });

const input = createInput({ element: canvas });
detachControls = () => input.detach();
const actions = createActionMap(input);
const move = actions.action('move', { kind: 'axis2', bindings: ['2d(KeyW,KeyS,KeyA,KeyD)', 'PadLStick'] });
const jump = actions.action('jump', { bindings: ['Space', 'PadA'] });
${setup}

let vy = 0;
engine.start(scene, camera, dt => {
  input.beginFrame();
  const right = actions.x(move) * 4 * dt;
  const forward = actions.y(move) * 4 * dt;
  vy = hero.grounded ? (actions.pressed(jump) ? 5.5 : 0) : vy - 9.81 * dt;
  ${move}
  if (hero.position[1] < -4) {
    hero.setPosition(0, 1, 4);
    vy = 0;
  }
  world.step(dt);
  ${view}
});`,
  };
}

function example(template: Template): Example {
  switch (template) {
    case '3d': return cube;
    case 'empty': return empty;
    case '2d': return sprites;
    case 'physics': return physics;
    case 'first-person': return character(false);
    case 'third-person': return character(true);
  }
}

function json(data: object): string {
  return JSON.stringify(data, null, 2) + '\n';
}

export function starterFiles(name: string, template: Template, lang: 'js' | 'ts', version: string): Record<string, string> {
  const { imports, body, hint } = example(template);
  const ts = lang === 'ts';
  const main = `main.${lang}`;
  const controls = template === 'physics' || template === 'first-person' || template === 'third-person';
  const files: Record<string, string> = {
    '.gitignore': 'node_modules/\ndist/\n',
    'package.json': json({
      name: name.toLowerCase(), private: true, type: 'module',
      scripts: { dev: 'vite', build: ts ? 'tsc && vite build --base ./' : 'vite build --base ./', preview: 'vite preview' },
      dependencies: { zorzajs: version },
      devDependencies: { vite: '8.4.0', ...(ts ? { typescript: '6.0.3' } : {}) },
    }),
    'index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${name}</title>
  <style>
    body { margin: 0; background: #101927; color: white; font: 16px system-ui, sans-serif; }
    canvas { display: block; width: 100%; height: 100vh; height: 100dvh; }
    output { position: fixed; bottom: 1rem; left: 1rem; right: 1rem; width: fit-content;
      max-width: calc(100% - 4rem); padding: 0.5rem 1rem; background: #101927df; pointer-events: none; }
    output:empty { display: none; }
  </style>
</head>
<body>
  <canvas id="view" tabindex="0"></canvas>
  <output>${hint ?? ''}</output>
  <script type="module" src="./${main}"></script>
</body>
</html>
`,
    [main]: `${imports}

async function main() {
  const canvas = document.querySelector('canvas');
  if (!canvas) throw new Error('Missing canvas');
  const engine = await ${template === '2d' ? 'createEngine2D' : 'createEngine'}(canvas);
  let observer;${controls ? '\n  let detachControls;' : ''}
  try {
    const resize = () => engine.resize(canvas.clientWidth, canvas.clientHeight, devicePixelRatio);
    resize();
    observer = new ResizeObserver(resize);
    observer.observe(canvas);

${body.replace(/^(.+)$/gm, '    $1')}
  } catch (error) {${controls ? '\n    detachControls?.();' : ''}
    observer?.disconnect();
    engine.destroy();
    throw error;
  }
}

main().catch(error => {
  console.error(error);
  const message = document.querySelector('output');
  if (message) message.textContent = String(error);
});
`,
  };
  if (ts) files['tsconfig.json'] = json({
    compilerOptions: { target: 'ES2023', module: 'ESNext', moduleResolution: 'Bundler', types: [], strict: true, noEmit: true },
    include: [main],
  });
  return files;
}
