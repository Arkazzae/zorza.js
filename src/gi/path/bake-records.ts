/** The lightmap kernel's uniform: which samples of how many this dispatch adds. */
import { defineStruct } from '../../gpu/struct-layout.ts';

export const PathBakeStruct = defineStruct('PathBake', [
  ['first', 'u32'], ['count', 'u32'], ['total', 'u32'], ['bounces', 'u32'], ['seed', 'u32'], ['texels', 'u32'],
  ['unused0', 'u32'], ['unused1', 'u32'],
]);

export { PATH_WORKGROUP } from './camera-records.ts';
