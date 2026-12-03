import { judgePairedRatios, noiseMargin } from '../../tools/bench/gate.ts';
import type { comparePhysics2D } from './compare.ts';

type SceneReport = Awaited<ReturnType<typeof comparePhysics2D>>['scenes'][number];

export function judgePileGate(scene: SceneReport) {
  const { control } = scene;
  const zorza = scene.rows.find(row => row.engine === 'zorza');
  const rapier = scene.rows.find(row => row.engine === 'rapier');
  if (!zorza || !rapier || ![zorza, rapier].every(row => row.quality.ok && row.timedQuality?.ok)) {
    return { verdict: 'quality-fail' as const };
  }
  const margin = control ? noiseMargin(control.calibration) : null;
  const validation = control?.validation ?? [];
  const ties = margin === null ? 0 : validation.filter(ratio => Math.abs(ratio - 1) <= margin).length;
  const valid = validation.length >= 5 && ties / validation.length >= 0.95;
  const ratios = zorza.timing.map((row, i) => (rapier.timing[i]?.meanMs ?? NaN) / row.meanMs);
  const result = judgePairedRatios(ratios, valid ? margin : null, 9);
  return { ...result, margin, validation: { pairs: validation.length, ties } };
}
