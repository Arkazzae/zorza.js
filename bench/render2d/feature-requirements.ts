export type Backend = 'webgpu' | 'webgl2';
export type Reference = 'alpha060' | 'alphalayers' | 'canvas2d' | 'full' | 'pixi' | 'retained060' | 'rgba060';
export type Metric = 'captureMs' | 'cpuMeanMs' | 'cpuP99Ms' | 'firstDrawMs' | 'firstFrameMs' | 'frameP99Ms' | 'gpuMs';

export const featureCases = [
  'data448', 'data896', 'chunks', 'blend-alpha1000', 'blend-alpha10000', 'blend-mixed1000',
  'blend-mixed10000', 'shapes-debug', 'shapes-flow', 'bloom448', 'bloom896', 'targets', 'hooks', 'cameras',
] as const;
export type FeatureCase = typeof featureCases[number];

export interface ComparisonRule {
  metric: Metric;
  reference: Reference;
  threshold: 'win' | 'no-regression';
  scope?: string;
  diagnostic?: boolean;
}
interface Requirements {
  native: string;
  width: number;
  height: number;
  match: 'exact' | 'probes' | 'luma';
  comparisons: ComparisonRule[];
}

const cpu = (references: Reference[], threshold: ComparisonRule['threshold'] = 'win'): ComparisonRule[] =>
  references.map(reference => ({ metric: 'cpuMeanMs', reference, threshold }));
const blend = (reference: Reference): ComparisonRule[] => [
  ...cpu([reference], 'no-regression'), { metric: 'cpuP99Ms', reference, threshold: 'no-regression' },
];

export function featureRequirements(name: FeatureCase): Requirements {
  switch (name) {
    case 'data448':
    case 'data896':
      return { native: 'map', width: name === 'data448' ? 448 : 896, height: name === 'data448' ? 252 : 504,
        match: 'exact', comparisons: cpu(['canvas2d', 'pixi', 'rgba060']) };
    case 'chunks':
      return { native: 'chunks', width: 896, height: 504, match: 'exact', comparisons: cpu(['full', 'canvas2d']) };
    case 'blend-alpha1000':
    case 'blend-alpha10000':
      return { native: 'alpha', width: 896, height: 504, match: 'exact', comparisons: blend('alpha060') };
    case 'blend-mixed1000':
    case 'blend-mixed10000':
      return { native: 'mixed', width: 896, height: 504, match: 'probes', comparisons: blend('alphalayers') };
    case 'shapes-debug':
    case 'shapes-flow':
      return { native: 'engine', width: name === 'shapes-flow' ? 448 : 896, height: name === 'shapes-flow' ? 252 : 504,
        match: name === 'shapes-flow' ? 'probes' : 'exact', comparisons: cpu(['canvas2d', 'pixi', 'retained060']) };
    case 'bloom448':
    case 'bloom896':
      return { native: 'engine', width: name === 'bloom448' ? 448 : 896, height: name === 'bloom448' ? 252 : 504,
        match: 'luma', comparisons: [{ metric: 'gpuMs', reference: 'pixi', threshold: 'win' }] };
    case 'targets':
      return { native: 'engine', width: 448, height: 252, match: 'exact', comparisons: [
        ...cpu(['pixi']), { metric: 'captureMs', reference: 'pixi', threshold: 'win' },
        { metric: 'captureMs', reference: 'canvas2d', threshold: 'win', scope: 'reconstructed pilot composition' },
        { metric: 'frameP99Ms', reference: 'pixi', threshold: 'no-regression', scope: 'whole capture run', diagnostic: true },
        { metric: 'frameP99Ms', reference: 'canvas2d', threshold: 'no-regression', scope: 'whole capture run', diagnostic: true },
      ] };
    case 'hooks':
      return { native: 'engine', width: 896, height: 504, match: 'exact', comparisons: [
        { metric: 'gpuMs', reference: 'pixi', threshold: 'win' }, ...cpu(['canvas2d']),
      ] };
    case 'cameras':
      return { native: 'engine', width: 391, height: 739, match: 'exact', comparisons: cpu(['canvas2d'], 'no-regression') };
  }
}

export function referenceIdentity(name: FeatureCase, reference: Reference): string {
  switch (reference) {
    case 'pixi':
      if (name.startsWith('bloom')) return 'PixiJS 8.22.0 AdvancedBloomFilter (pixi-filters 6.1.5)';
      if (name.startsWith('shapes')) return 'PixiJS 8.22.0 Graphics';
      if (name === 'targets') return 'PixiJS 8.22.0 render textures and renderer pixel extraction';
      if (name === 'hooks') return 'PixiJS 8.22.0 Mesh with the matching contour shader';
      return 'PixiJS 8.22.0 texture updated from CPU colouring';
    case 'canvas2d':
      if (name === 'cameras') return 'Hand-written CSS-transform viewport and labels';
      if (name === 'targets') return 'Canvas2D reconstructed pilot capture composition';
      if (name === 'chunks') return 'Canvas2D dirty-cell colouring and dirty-rectangle putImageData';
      if (name === 'hooks') return 'CPU contouring and Canvas2D';
      if (name.startsWith('shapes')) return 'Canvas2D paths';
      return 'Canvas2D full CPU colouring and putImageData';
    case 'full': return 'Candidate full upload of the same surface format';
    case 'alphalayers': return 'Candidate three alpha layers';
    case 'alpha060': return 'Tagged Zorza v0.6.0 alpha atlas path';
    case 'rgba060': return 'Tagged Zorza v0.6.0 RGBA upload and draw';
    case 'retained060': return 'Retained line pool driven by tagged Zorza v0.6.0';
  }
}
