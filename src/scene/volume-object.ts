import { fail } from '../core/assert.ts';
import type { Named } from '../scene-contract/content-types.ts';
import type { VolumeDensityRegion } from '../render/volume-density.ts';
import type { VolumeDesc, VolumeMedium, VolumePose, VolumeStorage } from '../render/volume-fields.ts';
import { LiveVector } from './instance-transform.ts';
import { namedObjects, type NamedObjects } from './instance-transform.ts';

export interface Volume {
  /** World position of the centre, in metres. */
  readonly position: LiveVector;
  /** Normalized quaternion in x, y, z, w order. Reading gives a copy. */
  get rotation(): number[];
  set rotation(value: ArrayLike<number>);
  /** Replace the optical properties of the box. */
  set medium(value: VolumeMedium);
  /** Replace the environment's ambient light in this box (VolumeDesc.ambient); null gives it back. */
  set ambient(value: ArrayLike<number> | null);
  /** The light channels the box takes (VolumeDesc.lightMask). */
  get lightMask(): number;
  set lightMask(value: number);
  /** Move the clear air before the eye (VolumeDesc.nearFade) of a box made with one; null turns it off. */
  set nearFade(value: ArrayLike<number> | null);
  /** Change part of the pose, preserving omitted components. */
  set(pose: Partial<VolumePose>): void;
  /** Replace all R8 density bytes or a rectangular region. */
  write(density: Uint8Array, region?: VolumeDensityRegion): void;
}

/** An empty list is none, unless `reserve` (SceneOptions.reserveVolumes) asks for a pass without boxes. */
export function volumeList(boxes: Named<VolumeDesc>, reserve?: boolean): readonly VolumeDesc[] | undefined {
  if (!boxes || typeof boxes !== 'object') fail('volumes must be a list or a record');
  const list = Array.isArray(boxes) ? boxes as VolumeDesc[] : Object.entries(boxes).map(([name, box]) => {
    if (box?.name !== undefined && box.name !== name) fail(`volumes.${name}: use the record key as the name`);
    return { ...box, name } as VolumeDesc;
  });
  for (const box of list) {
    const name = box?.name;
    if (name !== undefined && (typeof name !== 'string' || !name || /^\d+$/.test(name) || name in Array.prototype)) {
      fail(`invalid volume name ${String(name)}`);
    }
  }
  return reserve || list.length ? list : undefined;
}

/** The object of each box: addVolume lists the boxes anew, and a second object would keep a position of its own. */
const made = new WeakMap<object, Volume>();

export function volumeObjects(getStorage: () => VolumeStorage | undefined): NamedObjects<Volume> {
  const names = getStorage()?.fields.map(f => f.name) ?? [];
  return namedObjects<Volume>(names, i => {
    // Retain only the pose arrays. A kept position must not keep the density texture alive.
    const field = getStorage()!.fields[i], known = made.get(field);
    if (known !== undefined) return known;
    const { box, halfSize, rotation } = field;
    const data = box.slice(12, 15);
    const pose: VolumePose = { position: data, halfSize, rotation };
    function update() {
      try {
        getStorage()!.fields[i].setPose(pose);
      } finally {
        data[0] = box[12]; data[1] = box[13]; data[2] = box[14];
        pose.position = data; pose.halfSize = halfSize; pose.rotation = rotation;
      }
    }
    const position = new LiveVector(data, 0, update, `volume ${i} position`);
    const volume: Volume = {
      position,
      get rotation(): number[] { getStorage(); return Array.from(rotation); },
      set rotation(value: ArrayLike<number>) { pose.rotation = value; update(); },
      set medium(value: VolumeMedium) { getStorage()!.fields[i].setMedium(value); },
      set ambient(value: ArrayLike<number> | null) { getStorage()!.fields[i].setAmbient(value); },
      get lightMask(): number { return getStorage()!.fields[i].lightMask; },
      set lightMask(value: number) { getStorage()!.fields[i].setLightMask(value); },
      set nearFade(value: ArrayLike<number> | null) { getStorage()!.fields[i].setNearFade(value); },
      set(value) {
        if (value.position !== undefined) pose.position = value.position;
        if (value.halfSize !== undefined) pose.halfSize = value.halfSize;
        if (value.rotation !== undefined) pose.rotation = value.rotation;
        update();
      },
      write(density, region) {
        const storage = getStorage()!;
        storage.uploadBytes += storage.fields[i].density.write(density, region);
      },
    };
    made.set(field, volume);
    return volume;
  }, 'volume');
}
