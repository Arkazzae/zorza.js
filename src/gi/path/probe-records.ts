/** What the probe kernels bind from group 2 and the sizes of their storage. */
import { defineStruct } from '../../gpu/struct-layout.ts';

export { PATH_WORKGROUP } from './camera-records.ts';

/** Floats per probe of the source field: 18 of irradiance, 12 of visibility, 3 of offset. */
export const PROBE_FIELD_FLOATS = 33;
/** vec4 per job of the reduced results. */
export const PROBE_RESULT_VECTORS = 14;

/** One probe of a batch, 32 B: its origin, then the cosine and sine of its turn about y. */
export const PathProbeJobStruct = defineStruct('ProbeJob', [['origin', 'vec4f'], ['turn', 'vec4f']]);

/** One batch's constants, 80 B: the receiver's grid as GridLookup reads it, and the batch's size. */
export const PathProbeStruct = defineStruct('PathProbe', [
  ['lo', 'vec3f'], ['jobs', 'u32'], ['hi', 'vec3f'], ['rays', 'u32'], ['inverse', 'vec3f'], ['reach', 'f32'],
  ['dims', 'vec3f'], ['generation', 'u32'], ['maxRayDistance', 'f32'], ['inverseDistance', 'f32'], ['lift', 'f32'],
  ['near', 'f32'],
]);
