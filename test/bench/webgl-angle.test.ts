// tools/bench/webgl-angle.ts: a WebGL row keeps the caller's ANGLE flags while they make a WebGL 2 context, falls back
// to GL-backed ANGLE only when they make none, and a software renderer stays refused in a timed row.

import assert from 'node:assert/strict';
import test from 'node:test';
import { glRendererProblem } from '../../tools/bench/cross-engine.ts';
import { softwareGlRenderer } from '../../tools/bench/engines.ts';
import { angleGlFallback, decideWebGlFlags, resolveWebGlFlags, settledWebGlFlags, type GlProbe } from '../../tools/bench/webgl-angle.ts';

const VULKAN = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=vulkan', '--ignore-gpu-blocklist'];
const GL = ['--enable-unsafe-webgpu', '--enable-features=Vulkan', '--use-angle=gl', '--ignore-gpu-blocklist'];
const RADV = 'ANGLE (AMD, Vulkan 1.4.311 (AMD Radeon AI PRO R9700 (RADV GFX1201) (0x00007551)), radv-Mesa 25.2.8)';
const LLVMPIPE = 'ANGLE (Mesa, llvmpipe (LLVM 20.1.2 256 bits), OpenGL 4.5)';

/** A probe that answers by the ANGLE flag and records every flag set it was asked about. */
function fakeProbe(answers: Record<string, string | null>): { probe: GlProbe; asked: string[][] } {
  const asked: string[][] = [];
  const probe: GlProbe = async (flags) => {
    asked.push([...flags]);
    const angle = flags.find((f) => f.startsWith('--use-angle=')) ?? '';
    return answers[angle] ?? null;
  };
  return { probe, asked };
}

test('hardware WebGL 2 with the caller\'s flags keeps them, after one probe, and names the renderer', async () => {
  const { probe, asked } = fakeProbe({ '--use-angle=vulkan': RADV, '--use-angle=gl': LLVMPIPE });
  const lines: string[] = [];
  const r = await decideWebGlFlags(VULKAN, probe, true, (l) => lines.push(l));
  assert.deepEqual(r, { flags: VULKAN, renderer: RADV, fellBack: false, software: null });
  assert.deepEqual(asked, [VULKAN]);
  assert.ok(lines.some((l) => l.includes(RADV)));
  assert.equal(glRendererProblem(r.renderer, 'h3'), null);
});

test('no WebGL 2 context with the caller\'s flags falls back to GL-backed ANGLE and names what that draws on', async () => {
  const { probe, asked } = fakeProbe({ '--use-angle=vulkan': null, '--use-angle=gl': 'ANGLE (AMD, AMD Radeon (radeonsi, gfx1201), OpenGL 4.6)' });
  const lines: string[] = [];
  const r = await decideWebGlFlags(VULKAN, probe, true, (l) => lines.push(l));
  assert.deepEqual(r.flags, GL);
  assert.ok(r.fellBack && r.software === null);
  assert.deepEqual(asked, [VULKAN, GL]);
  assert.ok(lines.some((l) => l.includes('radeonsi')));
});

test('a fallback onto a software renderer is taken but stays refused in a timed row', async () => {
  const { probe } = fakeProbe({ '--use-angle=vulkan': null, '--use-angle=gl': LLVMPIPE });
  const r = await decideWebGlFlags(VULKAN, probe, true, () => {});
  assert.ok(r.fellBack);
  assert.equal(r.software, LLVMPIPE);
  // The two refusals a timed WebGL row goes through (tools/bench.ts): the page's own label and the canvas probe.
  assert.equal(softwareGlRenderer({ glRenderer: r.renderer }), LLVMPIPE);
  assert.match(glRendererProblem(r.renderer) ?? '', /^software WebGL/);
});

test('flags without Vulkan ANGLE are kept without a probe; without fallback, no context keeps them too', async () => {
  assert.equal(angleGlFallback(GL), null);
  assert.equal(angleGlFallback(['--use-angle=metal']), null);
  assert.deepEqual(angleGlFallback(VULKAN), GL);
  const none = fakeProbe({});
  assert.deepEqual(await decideWebGlFlags(GL, none.probe, true, () => {}), { flags: GL, renderer: null, fellBack: false, software: null });
  assert.deepEqual(none.asked, []);
  const h3 = fakeProbe({ '--use-angle=vulkan': null });
  const r = await decideWebGlFlags(VULKAN, h3.probe, false, () => {});
  assert.deepEqual(r.flags, VULKAN);
  assert.ok(!r.fellBack);
  assert.deepEqual(h3.asked, [VULKAN]);
});

test('a flag set is probed once per process, and its answer is then readable synchronously', async () => {
  const flags = [...VULKAN, '--test-only-unique-flag'];
  const { probe, asked } = fakeProbe({ '--use-angle=vulkan': null, '--use-angle=gl': RADV });
  assert.equal(settledWebGlFlags(flags), undefined);
  const log = console.log;
  console.log = () => {};
  try {
    const [a, b] = await Promise.all([resolveWebGlFlags(flags, true, probe), resolveWebGlFlags(flags, true, probe)]);
    assert.equal(a, b);
  } finally { console.log = log; }
  assert.equal(asked.length, 2);
  assert.deepEqual(settledWebGlFlags(flags), angleGlFallback(flags));
  assert.equal(settledWebGlFlags(flags, false), undefined);
});
