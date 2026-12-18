import { ClusterStream, packClusterMesh, type ClusterMesh } from '../../src/cluster-lod/index.ts';
import type { Camera, Engine } from '../../src/engine.ts';
import { check } from '../lifecycle/harness.ts';

/** Draw while one page per animation frame becomes available. Include preparation and the publication boundary. */
export async function measureStream(engine: Engine, camera: Camera, mesh: ClusterMesh, backend: string): Promise<void> {
  const { manifest, pages } = packClusterMesh(mesh);
  const root = manifest.levels[0], full = manifest.levels.at(-1)!;
  const budget = root.bytes + full.bytes;
  const missing = new Error('Missing second page');
  let attempt = 0;
  const stream = await ClusterStream.open(manifest, async page => {
    if (attempt) {
      await frame();
      if (page === full.firstPage + 1) {
        if (attempt === 1) throw missing;
        // Hold the second page back for two additional frames on retry.
        await frame();
        await frame();
      }
    }
    return pages[page];
  }, budget);
  const scene = await engine.createScene({ meshes: [stream.mesh], materials: [{ color: [0.8,0.28,0.1], unlit: true }],
    statics: [{ mesh: 0, position: [-1,0,0] }] }, { editable: true });
  const expectedRoot = 2 * root.indexCount / 3, expectedFull = 2 * full.indexCount / 3;
  let previous = 0, peakInterval = 0, peakCpu = 0, peakBytes = 0, count = 0, seenFull = false;
  async function frame(): Promise<void> {
    await new Promise(requestAnimationFrame);
    const now = performance.now();
    if (attempt) {
      if (previous) peakInterval = Math.max(peakInterval, now - previous);
      previous = now;
      count++;
      peakBytes = Math.max(peakBytes, stream.loadingBytes + stream.residentBytes);
      stream.sample(0);
    }
    engine.frame(scene, camera, now);
    const stats = engine.stats, n = stats.dynamicTriangles;
    if (stats.gpuErrors) throw new Error('GPU error during streaming');
    if (attempt) peakCpu = Math.max(peakCpu, stats.cpuMs.total);
    if (n === expectedFull && stream.level !== 0) seenFull = true;
    if (n !== (seenFull ? expectedFull : expectedRoot)) throw new Error('Unexpected relief cut ' + n);
  }
  try {
    scene.add(0, { position: [1,0,0] });
    for (let i = 0; i < 12; i++) await frame();
    attempt = 1;
    await frame();
    try {
      await stream.request(0);
      throw new Error('Expected missing page');
    } catch (e) { if (e !== missing) throw e; }
    check('a missing page releases the pending bytes without publishing', stream.level === 0 &&
      stream.uploadBytes === 0 && stream.loadingBytes === 0 && stream.residentBytes === root.bytes,
      { resident: stream.residentBytes, loading: stream.loadingBytes, payload: stream.uploadBytes });
    attempt = 2;
    if (!await stream.request(0)) throw new Error('Retry did not produce the full hierarchy');
    const edit = scene.edit();
    edit.replaceMesh(0, stream.mesh);
    const done = edit.commit();
    let settled = false;
    void done.then(() => { settled = true; }, () => { settled = true; });
    for (let k = 0; !settled && k < 120; k++) await frame();
    if (!settled) throw new Error('Edit did not settle');
    const published = await done;
    // Cover the first complete frame and the interval following it, without a synchronous readback.
    await frame();
    await frame();
    const fallback = stream.fallbackFrames;
    const expectedFallback = 1 + 2 + full.checksums.length + 2; // Request frame, failed reads, retry and held frames.
    check('the retry keeps a complete cut and stays within the stream budget', engine.backend === backend &&
      engine.stats.renderWidth === innerWidth && engine.stats.renderHeight === innerHeight &&
      seenFull && expectedRoot < expectedFull && fallback === expectedFallback &&
      peakBytes === budget && stream.uploadBytes === published.uploadBytes && published.uploadBytes > 0,
      { pages: full.checksums.length, pageBytes: manifest.pageBytes, peakBytes, budget, fallback, count,
        expectedRoot, expectedFull, payload: stream.uploadBytes, gpuUpload: published.uploadBytes,
        width: engine.stats.renderWidth, height: engine.stats.renderHeight, peakInterval, peakCpu });
  } finally { scene.destroy(); }
}
