import assert from 'node:assert/strict';
import { test } from 'node:test';
import { particleDepthProbe } from '../../bench/quality/particle-parity.ts';
import type { Picture } from '../../bench/quality/metrics.ts';

const picture = (luma: number): Picture => ({ width: 640, height: 360, rgb: new Uint8Array(640 * 360 * 3).fill(luma) });

test('the shifted S5 panel requires fading on one side of the billboard', () => {
  const hard = picture(128);
  const uniformFade = picture(120);
  const panelFade = picture(128);

  for (const frame of [60, 180, 420]) {
    const center = particleDepthProbe(hard, hard, frame).x;
    for (let y = 0; y < panelFade.height; y++) {
      const start = y * panelFade.width * 3;
      panelFade.rgb.fill(120, start, start + center * 3);
      panelFade.rgb.fill(128, start + center * 3, start + panelFade.width * 3);
    }

    assert.ok(particleDepthProbe(uniformFade, hard, frame).passed);
    assert.equal(particleDepthProbe(uniformFade, hard, frame, true).passed, false);
    assert.equal(particleDepthProbe(hard, hard, frame, true).passed, false);
    assert.ok(particleDepthProbe(panelFade, hard, frame, true).passed);
  }
});
