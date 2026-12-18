import type { VolumeDensityRegion } from '../render/volume-density.ts';
import type { VolumeMedium, VolumePose, VolumeStorage } from '../render/volume-fields.ts';
import { LiveVector } from './live-vector.ts';
import { namedObjects, type NamedObjects } from './named.ts';

export interface Volume {
  /** World position of the centre, in metres. */
  readonly position: LiveVector;
  /** Normalized quaternion in x, y, z, w order. Reading gives a copy. */
  get rotation(): number[];
  set rotation(value: ArrayLike<number>);
  /** Replace the optical properties of the box. */
  set medium(value: VolumeMedium);
  /** Change part of the pose, preserving omitted components. */
  set(pose: Partial<VolumePose>): void;
  /** Replace all R8 density bytes or a rectangular region. */
  write(density: Uint8Array, region?: VolumeDensityRegion): void;
}

export function volumeObjects(getStorage: () => VolumeStorage | undefined): NamedObjects<Volume> {
  const fields = getStorage()?.fields ?? [];
  return namedObjects<Volume>(fields.map(f => f.name), i => {
    const field = fields[i], data = field.box.slice(12, 15);
    const pose: VolumePose = { position: data, halfSize: field.halfSize, rotation: field.rotation };
    function update() {
      try {
        getStorage();
        field.setPose(pose);
      } finally {
        data[0] = field.box[12]; data[1] = field.box[13]; data[2] = field.box[14];
        pose.position = data; pose.halfSize = field.halfSize; pose.rotation = field.rotation;
      }
    }
    const position = new LiveVector(data, 0, update, `volume ${i} position`);
    return {
      position,
      get rotation() { getStorage(); return Array.from(field.rotation); },
      set rotation(value: ArrayLike<number>) { pose.rotation = value; update(); },
      set medium(value: VolumeMedium) { getStorage(); field.setMedium(value); },
      set(value) {
        if (value.position !== undefined) pose.position = value.position;
        if (value.halfSize !== undefined) pose.halfSize = value.halfSize;
        if (value.rotation !== undefined) pose.rotation = value.rotation;
        update();
      },
      write(density, region) { getStorage()!.uploadBytes += field.density.write(density, region); },
    };
  }, 'volume');
}
