// Baked impostors on WebGL 2 (shaders/gl/impostor-draw.glsl.ts): the forward texts of an impostor word edited at
// their anchors (the vertex main replaced whole, the fragment's surface the impostor's, v_world set where the ray
// meets the surface), lit or unlit, with fog or display colour; the program's key apart from the plain one's, the
// ORM slot sampled even unlit, and no depth program (an impostor casts no shadow). The drawing itself is checked on a
// GPU by examples/impostor-draw-check with backend=webgl2.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { forwardFragmentGlsl, loadForwardText, forwardVertexGlsl } from '../../shaders/gl/forward.glsl.ts';
import { impostorForwardGlsl } from '../../shaders/gl/impostor-draw.glsl.ts';
import { optionsOf, programKey, unsupportedFeatures } from '../../src/render/gl/programs.ts';
import { MAX_HOOKS } from '../../src/render/hook-core.ts';
import type { HookDef } from '../../src/render/hooks.ts';
import { glVertexLayout } from '../../src/render/gl/vertex.ts';
import { ALPHA_MASK, FEATURE_DISPLAY_COLOR, FEATURE_FOG, FEATURE_IMPOSTOR, TEX_BASE, TEX_ORM, UNLIT } from '../../src/render/materials.ts';
// The glass, coat and custom environment text loads as a scene that needs it loads it (gl/scene.ts).
await loadForwardText({ glass: true, clearcoat: true, specular: true, secondaryUv: true, customEnvironment: true });

const IMPOSTOR = FEATURE_IMPOSTOR | TEX_BASE | TEX_ORM;

test('webgl2 impostor texts: the vertex main replaced, the fragment shading the impostor surface, for every module it can have', () => {
  const layout = glVertexLayout('static').glsl;
  for (const extra of [0, UNLIT, FEATURE_FOG, FEATURE_DISPLAY_COLOR | FEATURE_FOG]) {
    const o = optionsOf(IMPOSTOR | extra, 0, ALPHA_MASK);
    assert.equal(o.impostor, true);
    assert.equal(o.mapOrm, true, 'the normal-depth atlas is read, lit or not');
    const { vertex, fragment } = impostorForwardGlsl(forwardVertexGlsl(o, layout), forwardFragmentGlsl(o));
    assert.equal(vertex.split('void main() {').length - 1, 1);
    assert.ok(vertex.includes('v_impCentre = vec4(centre, scale);') && !vertex.includes('v_world = world;'));
    assert.ok(vertex.includes('out vec3 v_worldQuad;') && !vertex.includes('out vec3 v_world;'));
    assert.ok(fragment.includes('in vec3 v_worldQuad;\nvec3 v_world;\n'), 'v_world is the surface point, set by impostorSurface');
    assert.ok(fragment.includes('Surface s = impostorSurface();') && !fragment.includes('Surface s = sampleSurface(gl_FrontFacing);'));
    for (const name of ['v_impPoint', 'v_impCam', 'v_impQuat', 'v_impCentre']) {
      assert.equal(vertex.split(`out vec4 ${name};`).length - 1, 1, name);
      assert.equal(fragment.split(`in vec4 ${name};`).length - 1, 1, name);
    }
  }
});

test('webgl2 impostor programs: drawn (no refusal), keyed apart from the plain program of the same options', () => {
  assert.equal(unsupportedFeatures(IMPOSTOR), null);
  const o = optionsOf(IMPOSTOR, 0, ALPHA_MASK), plain = optionsOf(TEX_BASE | TEX_ORM, 0, ALPHA_MASK);
  assert.equal(plain.impostor, false);
  assert.notEqual(programKey(o, null), programKey(plain, null));
  // The impostor's text id sits in the hook field: apart from every hook's program of the same word too.
  for (const id of [0, 1, MAX_HOOKS]) {
    assert.notEqual(programKey(o, null), programKey(plain, { id } as HookDef), `hook ${id}`);
    assert.notEqual(programKey(o, null), programKey(o, { id } as HookDef), `impostor options, hook ${id}`);
  }
});
