// tools/shader-comments.ts: the production build's shader text without its comments. A comment whose line ends in its
// string goes, with the spaces before it; its newline stays; a comment an anchor of comments alone names, or a string of
// src/ holds, stays.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { commentIndex, stripShaderComments } from '../../tools/shader-comments.ts';

const SOURCE = `export const A: string = /* wgsl */ \`
// The colour of a texel.
fn colour(uv: vec2f) -> vec4f {
  let c = textureSample(t, s, uv);  // straight
  // ×2: the stored range.
  return c * 2.0;
}
\`;
export function b(n: number): string {
  return \`fn b() -> u32 { return \${n}u; } // the count, \${n}
  // after the value
fn c() {}\`;
}
export const C: string = '  // The anchor line.\\n  let x = 1; // gone\\n';
export const D: string = 'url(//not a line end)';
`;

const NONE = { anchors: [], outside: [] };

test('a comment goes with the spaces before it; its newline, the code and every line stay', () => {
  const out = stripShaderComments(SOURCE, 'shaders/x.ts', NONE);
  assert.equal(out.split('\n').length, SOURCE.split('\n').length);
  assert.ok(!out.includes('The colour of a texel') && !out.includes('straight') && !out.includes('the stored range'));
  assert.ok(out.includes('\n\nfn colour(uv: vec2f) -> vec4f {\n  let c = textureSample(t, s, uv);\n\n  return c * 2.0;\n'));
  // A comment whose line goes on past `${n}` stays; the next line's goes.
  assert.ok(out.includes('return ${n}u; } // the count, ${n}\n\nfn c() {}'));
  // In a quoted string the escape \n ends a line; a `//` with no line end after it in its string stays.
  assert.ok(out.includes("export const C: string = '\\n  let x = 1;\\n';"));
  assert.ok(out.includes("'url(//not a line end)'"));
});

test('a comment stays where an anchor names it: a string of comments alone, or a string of src/', () => {
  const anchored = stripShaderComments(SOURCE, 'shaders/x.ts', { anchors: ['// The anchor line.'], outside: [] });
  assert.ok(anchored.includes("export const C: string = '  // The anchor line.\\n  let x = 1;\\n';"));
  const outside = stripShaderComments(SOURCE, 'shaders/x.ts', { anchors: [], outside: ['  let c = 1;  // straight\n'] });
  assert.ok(outside.includes('let c = textureSample(t, s, uv);  // straight\n') && !outside.includes('The colour of a texel'));
});

test("the repository's index names the comment lines its shader edits anchor on", () => {
  const index = commentIndex(new URL('../..', import.meta.url).pathname);
  assert.ok(index.anchors.includes('// Scene (rendered sub-rectangle) → bloom mip 0.'));
  assert.ok(index.anchors.includes("// The pixel's centre counted from the top row, as WebGPU's position is."));
  assert.ok(index.outside.length > 0 && index.outside.every((t) => t.includes('//')));
});

test('comments in nested shader templates are stripped in source order', async () => {
  const source = [
    'export const shader = `// outer head',
    '${true ? `// nested branch',
    'vec2 packDepth(float depth) { return vec2(depth); }',
    "` : ''}",
    '// outer tail',
    'void main() {}',
    '`;',
  ].join('\n');
  const stripped = stripShaderComments(source, 'shaders/volume.glsl.ts', NONE);
  assert.equal(stripped, source.replace(/\/\/ (?:outer head|nested branch|outer tail)/g, ''));
  const { shader } = await import(`data:text/javascript,${encodeURIComponent(stripped)}`) as { shader: string };
  assert.match(shader, /vec2 packDepth.*\n\n\nvoid main\(\)/);
});
