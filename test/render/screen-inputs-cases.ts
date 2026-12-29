// Every edit a forward text of an opaque or masked material can have taken before the screen-space effects take it
// (shaders/screen-inputs.wgsl.ts), each with each set of outputs: screen-inputs.test.ts composes them, and
// test/tools/validate-shaders.ts compiles them with naga. The order of the edits is compileVariant's
// (render/forward-pipelines.ts).
import * as forward from '../../shaders/forward.wgsl.ts';
import { CUTOFF_FADE_EDITS } from '../../shaders/cutoff-fade.wgsl.ts';
import { countShaderAnchor, editText } from '../../shaders/edit-text.ts';
import { gridCell, irradianceGridWgsl } from '../../shaders/irradiance-grid.wgsl.ts';
import { forwardLobesWgsl } from '../../shaders/lobes.wgsl.ts';
import { forwardStatesWgsl } from '../../shaders/material-states.wgsl.ts';
import { PROBE_BOXES_WGSL } from '../../shaders/probe-boxes.wgsl.ts';
import { screenInputsWgsl } from '../../shaders/screen-inputs.wgsl.ts';
import { matcap, rim, toon } from '../../src/materials/index.ts';
import { HOOK_ENGINE_NAMES } from '../../src/render/hook-engine-names.ts';
import { checkHookDesc, hookForwardWgsl, type HookDesc } from '../../src/render/hooks.ts';
import { FEATURE_LOBES, LOBE_MAP_SHIFT, LOBE_SLOTS } from '../../src/render/lobe-layout.ts';
import { FEATURE_AO, FEATURE_AO_UV1, FEATURE_BUMP, FEATURE_COVERAGE, FEATURE_HASH } from '../../src/render/state-layout.ts';

await forward.loadGlassText();
await forward.loadCoatText();
await forward.loadImpostorText();

const { MODULE_EXTENDED: EXTENDED, MODULE_SPECULAR: SPECULAR, MODULE_FOG: FOG, MODULE_SECONDARY_UV: UV1, MODULE_CLEARCOAT: COAT, MODULE_STRETCH: STRETCH } = forward;
const base = (features = 0): string => forward.forwardModuleWgsl(features);

/** The fade at a cutoff, as the frame set adds it: each edit where its anchor is, a declaration (no anchor) once. */
const faded = (text: string): string => CUTOFF_FADE_EDITS.reduce((t, [written, replacement]) => {
  if (written === '') return t.includes(replacement) ? t : t + replacement;
  return countShaderAnchor(t, written) === 0 ? t : editText(t, [[written, replacement, 1]], 'cutoff fade');
}, text);

const hooked = (text: string, hook: HookDesc): string => hookForwardWgsl(text, { id: 1, ...checkHookDesc(hook, new Set(HOOK_ENGINE_NAMES)) });

const LIFT: HookDesc = {
  name: 'lift', maxDisplacement: 2, attributes: { bend: 'f32' },
  wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, v.attributes.bend, 0.0), v.normal, v.tangent); }',
};

const SHARED: HookDesc = { name: 'shared', wgsl: 'fn surface(s: SurfaceHookIn) -> SurfaceHookIn { var o = s; o.screenReflection = s.uv.x; return o; }' };

/** Name and composed text of every case. */
export function screenInputCases(): [string, () => string][] {
  const full = EXTENDED | SPECULAR;
  const lobes = FEATURE_LOBES;
  const everyMap = (FEATURE_LOBES | (((1 << LOBE_SLOTS.length) - 1) << LOBE_MAP_SHIFT)) >>> 0;
  return [
    ['stock', () => base()],
    ['fog and stretch', () => base(EXTENDED | STRETCH | FOG)],
    ['clear coat', () => base(full | COAT | FOG)],
    ['irradiance grid', () => irradianceGridWgsl(base())],
    ['probe boxes', () => irradianceGridWgsl(base(), false, gridCell() + PROBE_BOXES_WGSL)],
    ['probe boxes with fog and coat', () => irradianceGridWgsl(base(full | COAT | FOG), false, gridCell() + PROBE_BOXES_WGSL)],
    ['cutoff fade', () => faded(base())],
    ['cutoff fade with fog and probe boxes', () => faded(irradianceGridWgsl(base(full | FOG), false, gridCell() + PROBE_BOXES_WGSL))],
    ['occlusion map', () => forwardStatesWgsl(base(full), FEATURE_AO)],
    ['occlusion map on the second UVs', () => forwardStatesWgsl(base(full | UV1), FEATURE_AO | FEATURE_AO_UV1)],
    ['bump map', () => forwardStatesWgsl(base(full), FEATURE_BUMP)],
    ['bump map, stretched', () => forwardStatesWgsl(base(full | STRETCH | FOG), FEATURE_BUMP)],
    ['alpha to coverage', () => forwardStatesWgsl(base(full), FEATURE_COVERAGE)],
    ['alpha hash', () => forwardStatesWgsl(base(full), FEATURE_HASH)],
    ['alpha hash under a cutoff fade', () => faded(forwardStatesWgsl(base(full | FOG), FEATURE_HASH | FEATURE_AO | FEATURE_BUMP))],
    ['alpha to coverage with everything', () => faded(forwardStatesWgsl(base(full | FOG), FEATURE_COVERAGE | FEATURE_AO | FEATURE_BUMP))],
    ['material lobes', () => forwardLobesWgsl(base(full), lobes)],
    ['material lobes with maps and fog', () => forwardLobesWgsl(base(full | FOG), everyMap)],
    ['toon hook', () => hooked(base(), toon())],
    ['rim hook', () => hooked(base(full), rim())],
    ['matcap hook', () => hooked(base(EXTENDED), matcap())],
    ['hook with a share of the screen reflection', () => hooked(base(full | FOG), SHARED)],
    ['hook with a vertex attribute', () => hooked(base(), LIFT)],
  ];
}

export { screenInputsWgsl };
