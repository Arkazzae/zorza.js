// One edited UV rectangle in a nearest-filtered bitmap atlas.
import { defineStruct } from '../gpu/struct-layout.ts';

export const GlyphRegion = defineStruct('Region', [['rect', 'vec4f']]);
