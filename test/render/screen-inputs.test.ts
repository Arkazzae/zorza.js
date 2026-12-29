import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as forward from '../../shaders/forward.wgsl.ts';
import { screenInputCases } from './screen-inputs-cases.ts';
import { screenInputsWgsl, INPUT_AMBIENT, INPUT_SPECULAR } from '../../shaders/screen-inputs.wgsl.ts';

await forward.loadGlassText();
await forward.loadCoatText();
await forward.loadImpostorText();

const {
  MODULE_PLACED, MODULE_EXTENDED, MODULE_MORPH, MODULE_SPECULAR, MODULE_FOG, MODULE_STRETCH, MODULE_BASE_UV,
  MODULE_SECONDARY_UV, MODULE_CLEARCOAT, MODULE_IMPOSTOR,
} = forward;

/** Every module an opaque or masked material can draw with (no glass, no additive, no display colour: refused or blended). */
function modules(): number[] {
  const out: number[] = [];
  for (const geometry of [0, MODULE_EXTENDED, MODULE_MORPH, MODULE_STRETCH, MODULE_MORPH | MODULE_STRETCH]) {
    for (const fog of [0, MODULE_FOG]) for (const material of [0, MODULE_SPECULAR, MODULE_CLEARCOAT, MODULE_CLEARCOAT | MODULE_SPECULAR]) {
      for (const placement of [0, MODULE_PLACED, MODULE_BASE_UV]) for (const uv of [0, MODULE_SECONDARY_UV]) {
        out.push(geometry | fog | material | placement | uv);
      }
    }
  }
  out.push(MODULE_IMPOSTOR, MODULE_IMPOSTOR | MODULE_FOG);
  return out;
}

test('every forward module takes the screen-space outputs, for each set of consumers', () => {
  for (const features of modules()) {
    const text = forward.forwardModuleWgsl(features), name = forward.forwardModuleName(features);
    for (const inputs of [INPUT_AMBIENT, INPUT_SPECULAR, INPUT_AMBIENT | INPUT_SPECULAR]) {
      const out = screenInputsWgsl(text, inputs);
      assert.match(out, /screenSpecularOut = .* \* s\.occlusion;/, name);
      assert.match(out, /screenAmbientOut = indirect/, name);
      assert.match(out, /fn fs_opaque\(.*\) -> ScreenOut \{/, name);
      // The mask keeps its own body; the blended entry is left alone.
      assert.match(out, /fn fs_mask_color\(/, name);
      assert.match(out, /fn fs_blend\(.*-> @location\(0\) vec4f/, name);
      const locations = /struct ScreenOut \{([^}]*)\}/.exec(out)![1].match(/@location/g)!.length;
      assert.equal(locations, inputs === 3 ? 4 : 3, name);
    }
  }
});

test('the text without the effects is not touched', () => {
  const text = forward.forwardModuleWgsl(0);
  screenInputsWgsl(text, INPUT_AMBIENT);
  assert.equal(forward.forwardModuleWgsl(0), text);
});

const NAGA = process.env.NAGA ?? 'naga';
const naga = spawnSync(NAGA, ['--version']).status === 0;

test('every edit of a forward text composes with the outputs, and naga accepts the result', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'zorza-inputs-'));
  const wrong: string[] = [];
  try {
    for (const [name, text] of screenInputCases()) {
      for (const inputs of [INPUT_AMBIENT, INPUT_SPECULAR, INPUT_AMBIENT | INPUT_SPECULAR]) {
        const composed = screenInputsWgsl(text(), inputs);
        assert.match(composed, /screenSurfaceOut = vec4u/, name);
        if (inputs & INPUT_AMBIENT) assert.match(composed, /screenAmbientOut = /, name);
        if (inputs & INPUT_SPECULAR) assert.match(composed, /screenSpecularOut = /, name);
        if (!naga) continue;
        const file = join(dir, 'case.wgsl');
        writeFileSync(file, composed);
        const run = spawnSync(NAGA, [file], { encoding: 'utf8' });
        if (run.status !== 0) wrong.push(`${name}, inputs ${inputs}: ${(run.stderr || run.stdout).slice(0, 600)}`);
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
  if (!naga) t.diagnostic('naga is not installed: the texts were composed, not compiled (test/tools/validate-shaders.ts compiles them)');
  assert.equal(wrong.length, 0, wrong.slice(0, 3).join('\n'));
});
