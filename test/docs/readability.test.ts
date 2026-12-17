// The pages under docs/start, docs/guides and docs/reference/api keep the limits of
// docs/development/writing-docs.md: a paragraph of at most 80 words, a table cell of at most 200
// characters, a sentence of at most 40 words, and none of the patterns to cut. A page that is over
// a limit today is listed in readability-allowances.json with its count of each kind; the count must
// match, so the list can only shrink. A page another lane is rewriting is marked `inFlight` with
// that lane's branch: it is measured and reported, not enforced. The word patterns hold everywhere.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkAllowances, describe, LIMITS, measure, measureTree, overLimit, patternHits,
  type Allowances, type Kind, type Measure,
} from './readability.ts';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const allowances = JSON.parse(readFileSync(join(ROOT, 'test/docs/readability-allowances.json'), 'utf8')) as Allowances;

const words = (n: number, prefix = 'w'): string => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join(' ');
const lengths = (md: string, kind: Kind): number[] => measure(md).filter((m) => m.kind === kind).map((m) => m.length);
const over = (md: string, kind: Kind): Measure[] => overLimit(md).filter((m) => m.kind === kind);
const hits = (md: string): string[] => patternHits(md).map((h) => h.text.toLowerCase());

test('the limits are those of the writing guide, in the code and in the allowances', () => {
  const guide = { paragraphWords: 80, cellChars: 200, sentenceWords: 40 };
  assert.deepEqual({ ...LIMITS }, guide);
  assert.deepEqual(allowances.limits, guide);
});

test('a paragraph of 80 words passes and one of 81 fails', () => {
  assert.deepEqual(over(words(80), 'paragraph'), []);
  assert.deepEqual(over(words(81), 'paragraph'), [{ kind: 'paragraph', line: 1, length: 81 }]);
});

test('fenced code, headings and HTML comments are not counted', () => {
  const md = `# ${words(90)}\n\n\`\`\`ts\n${words(200)}\n\`\`\`\n\n~~~~\n\`\`\`\n${words(200)}\n~~~~\n\n<!-- ${words(90)} -->\n\nOne two.\n`;
  assert.deepEqual(lengths(md, 'paragraph'), [2]);
  assert.deepEqual(overLimit(md), []);
});

test('an inline code span counts as one word, and a link or image as its text', () => {
  assert.deepEqual(lengths('Call `a b c` now.', 'paragraph'), [3]);
  assert.deepEqual(lengths('Pass `a`/`b` here.', 'paragraph'), [4]);
  assert.deepEqual(lengths('See [the scene guide](../guides/scenes-and-instances.md#spawn-and-remove "a long title here").', 'paragraph'), [4]);
  assert.deepEqual(lengths('![a crate](crate.png) and [`createScene`](scene.md).', 'paragraph'), [4]);
  assert.deepEqual(over(`${words(78)} \`a b c\` x`, 'paragraph'), []);
  assert.equal(over(`${words(78)} [a b c](https://example.com/a/b) x`, 'paragraph')[0]?.length, 82);
});

test('each list item is a paragraph of its own, and blockquote and callout markers are not text', () => {
  const md = `- ${words(50, 'a')}\n  ${words(10, 'b')}\n- ${words(50, 'c')}\n\n1. ${words(5)}\n\n> [!NOTE]\n> ${words(30)}\n> ${words(30, 'q')}\n`;
  assert.deepEqual(lengths(md, 'paragraph'), [60, 50, 5, 60]);
  assert.deepEqual(over(md, 'paragraph'), []);
});

test('a cell of 200 characters passes and one of 201 fails', () => {
  const table = (cell: string): string => `| A | B |\n| --- | --- |\n| x | ${cell} |\n`;
  assert.deepEqual(over(table('a'.repeat(200)), 'cell'), []);
  assert.deepEqual(over(table('a'.repeat(201)), 'cell'), [{ kind: 'cell', line: 3, length: 201 }]);
  assert.deepEqual(lengths(table('`number \\| string`'), 'cell'), [1, 1, 1, 18]);
  assert.deepEqual(lengths(table(`[${'a'.repeat(150)}](${'u'.repeat(100)}.md)`), 'cell'), [1, 1, 1, 150]);
  assert.deepEqual(over(table(`${'a'.repeat(100)} \\| ${'b'.repeat(100)}`), 'cell'), [{ kind: 'cell', line: 3, length: 204 }]);
});

test('a sentence of 40 words passes and one of 41 fails', () => {
  assert.deepEqual(over(`${words(40)}. ${words(40, 'W')}.`, 'sentence'), []);
  assert.deepEqual(over(`${words(40)}. ${words(41, 'W')}.`, 'sentence'), [{ kind: 'sentence', line: 1, length: 41 }]);
});

test('a sentence ends before a capital, a digit, a quote, a link or a code span, and not inside "e.g. the" or 0.5', () => {
  assert.deepEqual(lengths('One two. Three. 4 five! "Six" seven? [Eight](e.md) nine. `ten` eleven.', 'sentence'), [2, 1, 2, 2, 2, 2]);
  assert.deepEqual(over(`${words(30)}, e.g. the ${words(10)}.`, 'sentence'), [{ kind: 'sentence', line: 1, length: 42 }]);
  assert.deepEqual(over(`${words(30)} scales by 0.5 when ${words(10)}.`, 'sentence'), [{ kind: 'sentence', line: 1, length: 44 }]);
});

test('an item reports the line where it starts, below a fenced block and a table', () => {
  const md = [
    '# Page', '', '```ts', 'const a = 1;', '', 'const b = 2;', '```', '',
    '| A | B |', '| --- | --- |', `| x | ${'c'.repeat(210)} |`, '',
    words(30, 'a'), `${words(30, 'b')}.`, `Then ${words(44, 'c')}.`,
  ].join('\n');
  assert.deepEqual(overLimit(md), [
    { kind: 'cell', line: 11, length: 210 },
    { kind: 'paragraph', line: 13, length: 105 },
    { kind: 'sentence', line: 13, length: 60 },
    { kind: 'sentence', line: 15, length: 45 },
  ]);
  assert.equal(describe('docs/x.md', { kind: 'paragraph', line: 13, length: 105 }), 'docs/x.md:13: paragraph of 105 words (limit 80)');
});

// Each pattern to cut, with a sentence that must match and a near miss from an engine page that must not.
const PATTERNS: [string, string, string][] = [
  ['leverages', 'The packer leverages the GPU.', 'The lever arm of a joint.'],
  ['seamlessly', 'Streams seamlessly.', 'The seam of a cube map.'],
  ['delve', 'Delve into the shaders.', 'The delvers clip.'],
  ['tapestry', 'A tapestry of features.', 'A tape measure in metres.'],
  ['empowers', 'It empowers your game.', 'The power of a light in watts.'],
  ['streamlined', 'A streamlined API.', 'A stream of chunks.'],
  ['pivotal', 'A pivotal step.', 'The pivot of a joint.'],
  ['testament', 'A testament to speed.', 'The test of a ray against a box.'],
  ['vibrant', 'Vibrant colors.', 'Vibration of a hinge.'],
  ['intricate', 'Intricate shaders.', 'Integrate the velocity.'],
  ['powerful', 'A powerful renderer.', 'A power of two texture.'],
  ['crucial', 'This is crucial.', 'A crucible of a scene.'],
  ['game-changing', 'A game-changing feature.', 'Rebuild it when the game changes the list.'],
  ['cutting-edge', 'A cutting-edge renderer.', 'The cutting plane is at the edge.'],
  ['cutting edge', 'The cutting edge of WebGPU.', 'Cutting the edges of a mesh.'],
  ['state-of-the-art', 'A state-of-the-art packer.', 'The state of the scene.'],
  ['state of the art', 'The state of the art in GI.', 'The state of the arts module.'],
  ['blazing fast', 'Blazing fast frames.', 'A blaze particle moves fast.'],
  ['blazingly fast', 'Blazingly fast frames.', 'A blazing fire effect.'],
  ['blazing-fast', 'A blazing-fast step.', 'A fast step.'],
  ['lightning-fast', 'Lightning-fast loads.', 'Lightning flashes fast in the storm demo.'],
  ['lightning fast', 'Lightning fast loads.', 'A lightning bolt mesh.'],
  ['revolutionary', 'A revolutionary engine.', 'A revolution of the wheel.'],
  ['revolutionizes', 'It revolutionizes 2D.', 'One revolution per second.'],
  ['revolutionised', 'It revolutionised 2D.', 'The revolutions of a hinge.'],
  ['effortlessly', 'Scales effortlessly.', 'The effort of a motor in newtons.'],
  ['simply', 'Simply call it.', 'A simple box collider.'],
  ['easily', 'You can easily add it.', 'The easing curve of a tween.'],
  ['straightforward', 'It is straightforward.', 'Go straight forward along z.'],
  ['in this guide, we will', 'In this guide, we will build a level.', 'This guide builds a level.'],
  ["in this page you'll", "In this page you'll see.", 'In this page the table lists.'],
  ["it's important to note", "It's important to note that it allocates.", 'It is important that the buffer is aligned.'],
  ['it is worth noting', 'It is worth noting that.', 'It is worth a frame.'],
  ["let's", "Let's add a light.", 'This lets the GPU skip the pass.'],
  ['let’s', 'Let’s add a light.', 'It lets you pick.'],
  ['in summary', 'In summary, it works.', 'The summary row of the table.'],
  ['in conclusion', 'In conclusion, it works.', 'The conclusion of a raycast.'],
  ['to sum up', 'To sum up, it works.', 'Sum up the weights to one.'],
  ['as mentioned above', 'As mentioned above, it allocates.', 'As shown above, it allocates.'],
  ['as described earlier', 'As described earlier, it allocates.', 'The pass described earlier in the frame graph.'],
  ['i hope this helps', 'I hope this helps.', 'This helps the cache.'],
  ['as an ai', 'As an AI, I cannot.', 'Use it as an aim assist.'],
  ['large language model', 'A large language model wrote this.', 'A large model in a pack.'],
  ['let me know', 'Let me know if it fails.', 'Let the engine know the size.'],
  ['todo', 'TODO: fill in.', 'Run it just before the frame.'],
  ['utm_source=', 'See [the docs](https://example.com/?utm_source=chatgpt.com).', 'See [the docs](https://example.com/?source=docs).'],
  ['oaicite', 'Fast frames [oaicite:0].', 'A cite of the paper.'],
  ['contentreference', 'A contentReference here.', 'A content reference counts.'],
  ['turn0search', 'A turn0search1 marker.', 'Turn the search off.'],
  ['\u{1F680}', 'Fast \u{1F680} frames.', 'Fast frames → fewer stalls.'],
];

for (const [name, match, miss] of PATTERNS) {
  test(`the pattern "${name}" is found, and its near miss is not`, () => {
    assert.deepEqual(hits(match), [name], match);
    assert.deepEqual(hits(miss), [], miss);
  });
}

test('the word patterns skip fenced and inline code and link URLs, and match across a line break', () => {
  assert.deepEqual(hits('Call `simply()` here.\n\n```ts\nconst crucial = 1;\n```\n\nSee [the docs](powerful.md).\n'), []);
  assert.deepEqual(patternHits('# Page\n\nIt is\nworth noting that.\n'), [{ line: 3, text: 'It is worth noting' }]);
});

const page = (...items: [Kind, number][]): Measure[] => items.map(([kind, length], i) => ({ kind, line: i + 1, length }));
const check = (measured: [string, Measure[]][], pages: Allowances['pages']): { failures: string[]; notes: string[] } =>
  checkAllowances(new Map(measured), { limits: { ...LIMITS }, pages });

test('allowances: a listed page matches its counts, and an unlisted page has no item', () => {
  const a = page(['paragraph', 90], ['cell', 210], ['cell', 220]);
  assert.deepEqual(check([['docs/a.md', a], ['docs/b.md', []]], { 'docs/a.md': { paragraphs: 1, cells: 2 } }), { failures: [], notes: [] });
  const { failures } = check([['docs/b.md', page(['sentence', 44])]], {});
  assert.deepEqual(failures, ['docs/b.md:1: sentence of 44 words (limit 40)']);
});

test('allowances: more items than allowed fails and lists them', () => {
  const { failures } = check([['docs/a.md', page(['paragraph', 90], ['paragraph', 94])]], { 'docs/a.md': { paragraphs: 1 } });
  assert.deepEqual(failures, ['docs/a.md: 2 paragraphs over the limit, 1 allowed:\n  docs/a.md:1: paragraph of 90 words (limit 80)\n  docs/a.md:2: paragraph of 94 words (limit 80)']);
});

test('allowances: fewer items than allowed fails with the change to make', () => {
  const { failures } = check([['docs/a.md', page(['paragraph', 90], ['cell', 201])]], { 'docs/a.md': { paragraphs: 3, cells: 1, sentences: 2 } });
  assert.deepEqual(failures, [
    'lower docs/a.md "paragraphs" from 3 to 1',
    'lower docs/a.md "sentences" from 2 to 0 (remove the key, and the page when no key is left)',
  ]);
});

test('allowances: an all-zero entry, a zero count and a page that does not exist fail', () => {
  assert.deepEqual(check([['docs/a.md', []]], { 'docs/a.md': {} }).failures, ['docs/a.md: the entry allows nothing; remove it']);
  assert.deepEqual(check([['docs/a.md', page(['cell', 201])]], { 'docs/a.md': { cells: 1, sentences: 0 } }).failures,
    ['docs/a.md: "sentences" is 0; a count is a positive integer, and 0 is written by removing the key']);
  assert.match(check([], { 'docs/gone.md': { cells: 1 } }).failures.join('\n'), /^docs\/gone\.md is not a page under docs\/start/);
});

test('allowances: a page in flight is reported, not enforced, and may not exist yet', () => {
  const { failures, notes } = check([['docs/a.md', page(['paragraph', 90], ['paragraph', 99])]], {
    'docs/a.md': { paragraphs: 5, inFlight: 'claude/lane' },
    'docs/new.md': { inFlight: 'claude/lane' },
  });
  assert.deepEqual(failures, []);
  assert.deepEqual(notes, [
    'docs/a.md (in flight on claude/lane): paragraphs 2 (base 5), cells 0 (base 0), sentences 0 (base 0)',
    'docs/new.md (in flight on claude/lane): not in the tree',
  ]);
});

const tree = measureTree(ROOT);

test('every page in scope keeps its readability allowance', (t) => {
  const { failures, notes } = checkAllowances(new Map([...tree].map(([file, r]) => [file, r.items])), allowances);
  for (const note of notes) t.diagnostic(note);
  assert.deepEqual(failures, [], `\n${failures.join('\n')}\nSee docs/development/writing-docs.md, "Sentences".`);
});

test('no page in scope has a pattern to cut', () => {
  const found = [...tree].flatMap(([file, r]) => r.hits.map((h) => `${file}:${h.line}: "${h.text}"`));
  assert.deepEqual(found, [], `\n${found.join('\n')}\nSee docs/development/writing-docs.md, "Patterns to cut".`);
});
