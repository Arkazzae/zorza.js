// Recorded camera paths for the tessellation controller: an approach, an orbit, a retreat, jumps (one of them to an
// eye just above the surface, so edges cross the near plane) and an in-band jitter, with stops between them.
// A trace lists every publication as `step:triangles:hash` of the published indices and positions.
import { createTessellationController, plane, sphere, type MeshInput, type TessellationControllerOptions } from '../../src/asset/geometry.ts';
import { createCamera, lookAt, updateCamera } from '../../src/scene-contract/camera.ts';

export interface PathCase {
  readonly mesh: MeshInput;
  readonly options: Omit<TessellationControllerOptions<MeshInput>, 'prepare' | 'release'>;
  readonly width: number;
  readonly height: number;
  readonly maxEdgePixels: number;
  /** Distance at which the orbit runs, and the nearest and farthest distances of the path. */
  readonly near: number;
  readonly far: number;
}

export const pathCases: Record<string, PathCase> = {
  ground: {
    mesh: { name: 'ground', ...plane(4, 4, 3, 3) }, options: { levels: 5 },
    width: 640, height: 480, maxEdgePixels: 12, near: 2, far: 18,
  },
  'capped sphere': {
    mesh: { name: 'sphere', ...sphere(1, 16, 12) }, options: { levels: 5, maxTriangles: 3000 },
    width: 640, height: 480, maxEdgePixels: 10, near: 2.2, far: 16,
  },
  'large ground': {
    mesh: { name: 'ground', ...plane(4, 4, 3, 3) }, options: { levels: 7 },
    width: 1280, height: 720, maxEdgePixels: 6, near: 4.5, far: 14,
  },
};

/** Eye positions and targets of the path, one per update. */
export function pathViews(c: PathCase): Float64Array[] {
  const cam = createCamera({ near: 0.1 });
  const views: Float64Array[] = [];
  const add = (ex: number, ey: number, ez: number, tx = 0, ty = 0, tz = 0) => {
    lookAt(cam, ex, ey, ez, tx, ty, tz);
    updateCamera(cam, c.width, c.height);
    views.push(Float64Array.from(cam.viewProj));
  };
  // The eye sits at an azimuth around +z, 0.7 of its distance off the axis, like the controller's other tests.
  const orbit = (distance: number, degrees: number) => {
    const a = degrees * Math.PI / 180;
    add(0.4 * Math.cos(a) - 0.7 * distance * Math.sin(a), -0.7 * distance * Math.cos(a) - 0.4 * Math.sin(a), distance);
  };
  const stop = () => { for (let i = 0; i < 3; i++) views.push(views[views.length - 1]); };
  for (let d = c.far; d > c.near; d *= 0.92) orbit(d, 0);
  orbit(c.near, 0);
  stop();
  for (let deg = 5; deg <= 120; deg += 5) orbit(c.near, deg);
  stop();
  for (let d = c.near; d < c.far; d *= 1.09) orbit(d, 120);
  stop();
  orbit(c.near * 0.75, 200);
  stop();
  // Just above the surface, looking across it: edges behind the eye cross the near plane.
  add(0.3, -2.5, 0.08, 0.2, 2, 0);
  stop();
  orbit(c.far * 1.6, 300);
  stop();
  orbit(c.near * 1.5, 40);
  stop();
  for (let i = 0; i < 6; i++) orbit(c.near * 1.5 * (1 + (i % 2 ? 0.004 : -0.004)), 40 + (i % 3) * 0.3);
  stop();
  return views;
}

function hash(mesh: MeshInput): string {
  let h = 0x811c9dc5;
  const mix = (v: number) => { h = Math.imul(h ^ v, 0x01000193) >>> 0; };
  const bits = new Uint32Array(Float32Array.from(mesh.positions).buffer);
  for (let i = 0; i < mesh.indices.length; i++) mix(mesh.indices[i]);
  for (let i = 0; i < bits.length; i++) mix(bits[i]);
  return h.toString(16).padStart(8, '0');
}

/** Every publication along the path: `step:triangles:hash`. Preparation is synchronous and every update awaited. */
export async function tracePath(c: PathCase): Promise<string[]> {
  const controller = createTessellationController<MeshInput>(c.mesh, { ...c.options, prepare: mesh => mesh });
  const trace: string[] = [];
  try {
    const views = pathViews(c);
    for (let step = 0; step < views.length; step++) {
      const published = await controller.update({ clipFromLocal: views[step], width: c.width, height: c.height, maxEdgePixels: c.maxEdgePixels });
      if (published) trace.push(`${step}:${controller.triangles}:${hash(controller.current!)}`);
    }
  } finally {
    controller.destroy();
  }
  return trace;
}

/**
 * Publications of the controller at 75dea9ac, before the band check changed. Regenerate only for a change that
 * alters the published plans by design, and give the old and new sequences in its commit.
 */
export const recordedTraces: Record<string, readonly string[]> = {
  'ground': [
    '0:276:bbdc57ba', '2:432:063f8188', '4:576:9d4a8547', '6:888:f601ac2a', '8:1034:11258d9a', '9:1288:f6da0bc9',
    '11:1944:9e66d36b', '13:2873:c50cda1e', '14:3363:71cc2039', '15:3887:a2ff8f97', '16:4751:185d527f', '17:5575:be5a1beb',
    '18:6427:d564a6c5', '19:7978:5c8e7a73', '20:9711:9e47d0e7', '21:11368:7244a266', '22:12814:a645dab4', '23:14018:cfbfcbef',
    '24:14956:dec57478', '25:15668:1dea312f', '27:16324:2dc5064e', '32:16431:953b2f09', '34:16268:d1a649f0', '36:15939:c1f47df2',
    '38:15624:31bf8134', '40:15371:f8124827', '42:15190:39ec8220', '44:15324:114994d7', '46:15583:be9d87c3', '48:15884:0649b100',
    '50:16205:c930ced7', '52:16426:6c0cc81c', '54:16355:b95c9405', '60:15177:9490d206', '62:13361:17e60e37', '64:10243:6d588269',
    '65:8603:ef20f614', '66:7004:96baa455', '67:5849:b3cdfe40', '68:4837:801d1a09', '70:3274:d8a60ff7', '72:2399:676a5df9',
    '73:2184:cdb6e7b4', '75:1404:c3cfccbf', '77:970:ec7641de', '79:601:03a5de91', '81:576:9d4a8547', '83:304:8f632ed0',
    '87:17162:d87e6764', '91:10963:c5c5cddd', '95:144:1df01b7b', '99:11074:783d8dbf',
  ],
  'capped sphere': [
    '0:464:8922ec6c', '2:564:08dbba5d', '4:680:7761f3f5', '6:972:f3720325', '8:1486:5b6ceb2c', '10:1920:31b2f0fb',
    '12:2522:39ab717b', '14:3000:f49004eb', '16:3000:099aa189', '17:3000:643565f1', '19:3000:57670db7', '20:3000:34fdc0e7',
    '21:3000:328aab58', '23:3000:c7886511', '24:3000:70df1262', '29:3000:c2b661fa', '31:3000:f19fe2d2', '33:3000:98ae9ec8',
    '34:3000:4673f1c8', '35:3000:e685a29b', '37:3000:441aeed9', '38:3000:8637b79a', '40:3000:09ae4c72', '41:3000:997af836',
    '43:3000:4de76861', '44:3000:88fedbda', '45:3000:e45a6905', '46:3000:59187441', '47:3000:f785d58f', '48:3000:3283f8c3',
    '49:3000:89860c00', '50:3000:a855190d', '51:3000:5a499713', '56:3000:b1982001', '57:3000:26410eda', '58:3000:25cecdd2',
    '60:3000:32d66683', '62:3000:f6832f14', '64:3000:640a93e9', '66:2576:cdfea21d', '68:1902:a9d67500', '70:1404:06c2a505',
    '72:1020:b8e282e7', '74:662:9205d59e', '76:554:51a6038d', '78:442:b21aa4dd', '82:3000:6b2c8598', '86:3000:9cc5fc3f',
    '90:352:e96a3bf9', '94:3000:0045ee48',
  ],
  'large ground': [
    '0:4160:b63d9bd2', '2:6214:624c585f', '4:9092:7c17af3a', '6:12901:99f14bd5', '7:15325:86a2a71f', '9:19991:4903890b',
    '10:24465:b02407d4', '12:34855:27f54c8a', '13:44035:b41ff7d4', '19:47397:6ed50c3b', '22:45392:42804863', '24:44155:6f450104',
    '27:43603:04a398a7', '31:44190:f6dc0471', '34:46226:51f175ab', '37:48131:b70ba110', '40:48880:e6351992', '46:42663:84b2703c',
    '47:35030:954633bc', '48:29530:fe19c903', '50:18742:4f69b8da', '52:13549:862d6181', '54:9316:cc6c8035', '56:8296:85525899',
    '58:4483:67c57f0b', '62:86537:49c4f656', '66:139979:8d745649', '70:2304:64448407', '74:18572:97e61752',
  ],
};
