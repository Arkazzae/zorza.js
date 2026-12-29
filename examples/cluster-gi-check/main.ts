import { buildMesh } from '../../src/asset/mesh-builder.ts';
import { plane } from '../../src/asset/primitives.ts';
import { buildClusterMesh, ClusterStream, ClusterVisibility, packClusterMesh } from '../../src/cluster-lod/index.ts';
import { createEngine, updateCamera, type MeshDesc, type Scene } from '../../src/engine.ts';
import { contactLighting, wetSurface, localReflection, planarReflection, reflectCamera, reflectionProjection } from '../../src/materials/index.ts';
import { bakeLightmaps, createDiffuseGi } from '../../src/gi/index.ts';
import { check, checks, diffImages, fail, finishChecks, harness, readCanvas } from '../lifecycle/harness.ts';

const backend = new URLSearchParams(location.search).get('backend') === 'webgl2' ? 'webgl2' : 'webgpu';

async function run(): Promise<void> {
  const options = new URLSearchParams(location.search);
  if (options.has('profile')) return (await import('./profile.ts')).profile(backend);
  const streaming = options.has('stream'), images = streaming && options.has('images');
  const canvas = document.createElement('canvas');
  const w = canvas.width = streaming ? innerWidth : 480;
  canvas.height = streaming ? innerHeight : 256;
  document.body.append(canvas);
  const engine = await createEngine(canvas, { backend, tier: 'medium', fixedDt: 1 / 60 });
  engine.post.directOutput = false;
  engine.post.toneMapper = 'none';
  engine.post.autoExposure = false;
  engine.post.renderScale = 1;
  engine.post.dither = 0;
  engine.post.taa = false;
  const camera = engine.createCamera({ position: [0,0,4], target: [0,0,0], projection: 'orthographic', height: 2.4 });
  harness.stats.backend = engine.backend;
  harness.stats.checks = checks;
  let frames = 0, errors = 0;
  function draw(scene: Scene): Uint8ClampedArray {
    engine.frame(scene, camera, ++frames * 1000 / 60);
    errors += engine.stats.gpuErrors;
    return readCanvas(canvas);
  }
  try {
    const source = { name: 'relief', ...plane(1.75, 1.75, 64, 64) };
    for (let i = 0; i < source.positions.length; i += 3) {
      const x = source.positions[i], y = source.positions[i + 1];
      source.positions[i + 2] = 0.035 * Math.sin(6 * x) * Math.cos(5 * y);
      if (images) {
        // The plane has constant normals. Differentiate its relief to expose the two cuts in the lit image.
        const nx = -0.21 * Math.cos(6 * x) * Math.cos(5 * y), ny = 0.175 * Math.sin(6 * x) * Math.sin(5 * y);
        const length = Math.hypot(nx, ny, 1);
        source.normals[i] = nx / length;
        source.normals[i + 1] = ny / length;
        source.normals[i + 2] = 1 / length;
      }
    }
    const original = buildMesh(source), reduced = buildClusterMesh(source, { pixelError: 6 });
    if (!reduced.clusterLod) throw new Error(reduced.fallbackReason ?? 'No cluster hierarchy');
    const exact = { ...reduced, clusterLod: { ...reduced.clusterLod, pixelError: 0 } };
    if (streaming) {
      await (await import('./stream.ts')).measureStream(engine, camera, exact, backend, images ? canvas : undefined);
      finishChecks();
      return;
    }
    const materials = [{ color: [0.8,0.28,0.1], roughness: 0.8, metallic: 0 }];
    const lights = [{ kind: 'directional' as const, direction: [0.2,-0.5,-1], color: [1,1,1], intensity: 2, castShadows: true }];
    async function compare(mesh: MeshDesc) {
      const scene = await engine.createScene({ meshes: [mesh], materials, lights, statics: [{ mesh: 0, position: [-1,0,0] }] },
        { mergeStatics: false });
      try {
        scene.add(0, { position: [1,0,0] });
        draw(scene);
        const image = draw(scene);
        return { image, triangles: engine.stats.triangles };
      } finally { scene.destroy(); }
    }
    const reference = await compare(original), zero = await compare(exact), coarse = await compare(reduced);
    const diff = diffImages(reference.image, zero.image, w);
    const sourceCount = 2 * source.indices.length / 3;
    check('zero error preserves every displayed channel and source triangle', !diff.pixels && zero.triangles === sourceCount &&
      reference.triangles === sourceCount, { ...diff, sourceCount, reference: reference.triangles, zero: zero.triangles });
    const delta = diffImages(coarse.image, reference.image, w, 2);
    check('static and moving reliefs reduce submitted triangles while preserving coverage', coarse.triangles < sourceCount &&
      coarse.triangles > 0 && delta.pixels < w * canvas.height * 0.02, { ...delta, full: sourceCount, coarse: coarse.triangles });
    for (const mode of ['ordinary', 'stretch', 'mirror']) {
      const { manifest, pages } = packClusterMesh({ ...reduced, stretch: mode === 'stretch' }, 4096);
      const stream = await ClusterStream.open(manifest, async i => pages[i], manifest.levels.reduce((sum, l) => sum + l.bytes, 0));
      const scene = await engine.createScene({ meshes: [stream.mesh], materials, lights,
        statics: [{ mesh: 0, position: [-1,0,0], scale: mode === 'mirror' ? -1 : 1 }] }, { editable: true });
      try {
        scene.add(0, { position: [1,0,0] });
        draw(scene);
        const root = engine.stats.dynamicTriangles;
        if (!await stream.request(0)) throw new Error('Full cut did not arrive');
        const edit = scene.edit();
        edit.replaceMesh(0, stream.mesh);
        const done = edit.commit();
        let complete = false;
        void done.then(() => { complete = true; }, () => { complete = true; });
        for (let k = 0; k < 120 && !complete; k++) {
          draw(scene);
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        const published = await done;
        const loaded = draw(scene);
        const fine = engine.stats.dynamicTriangles;
        check(mode + ' committed replacement publishes a complete cut', manifest.pixelError === 6 && stream.mesh.clusterLod?.pixelError === 6 &&
          root === coarse.triangles && fine === coarse.triangles && fine < sourceCount,
          { root, fine, pages: pages.length, payload: stream.uploadBytes, gpuUpload: published.uploadBytes });
        const fresh = await engine.createScene({ meshes: [stream.mesh], materials, lights,
          statics: [{ mesh: 0, position: [-1,0,0], scale: mode === 'mirror' ? -1 : 1 }] }, { editable: true });
        try {
          fresh.add(0, { position: [1,0,0] });
          const change = diffImages(loaded, draw(fresh), w);
          check(mode + ' published rows match a fresh placement', !change.pixels, change);
        } finally { fresh.destroy(); }
        camera.height = 0.02;
        draw(scene);
        check(mode + ' streamed static and movable cuts refine when the view changes', engine.stats.dynamicTriangles > fine,
          { coarse: fine, near: engine.stats.dynamicTriangles });
        camera.height = 2.4;
        engine.post.taa = true;
        for (let k = 0; k < 6; k++) { camera.position[0] += 0.01; draw(scene); }
        engine.post.taa = false;
        camera.position[0] = 0;
      } finally { scene.destroy(); }
    }

    const door = { corners: [-2,-1,1, 2,-1,1, 2,1,1, -2,1,1], enabled: false };
    const visibility = new ClusterVisibility([door]);
    const hallway = await engine.createScene({ meshes: [reduced, buildMesh({ ...plane(4,2), name: 'door', material: 1 })],
      materials: [...materials, { color: [0,0.6,0.1], unlit: true }], lights }, { clusterVisibility: visibility });
    try {
      hallway.add(0, { position: [0,0,-1], scale: 0.3 });
      const blocker = hallway.add(1, { position: [0,0,1] });
      const before = draw(hallway), all = engine.stats.dynamicTriangles;
      door.enabled = true;
      const after = draw(hallway), kept = engine.stats.dynamicTriangles;
      const change = diffImages(before, after, w);
      check('an opaque door hides geometry with identical visible pixels', visibility.hiddenInstances === 1 &&
        !change.pixels && kept < all, { all, kept, ...change, hidden: visibility.hiddenInstances });
      door.enabled = blocker.visible = false;
      const open = draw(hallway), i = (w * (canvas.height >> 1) + (w >> 1)) * 4;
      check('the opening is visible on the first frame', !visibility.hiddenInstances && open[i] > after[i] + 20,
        { closed: after[i], open: open[i] });
    } finally { hallway.destroy(); }

    const quad = plane(3, 2);
    const content = { meshes: [buildMesh({ ...quad, name: 'screen', lightmapUvs: quad.uvs })], statics: [{ mesh: 0 }],
      materials: [{ color: [1,1,1], roughness: 1, metallic: 0 }] };
    const bake = await bakeLightmaps(content, { tileSize: 16, samples: 64, sky: [0.42,0.12,0.03] });
    const receiver = await engine.createScene({ ...content, ...bake }, { ambient: { intensity: 0 } });
    try {
      receiver.envIntensity = 0;
      draw(receiver);
      const pixels = draw(receiver), centre = (canvas.height * w / 2 + w / 2) * 4;
      const r = pixels[centre], g = pixels[centre + 1], b = pixels[centre + 2];
      check('HDR bake reaches the stock diffuse receiver', r > g && g > b && b > 0, { r, g, b, paths: bake.paths });
    } finally { receiver.destroy(); }
    const beam = { kind: 'spot' as const, color: [0,1,0], position: [0,0,0.2], direction: [0,0,1],
      intensity: 16, range: 6, innerAngle: 0.6, outerAngle: 1.1 };
    const screen = { ...plane(8,8), doubleSided: true };
    const gi = createDiffuseGi({ lights: [beam], maxRayDistance: 6, raysPerProbe: 256,
      bounds: { min: [-1,-1,-0.25], max: [1,1,0.25] }, size: [3,3,3],
      meshes: [{ ...screen, position: [0,0,1.5], albedo: [0.8,0.8,0.8] },
        { ...screen, position: [12,0,1], albedo: [0,0,0] }] });
    const overlay = await engine.createScene({ ...content, ...bake }, { ambient: { intensity: 0 },
      irradianceGrid: { ...gi.bake(), addToLightmaps: true } });
    try {
      overlay.envIntensity = 0;
      const i = (canvas.height * w / 2 + w / 2) * 4;
      const on = draw(overlay);
      gi.setMeshTransform(1, [0,0,1]);
      overlay.updateIrradianceGrid(gi.bake());
      const occluded = draw(overlay);
      gi.setMeshTransform(1, [12,0,1]);
      gi.setLight(0, { ...beam, direction: [0,0,-1] });
      overlay.updateIrradianceGrid(gi.bake());
      const away = draw(overlay);
      gi.setLight(0, { ...beam, intensity: 0 });
      overlay.updateIrradianceGrid(gi.bake());
      const off = draw(overlay);
      check('a closed wall or an averted spot eliminates the return', occluded[i + 1] === off[i + 1] &&
        away[i + 1] === off[i + 1] && on[i + 1] > away[i + 1], { lit: on[i + 1], closed: occluded[i + 1], away: away[i + 1] });
      check('live bounce on a lightmap clears in one frame without changing the baked red channel',
        on[i + 1] > off[i + 1] + 30 && on[i] === off[i] && on[i] > 0, { on: on[i + 1], off: off[i + 1] });
    } finally { overlay.destroy(); }

    const sunRoom = await engine.createScene({
      meshes: [buildMesh({ ...plane(4.2,2.3), name: 'wall' }), buildMesh({ ...plane(0.42,0.42), name: 'shutter' })],
      materials: [{ color: [0.5,0.5,0.5], metallic: 0, roughness: 1, doubleSided: true }],
      statics: [{ mesh: 0 }],
      lights: [{ kind: 'directional', direction: [0.55,-0.25,-1], color: [1,1,1], intensity: 3,
        castShadows: true, shadow: { fixedSphere: [0,0,0,3] } }],
    }, { ambient: { intensity: 0 } });
    try {
      sunRoom.envIntensity = 0;
      const shutter = sunRoom.add(1, { position: [0,0,1] });
      draw(sunRoom);
      camera.position[0] = camera.target[0] = 0.22;
      const closed = draw(sunRoom);
      check('a camera pan reuses the room sun map', engine.stats.shadowCacheHits > 0 && !engine.stats.shadowStaticRenders &&
        !engine.stats.shadowDraws, { hits: engine.stats.shadowCacheHits, draws: engine.stats.shadowDraws });
      shutter.position.set(-0.75, 0, 1);
      const opened = draw(sunRoom);
      const at = ((canvas.height / 2 + 27) * w + w / 2 + 35) * 4;
      // One still wall is cheaper to draw again than to copy, so WebGL 2 keeps no static layer for it (render/gl/shadow-cache.ts).
      check('moving the caster frees the same patch of wall', opened[at] > closed[at] + 60 &&
        engine.stats.shadowDraws > 0 && (backend === 'webgl2' || !engine.stats.shadowStaticRenders),
        { closed: closed[at], opened: opened[at], staticDraws: engine.stats.shadowStaticRenders, draws: engine.stats.shadowDraws });
      camera.position[0] = camera.target[0] = 0;
    } finally { sunRoom.destroy(); }

    const floor = wetSurface();
    const room = await engine.createScene({
      meshes: [buildMesh({ ...plane(3.2,2), name: 'tiles' }), buildMesh({ ...plane(1.5,2), name: 'post', material: 1 })],
      materials: [
        { color: [0.23,0.22,0.21], roughness: 0.7, hook: floor.name,
          hookParams: { tile: [6,4,0.055,0.42], water: [0,0.2,1,0] } },
        { unlit: true, color: [1,0,0] },
      ], statics: [{ mesh: 0 }, { mesh: 1, position: [0.75,0,0.08] }], lights,
    }, { hooks: [floor], screen: contactLighting(), screenParams: { contact: [8,0.3,0,0] } });
    try {
      const plain = draw(room), i = (w * (canvas.height >> 1) + (w >> 1) - 4) * 4;
      room.screen!.params.contact = [8,0.3,0,1.5];
      const bounce = draw(room);
      check('a raised red surface returns light to the adjacent tile', bounce[i] > plain[i] + 4 &&
        Math.abs(bounce[i + 1] - plain[i + 1]) <= 1, { plain: plain[i], bounce: bounce[i] });
      room.screen!.params.contact = [8,0.3,0,0];
      room.materials[0].params.water = [0,0.2,1,0.6];
      const bright = draw(room), row = 4 * w * (canvas.height >> 1);
      const above = diffImages(plain.subarray(0,row), bright.subarray(0,row), w);
      const below = diffImages(plain.subarray(row), bright.subarray(row), w, 2);
      check('light concentration is confined to the submerged tiles', above.pixels === 0 && below.pixels > 100,
        { above: above.pixels, below: below.pixels });
    } finally { room.destroy(); }

    const mirror = engine.createCamera({ projection: 'orthographic', height: camera.height });
    reflectCamera(camera, mirror, [0,0,1,0]);
    updateCamera(mirror, w, canvas.height);
    const mirrorHook = planarReflection(), probeHook = localReflection();
    const mirrorScene = await engine.createScene({
      meshes: [buildMesh({ ...plane(3.2, 1.8), name: 'mirror' }), buildMesh({ ...plane(0.7,0.7), name: 'marker', material: 1 }),
        buildMesh({ ...plane(0.6,0.6), name: 'probe', material: 2 })],
      textures: [{ usage: 'color', target: { width: w, height: canvas.height } },
        { usage: 'color', image: { width: 1, height: 1, data: Uint8Array.of(0,255,0,255) } }],
      materials: [
        { name: 'mirror', unlit: true, colorTexture: 0, hook: mirrorHook.name },
        { unlit: true, color: [1,0,0], doubleSided: true },
        { color: [1,1,1], metallic: 1, roughness: 0.1, hook: probeHook.name, hookTextures: { localRadiance: 1 },
          hookParams: { boxMin: [-2,-2,-2,1], boxMax: [2,2,2,0], capture: [0,0,0,0.1] } },
      ],
      statics: [{ mesh: 0, visibility: 2 }, { mesh: 1, position: [-0.75,0,1], visibility: 1 },
        { mesh: 2, position: [0.75,0,1], visibility: 2 }],
    }, { hooks: [mirrorHook, probeHook], ambient: { intensity: 0 }, mergeStatics: false });
    try {
      mirrorScene.envIntensity = 0;
      reflectionProjection(mirrorScene.materials[0].params, mirror.viewProj);
      const views = await engine.prepareViews(mirrorScene, [{ camera: mirror, destination: 0, mask: 1 }, { camera, mask: 2 }]);
      engine.frameViews(mirrorScene, views, ++frames * 1000 / 60);
      const pixels = readCanvas(canvas), a = (w * (canvas.height >> 1) + (w >> 1) - 80) * 4, b = a + 160 * 4;
      errors += engine.stats.gpuErrors;
      check('a marker hidden from the main view is visible in the planar reflection', pixels[a] > 170 && pixels[a + 1] < 15,
        { red: pixels[a], green: pixels[a + 1] });
      check('local reflected radiance reaches the metal independently of the sky', pixels[b + 1] > 170 && pixels[b] < 15,
        { red: pixels[b], green: pixels[b + 1] });
      views.release();
    } finally { mirrorScene.destroy(); }
    check('backend and GPU validation', engine.backend === backend && errors === 0, { backend: engine.backend, errors });
  } finally { engine.destroy(); }
  finishChecks();
}

run().then(() => {
  function tick(): void { harness.frame++; requestAnimationFrame(tick); }
  tick();
}).catch(error => fail(String(error?.stack ?? error)));
