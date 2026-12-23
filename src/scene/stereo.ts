// A stereo pair derived from one camera: two eyes beside it, their axes parallel to its own, each projection shifted
// sideways so that both frustums meet at the convergence distance (an off-axis pair, which adds no vertical parallax as
// turning the eyes inwards would). The pair is drawn as two camera views (Engine.prepareViews), each with its own
// temporal history; shadow cascades are fitted to the one camera for both.

import { fail } from '../core/assert.ts';
import { createCamera, updateCamera, type Camera } from '../scene-contract/camera.ts';

/** createStereoCamera's options. */
export interface StereoCameraOptions {
  /** Distance between the eyes in world units, 0 or more. @default 0.064 */
  readonly eyeDistance?: number;
  /**
   * Distance along the view axis at which a point lands on the same place in both pictures, above 0. Infinity keeps the
   * two views parallel. @default Infinity
   */
  readonly convergence?: number;
}

/** One eye as a camera view, in the form Engine.prepareViews takes. */
export interface StereoView {
  readonly camera: Camera;
  readonly rect?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
  readonly destination?: number;
  readonly temporalScale?: number;
}

export interface StereoCamera {
  readonly left: Camera;
  readonly right: Camera;
  /** Live: the next update reads it. World units. */
  eyeDistance: number;
  /** Live: the next update reads it. World units, or Infinity for parallel views. */
  convergence: number;
  /**
   * Places both eyes beside `camera`, which must be perspective unless projections were given. Call it every frame the
   * camera moves, before frameViews. `aspect` is one eye's width over its height, which the shadow cascades are fitted
   * to. Allocation-free.
   */
  update(camera: Camera, aspect?: number): void;
  /**
   * Draws the eyes with these projection matrices (column-major, reverse-Z, as Camera.proj) instead of the derived
   * ones, or with the derived ones again for null. They are copied on each update of an eye's matrices, so a caller may
   * rewrite the arrays.
   */
  setProjections(projections: readonly [left: Float32Array, right: Float32Array] | null): void;
  /**
   * The two eyes side by side over a `width` × `height` canvas, left eye on the left. `temporal` gives each eye its own
   * temporal antialiasing history.
   */
  sideBySide(width: number, height: number, temporal?: boolean): StereoView[];
  /** The two eyes into two view targets (TextureDesc.target); `temporalScale` 0.5 to 1 for temporal antialiasing. */
  intoTargets(left: number, right: number, temporalScale?: number): StereoView[];
}

export function createStereoCamera(options: StereoCameraOptions = {}): StereoCamera {
  const { eyeDistance = 0.064, convergence = Infinity } = options;
  const check = (distance: number, meet: number): void => {
    if (!(distance >= 0 && distance < Infinity)) fail(`stereo camera: eyeDistance must be 0 or more, not ${distance}`);
    if (!(meet > 0)) fail(`stereo camera: convergence must be greater than 0, or Infinity, not ${meet}`);
  };
  check(eyeDistance, convergence);
  const left = createCamera(), right = createCamera();
  let given: readonly [Float32Array, Float32Array] | null = null;

  const stereo: StereoCamera = {
    left, right, eyeDistance, convergence,
    update(camera, aspect = camera.aspect) {
      check(stereo.eyeDistance, stereo.convergence);
      if (given === null && camera.projection !== 'perspective') fail('stereo camera: an off-axis pair needs a perspective camera');
      const p = camera.position, t = camera.target, u = camera.up;
      const fx = t[0] - p[0], fy = t[1] - p[1], fz = t[2] - p[2];
      let x = fy * u[2] - fz * u[1], y = fz * u[0] - fx * u[2], z = fx * u[1] - fy * u[0];
      const length = Math.hypot(x, y, z);
      if (!(length > 0)) fail('stereo camera: the camera looks along its up vector, or at its own position');
      const half = stereo.eyeDistance / 2 / length;
      x *= half; y *= half; z *= half;
      place(left, camera, -x, -y, -z);
      place(right, camera, x, y, z);
      // The cascades of the one camera serve both eyes: the shadow maps then hold the same tiles for both.
      updateCamera(camera, aspect);
      left.shadowCamera = camera;
      right.shadowCamera = camera;
    },
    setProjections(projections) {
      if (projections !== null && !(projections.length === 2 && projections[0].length === 16 && projections[1].length === 16)) {
        fail('stereo camera: give two 4 × 4 projection matrices, or null');
      }
      given = projections;
    },
    sideBySide(width, height, temporal = false) {
      const half = Math.floor(width / 2), temporalScale = temporal ? 1 : undefined;
      return [
        { camera: left, rect: { x: 0, y: 0, width: half, height }, temporalScale },
        { camera: right, rect: { x: half, y: 0, width: width - half, height }, temporalScale },
      ];
    },
    intoTargets(a, b, temporalScale) {
      return [{ camera: left, destination: a, temporalScale }, { camera: right, destination: b, temporalScale }];
    },
  };
  /** The eye's projection after its update: the given matrix, or its own with the centre moved sideways. */
  const lens = (eye: 0 | 1, sign: number) => (proj: Float32Array): void => {
    if (given !== null) proj.set(given[eye]);
    // x of a point on the middle axis at the convergence distance comes out 0 in both eyes.
    else proj[8] += sign * proj[0] * stereo.eyeDistance / (2 * stereo.convergence);
  };
  left.lens = lens(0, 1);
  right.lens = lens(1, -1);
  return stereo;
}

function place(eye: Camera, from: Camera, x: number, y: number, z: number): void {
  eye.projection = from.projection;
  eye.fovY = from.fovY; eye.height = from.height; eye.near = from.near; eye.far = from.far;
  eye.up.set(from.up);
  eye.position[0] = from.position[0] + x; eye.position[1] = from.position[1] + y; eye.position[2] = from.position[2] + z;
  eye.target[0] = from.target[0] + x; eye.target[1] = from.target[1] + y; eye.target[2] = from.target[2] + z;
}
