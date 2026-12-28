// Imported by a test that makes material tables without a scene build: sets the code for more than plain materials, as
// the scene build does when it meets one (materials.ts needsMaterialOptions).
import { OPTIONS } from '../../src/render/material-options.ts';
import { materialOptions } from '../../src/render/materials.ts';

materialOptions.m = OPTIONS;
