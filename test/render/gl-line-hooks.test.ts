// Portable vertex hooks on WebGL 2's points and lines (src/render/gl/hooks.ts hookLineGlsl, src/render/gl/lines.ts):
// the hook composed at the line texts' position lines, a hook's programs linked beside the line programs with its block
// at a binding of its own, a hooked set drawing with them and a plain one with the line programs in the same frame, the
// set's hook values uploaded once per change, and the refusals line-pass.ts makes on WebGPU. On a GPU (Apple M5,
// Chrome) examples/line-hook-check?backend=webgl2 holds each hooked frame to its hook-free twin.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GL_LINE_POINT_ANCHOR, GL_LINE_SEGMENT_A_ANCHOR, GL_LINE_SEGMENT_B_ANCHOR, linesGlsl } from '../../shaders/gl/lines.glsl.ts';
import { PARTICLE_CLOCK_BINDING, PARTICLE_KIND_BINDING } from '../../shaders/gl/particles.glsl.ts';
import { forwardModuleWgsl } from '../../shaders/forward.wgsl.ts';
import { shadowDepthWgsl } from '../../shaders/shadow.wgsl.ts';
import { createMemory } from '../../src/gpu/resources.ts';
import { GL_LINE_HOOK_BLOCK, hookLineGlsl } from '../../src/render/gl/hooks.ts';
import { createGlLineRenderer } from '../../src/render/gl/line-draw.ts';
import { createGlLineSet, destroyGlLineRenderer, encodeGlLines, GL_LINE_HOOK_BINDING, LINE_SET_BINDING } from '../../src/render/gl/lines.ts';
import { FRAME_BINDING, POST_BINDING } from '../../src/render/gl/programs.ts';
import { SCREEN_PARAMS_BINDING } from '../../src/render/gl/screen-hooks.ts';
import { checkHookDesc, engineModuleNames, type HookDef, type HookDesc } from '../../src/render/hooks.ts';
import { loadGlHookTools } from '../../src/render/gl/hook-tools-gl.ts';
import { createFakeGl } from '../gpu/fake-gl.ts';

const NAMES = engineModuleNames(forwardModuleWgsl(0), shadowDepthWgsl);
const def = (d: HookDesc, id = 1): HookDef => ({ id, ...checkHookDesc(d, NAMES) });
// quadCorner is a function of the GLSL line text: the translation renames the hook's.
const WAVE = def({
  name: 'wave', maxDisplacement: 1, params: { lift: 'f32', drift: 'vec3f' },
  wgsl: `fn quadCorner(k: f32) -> f32 { return k; }
fn vertex(v: VertexHookIn) -> VertexHookOut {
  return VertexHookOut(v.position + vec3f(0.0, quadCorner(v.params.lift) * v.user.y, 0.0) + v.params.drift, v.normal, v.tangent);
}`,
});
const UP = def({ name: 'up', maxDisplacement: 1, wgsl: 'fn vertex(v: VertexHookIn) -> VertexHookOut { return VertexHookOut(v.position + vec3f(0.0, 0.5, 0.0), v.normal, v.tangent); }' }, 2);

test('webgl2 line hook: composed before the entry, the point centre and both segment ends moved in model space', () => {
  const segment = hookLineGlsl(linesGlsl('segment').vertex, WAVE, 'segment');
  assert.ok(segment.includes(GL_LINE_SEGMENT_A_ANCHOR.replace('vec4(a0.xyz, 1.0)', 'vec4(lineHookMove(a0.xyz), 1.0)')));
  assert.ok(segment.includes(GL_LINE_SEGMENT_B_ANCHOR.replace('vec4(a1.xyz, 1.0)', 'vec4(lineHookMove(a1.xyz), 1.0)')));
  assert.ok(segment.indexOf('vec3 lineHookMove(vec3 p)') < segment.indexOf('void main()'));
  assert.ok(segment.includes(`layout(std140) uniform ${GL_LINE_HOOK_BLOCK} { vec4 v[4]; } lineHook;`));
  assert.ok(segment.includes('VertexHookIn(p, vec3(0.0), vec3(0.0), vec2(0.0), frame.time.x, lineHook.v[0].xyz, HookParams(lineHook.v[1].x, lineHook.v[1].yzw))'));
  // The hook's quadCorner takes a suffix; the line text's stays.
  assert.match(segment, /float quadCorner_+\(float k_*\)/);
  assert.ok(segment.includes('vec2 quadCorner(int k)'));
  for (const shape of ['round', 'square'] as const) {
    const point = hookLineGlsl(linesGlsl(shape).vertex, UP, shape);
    assert.ok(point.includes(GL_LINE_POINT_ANCHOR.replace('vec4(a0.xyz, 1.0)', 'vec4(lineHookMove(a0.xyz), 1.0)')), shape);
    assert.ok(point.includes('frame.time.x, lineHook.v[0].xyz)).position;'), 'a hook without parameters passes none');
  }
  // A text without the anchor (a changed line shader) fails to compose rather than drop the hook.
  assert.throws(() => hookLineGlsl(linesGlsl('segment').vertex.replace(GL_LINE_SEGMENT_B_ANCHOR, ''), WAVE, 'segment'), /a segment's second end/);
  // The fog program's text (another frame block) composes the same way.
  assert.ok(hookLineGlsl(linesGlsl('segment', false, true).vertex, WAVE, 'segment').includes('lineHookMove(a1.xyz)'));
});

test('the hook block\'s binding is the only one of its index among the context\'s uniform blocks', () => {
  const others = [FRAME_BINDING, POST_BINDING, LINE_SET_BINDING, SCREEN_PARAMS_BINDING, PARTICLE_KIND_BINDING, PARTICLE_CLOCK_BINDING];
  assert.ok(!others.includes(GL_LINE_HOOK_BINDING));
});

/** The vertex text of each program the fake linked, by program. */
function vertexTexts(fake: ReturnType<typeof createFakeGl>): Map<unknown, string> {
  const source = new Map<unknown, string>();
  for (const c of fake.named('shaderSource')) source.set(c[1], c[2] as string);
  const out = new Map<unknown, string>();
  for (const c of fake.named('attachShader')) {
    const text = source.get(c[2]) ?? '';
    if (text.includes('gl_Position')) out.set(c[1], text);
  }
  return out;
}

test('webgl2 line hooks: each hook\'s programs beside the line programs; a hooked and a plain set draw with their own in one frame', async () => {
  // A scene that uses hooks loads their modules while it loads (forward-variants.ts); this test starts the renderer directly.
  await loadGlHookTools();
  for (const fog of [false, true]) {
    const fake = createFakeGl();
    const owner = { gl: fake.gl, lost: false };
    const mem = createMemory();
    const lr = createGlLineRenderer(owner, mem, false, fog, false, undefined, [WAVE, UP]);
    const per = fog ? 6 : 3;
    assert.equal(fake.named('createProgram').length, 3 * per, 'the line text\'s, then each hook\'s');
    // Every program binds the frame and set blocks; the hooks' bind the hook block too.
    const bindings = fake.named('uniformBlockBinding').map((c) => c[3]);
    assert.equal(bindings.filter((b) => b === GL_LINE_HOOK_BINDING).length, 2 * per);
    assert.equal(bindings.filter((b) => b === LINE_SET_BINDING).length, 3 * per);
    const texts = vertexTexts(fake);
    assert.equal([...texts.values()].filter((t) => t.includes('lineHookMove')).length, 2 * per);
    assert.equal([...lr.hooked.keys()].join(), 'wave,up');

    const plain = createGlLineSet(lr, { kind: 'strip', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], size: 3 });
    const waved = createGlLineSet(lr, { kind: 'strip', positions: [0, 0, 0, 1, 0, 0, 1, 1, 0], size: 3 }, { hook: 'wave', user: [0, 2, 0], hookParams: { lift: 0.5 } });
    assert.equal(plain.hook, null);
    assert.equal(waved.hook!.name, 'wave');
    // The hook block was written at creation: user, then the parameters.
    const written = fake.named('bufferSubData').map((c) => c[3]).filter((d): d is Float32Array => d instanceof Float32Array && d.length === 16);
    assert.deepEqual([...written.at(-1)!.subarray(0, 5)], [0, 2, 0, 0, 0.5]);
    fake.calls.length = 0;
    assert.equal(encodeGlLines(lr), 4, 'a strip is its segments and its joins: two draws a set');
    // Draw by draw: the program used, and whether a hook block was bound since the set's block.
    const used: string[] = [];
    let hookBound = false;
    for (const c of fake.calls) {
      if (c[0] === 'bindBufferBase' && c[2] === LINE_SET_BINDING) hookBound = false;
      if (c[0] === 'bindBufferBase' && c[2] === GL_LINE_HOOK_BINDING) hookBound = true;
      if (c[0] === 'useProgram') used.push(`${texts.get(c[1])!.includes('lineHookMove') ? 'hooked' : 'plain'}${hookBound ? '+block' : ''}`);
    }
    assert.deepEqual(used, ['plain', 'plain', 'hooked+block', 'hooked+block']);
    // A set kept clear of the fog draws with the hook's programs without it.
    if (fog) {
      const clear = createGlLineSet(lr, { kind: 'points', positions: [0, 0, 0] }, { hook: 'up', fog: false });
      fake.calls.length = 0;
      encodeGlLines(lr, 'opaque');
      const programs = fake.named('useProgram').map((c) => texts.get(c[1])!);
      assert.ok(programs.at(-1)!.includes('lineHookMove') && !programs.at(-1)!.includes('FrameFog'), 'the unfogged hooked program');
      assert.ok(clear.alive);
      clear.remove();
      assert.ok(!clear.alive);
      clear.remove();
    }

    // setParam and setUser upload a change once, and nothing for an unchanged value.
    fake.calls.length = 0;
    waved.hook!.setParam('lift', 0.5);
    waved.hook!.setUser(0, 2, 0);
    assert.equal(fake.named('bufferSubData').length, 0);
    waved.hook!.setParam('drift', 1, 2, 3);
    waved.hook!.setUser(1, 2, 0);
    assert.equal(fake.named('bufferSubData').length, 2);
    assert.throws(() => waved.hook!.setParam('nope', 1), /hook 'wave' has no parameter nope/);

    // The refusals line-pass.ts makes on WebGPU.
    assert.throws(() => createGlLineSet(lr, { kind: 'points', positions: [0, 0, 0] }, { hook: 'wave', pickable: true }), /a hooked set is not pickable/);
    assert.throws(() => createGlLineSet(lr, { kind: 'points', positions: [0, 0, 0] }, { hook: 'nope' }), /hook 'nope' is not one of the scene's line hooks \(SceneOptions.lineHooks: wave, up\)/);
    assert.throws(() => createGlLineSet(lr, { kind: 'points', positions: [0, 0, 0] }, { user: [0, 0, 0] }), /hookParams and user need a hook/);

    assert.ok(waved.alive);
    waved.remove();
    assert.ok(!waved.alive);
    waved.remove();
    assert.throws(() => waved.hook!.setUser(0, 0, 0), /the set was destroyed/);
    destroyGlLineRenderer(lr);
    assert.equal(fake.named('deleteProgram').length, 3 * per, 'the hooks\' programs deleted with the others');
    assert.deepEqual(fake.misuse, []);
  }
});

test('webgl2 line programs started for other hooks than the renderer is given fail, deleting them', () => {
  const fake = createFakeGl();
  const owner = { gl: fake.gl, lost: false };
  assert.throws(() => createGlLineRenderer(owner, createMemory(), false, false, false, [], [WAVE]), /0 line programs were started where 6 were expected/);
});
