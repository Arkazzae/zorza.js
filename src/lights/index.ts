// Lights with a shape or another decay (zorzajs/lights): descriptions for SceneContent.lights. A scene with one loads their code and
// data with the content; a game that imports none of this downloads none of it.

export { PROJECTOR_MAX_SIZE, projectorLight, type ProjectorLightOptions, type ProjectorPicture } from './projector.ts';
export { areaLight, type AreaLightOptions } from './area.ts';
export { iesLight, type IesLightOptions } from './ies.ts';
export { parseIes, type IesProfile } from './ies-parse.ts';
export { withDecay } from './decay.ts';
