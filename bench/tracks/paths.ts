// Camera paths of the measuring tracks: keyframes of eye and heading, interpolated linearly. A rapid turn is a large
// yaw change over a few frames; a cut is a jump between two adjacent frames. The manifests (manifest.ts) are written
// from these and are what a run replays.

export interface Key {
  readonly frame: number;
  readonly eye: readonly [number, number, number];
  /** Radians about +Y; 0 looks along −Z, positive turns left (towards −X). */
  readonly yaw: number;
  /** Radians above the horizon. */
  readonly pitch: number;
}

export interface TrackEvent {
  /** `cut:<what>`, `turn:<what>` or `door:<what>`. */
  readonly name: string;
  /** First and last frame of the event; a cut has `from === to`, the first frame of the new shot. */
  readonly from: number;
  readonly to: number;
}

export interface TrackPath {
  readonly frames: number;
  readonly keys: readonly Key[];
  readonly events: readonly TrackEvent[];
  /** Frames a capture run keeps. */
  readonly capture: readonly number[];
}

export interface Pose {
  readonly eye: [number, number, number];
  readonly target: [number, number, number];
}

/** The pose of `frame` on `keys` (ascending frames): linear between the two keys around it, held outside them. */
export function poseAt(keys: readonly Key[], frame: number): Pose {
  let i = 0;
  while (i + 1 < keys.length && keys[i + 1].frame <= frame) i++;
  const a = keys[i], b = keys[Math.min(i + 1, keys.length - 1)];
  const t = b.frame > a.frame ? Math.min(Math.max((frame - a.frame) / (b.frame - a.frame), 0), 1) : 0;
  const mix = (x: number, y: number): number => x + (y - x) * t;
  const eye: [number, number, number] = [mix(a.eye[0], b.eye[0]), mix(a.eye[1], b.eye[1]), mix(a.eye[2], b.eye[2])];
  const yaw = mix(a.yaw, b.yaw), pitch = mix(a.pitch, b.pitch), c = Math.cos(pitch);
  return { eye, target: [eye[0] - Math.sin(yaw) * c * 10, eye[1] + Math.sin(pitch) * 10, eye[2] - Math.cos(yaw) * c * 10] };
}
