export type Vec3 = readonly [number, number, number];

export interface RoomBox {
  readonly name: string;
  readonly position: Vec3;
  readonly size: Vec3;
  readonly albedo: Vec3;
}

export interface RoomLight {
  readonly position: Vec3;
  readonly intensity: number;
  readonly range: number;
}

export const receiver: RoomBox = { name: 'diffuse receiver', position: [0, 0.6, -0.07], size: [8, 3.8, 0.14], albedo: [0.68, 0.68, 0.68] };
export const red: RoomBox = { name: 'off-camera red relay', position: [-4.3, 0.9, 2.2], size: [0.1, 2.8, 2.8], albedo: [0.82, 0.045, 0.025] };
export const blue: RoomBox = { name: 'off-camera blue relay', position: [4.3, 0.9, 2.2], size: [0.1, 2.8, 2.8], albedo: [0.025, 0.065, 0.82] };
export const redBaffle: RoomBox = { name: 'red direct-light baffle', position: [-2.6, 2.05, 2.13], size: [0.13, 1.0, 1.26], albedo: [0, 0, 0] };
export const blueBaffle: RoomBox = { name: 'blue direct-light baffle', position: [2.6, 2.05, 2.13], size: [0.13, 1.0, 1.26], albedo: [0, 0, 0] };
export const partition: RoomBox = { name: 'movable thin partition', position: [0, 0.75, 2.45], size: [0.08, 4.5, 5], albedo: [0, 0, 0] };
export const shutter: RoomBox = { name: 'movable bounce shutter', position: [-2.35, 0.8, 2.3], size: [0.16, 4.2, 4.8], albedo: [0, 0, 0] };
export const room = [receiver, red, blue, redBaffle, blueBaffle, partition, shutter] as const;
export const openPartition: Vec3 = [0, 7, 2.45];
export const openShutter: Vec3 = [-2.35, 7, 2.3];
export const redLight: RoomLight = { position: [-3.1, 2.4, 2.7], intensity: 30, range: 6.3 };
export const blueLight: RoomLight = { ...redLight, position: [3.1, 2.4, 2.7] };
export const probes: readonly Vec3[] = [[-1.1, 0.55, 0], [1.1, 0.55, 0]];
export const cameraHeight = 5.3;
export const cameraY = 0.55;
export const gridBounds = { min: [-3.8, -0.7, -0.45], max: [3.8, 2.45, 4.35] } as const;
export const gridSize = [13, 6, 9] as const;
export const maxRayDistance = 13;

export interface RoomState {
  readonly name: string;
  readonly light: RoomLight;
  readonly partitionPosition: Vec3;
  readonly shutterPosition: Vec3;
}

export const states: readonly RoomState[] = [
  { name: 'red open', light: redLight, partitionPosition: openPartition, shutterPosition: openShutter },
  { name: 'red partition', light: redLight, partitionPosition: partition.position, shutterPosition: openShutter },
  { name: 'red shutter', light: redLight, partitionPosition: partition.position, shutterPosition: shutter.position },
  { name: 'blue partition', light: blueLight, partitionPosition: partition.position, shutterPosition: openShutter },
  { name: 'blue open', light: blueLight, partitionPosition: openPartition, shutterPosition: openShutter },
  { name: 'red restored', light: redLight, partitionPosition: openPartition, shutterPosition: openShutter },
];

export function boxesFor(state: RoomState): readonly RoomBox[] {
  return [receiver, red, blue, redBaffle, blueBaffle,
    { ...partition, position: state.partitionPosition }, { ...shutter, position: state.shutterPosition }];
}
