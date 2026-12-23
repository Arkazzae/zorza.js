// Package entry `zorzajs/controls`: the camera controls beside the orbit and the stereo pair, kept out of the `zorzajs` start. Only
// re-exports: nothing here runs at module load.

export { createFlight, type Flight, type FlightGamepad, type FlightOptions, type FlightSettings } from './flight.ts';
export { createMapControls, type MapControls, type MapControlsOptions, type MapSettings } from './map-controls.ts';
export { createArcball, type Arcball, type ArcballOptions, type ArcballSettings } from './arcball.ts';
export { createStereoCamera, type StereoCamera, type StereoCameraOptions, type StereoView } from './stereo.ts';
export type { PointerClaim } from './pointer-claim.ts';
