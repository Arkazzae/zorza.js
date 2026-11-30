// Orbit controller for viewers and tools: yaw/pitch/distance around a target,
// driven by pointer drag and wheel. Event handlers run only on input.

import { lookAt, type Camera } from './camera.ts';
import { clamp } from '../core/math/scalar.ts';

export interface Orbit {
  yaw: number;
  pitch: number;
  distance: number;
  readonly target: Float32Array;
  minDistance: number;
  maxDistance: number;
}

export function createOrbit(yaw = 0.6, pitch = 0.35, distance = 6): Orbit {
  return { yaw, pitch, distance, target: new Float32Array(3), minDistance: 0.5, maxDistance: 100 };
}

/** Writes the orbit pose into the camera (allocation-free). */
export function applyOrbit(o: Orbit, cam: Camera): void {
  const cp = Math.cos(o.pitch);
  const x = o.target[0] + Math.sin(o.yaw) * cp * o.distance;
  const y = o.target[1] + Math.sin(o.pitch) * o.distance;
  const z = o.target[2] + Math.cos(o.yaw) * cp * o.distance;
  lookAt(cam, x, y, z, o.target[0], o.target[1], o.target[2]);
}

/** Attaches drag-to-rotate and wheel-to-zoom; returns a detach function. */
export function attachOrbit(o: Orbit, element: HTMLElement): () => void {
  let dragging = false, lx = 0, ly = 0;
  const down = (e: PointerEvent): void => { dragging = true; lx = e.clientX; ly = e.clientY; element.setPointerCapture(e.pointerId); };
  const move = (e: PointerEvent): void => {
    if (!dragging) return;
    o.yaw -= (e.clientX - lx) * 0.005;
    o.pitch = clamp(o.pitch + (e.clientY - ly) * 0.005, -1.45, 1.45);
    lx = e.clientX; ly = e.clientY;
  };
  const up = (): void => { dragging = false; };
  const wheel = (e: WheelEvent): void => {
    e.preventDefault();
    o.distance = clamp(o.distance * Math.exp(e.deltaY * 0.001), o.minDistance, o.maxDistance);
  };
  element.addEventListener('pointerdown', down);
  element.addEventListener('pointermove', move);
  element.addEventListener('pointerup', up);
  element.addEventListener('pointercancel', up);
  element.addEventListener('wheel', wheel, { passive: false });
  return () => {
    element.removeEventListener('pointerdown', down);
    element.removeEventListener('pointermove', move);
    element.removeEventListener('pointerup', up);
    element.removeEventListener('pointercancel', up);
    element.removeEventListener('wheel', wheel);
  };
}
