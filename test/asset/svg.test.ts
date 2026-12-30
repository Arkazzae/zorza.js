import { test } from 'node:test';
import assert from 'node:assert/strict';
import { svgPathShapes, svgShapes, type OutlineShape } from '../../src/asset/svg.ts';
import { extrude, outline } from '../../src/asset/outline.ts';

type Ring = readonly (readonly [number, number])[];

/** Twice the signed area, halved: the shoelace formula. */
function ringArea(ring: Ring): number {
  let sum = 0;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) sum += ring[j][0] * ring[i][1] - ring[i][0] * ring[j][1];
  return Math.abs(sum / 2);
}

/** The area the flat mesh of a shape covers: what a player would see, holes left open. */
function meshArea(shapes: readonly OutlineShape[]): number {
  let area = 0;
  for (const s of shapes) {
    const { positions, indices } = outline(s);
    for (let i = 0; i < indices.length; i += 3) {
      const [a, b, c] = [indices[i] * 3, indices[i + 1] * 3, indices[i + 2] * 3];
      area += ((positions[b] - positions[a]) * (positions[c + 1] - positions[a + 1]) - (positions[c] - positions[a]) * (positions[b + 1] - positions[a + 1])) / 2;
    }
  }
  return area;
}

function bounds(shapes: readonly OutlineShape[]): number[] {
  const all = shapes.flatMap(s => s.extractPoints().shape);
  return [Math.min(...all.map(p => p[0])), Math.min(...all.map(p => p[1])), Math.max(...all.map(p => p[0])), Math.max(...all.map(p => p[1]))];
}

const close = (a: number, b: number, tolerance: number, what = ''): void => assert.ok(Math.abs(a - b) <= tolerance, `${what} ${a} is not ${b} ± ${tolerance}`);
const near = (a: readonly number[], b: readonly number[], tolerance = 1e-9): void => {
  assert.equal(a.length, b.length);
  a.forEach((v, i) => close(v, b[i], tolerance, `[${i}]`));
};

/** A circle of radius r round (cx, cy) as two arcs; `sweep` picks the direction. */
const circle = (cx: number, cy: number, r: number, sweep = 0): string =>
  `M ${cx - r} ${cy} A ${r} ${r} 0 1 ${sweep} ${cx + r} ${cy} A ${r} ${r} 0 1 ${sweep} ${cx - r} ${cy} Z`;

test('a circle of arcs: area, every point on it, and chords within the tolerance', () => {
  const [s, ...rest] = svgPathShapes(circle(3, 4, 10), { tolerance: 0.001 });
  assert.equal(rest.length, 0);
  const ring = s.extractPoints().shape;
  for (const [x, y] of ring) close(Math.hypot(x - 3, y + 4), 10, 1e-9);
  for (let i = 0; i < ring.length; i++) {
    const [a, b] = [ring[i], ring[(i + 1) % ring.length]];
    assert.ok(10 - Math.hypot((a[0] + b[0]) / 2 - 3, (a[1] + b[1]) / 2 + 4) <= 0.001 + 1e-12);
  }
  close(meshArea([s]), Math.PI * 100, 0.001 * 2 * Math.PI * 10);
});

test('a donut: the fill rule decides the hole', () => {
  const ring = Math.PI * (100 - 16), disc = Math.PI * 100;
  const same = circle(0, 0, 10) + circle(0, 0, 4), opposite = circle(0, 0, 10) + circle(0, 0, 4, 1);
  for (const [d, fillRule, area, holes] of [
    [same, 'evenodd', ring, 1], [opposite, 'evenodd', ring, 1], [opposite, 'nonzero', ring, 1], [same, 'nonzero', disc, 0],
  ] as const) {
    const shapes = svgPathShapes(d, { fillRule, tolerance: 0.001 });
    assert.equal(shapes.length, 1);
    assert.equal(shapes[0].holes.length, holes, `${fillRule} ${d === same}`);
    close(meshArea(shapes), area, 0.1, fillRule);
  }
});

test('an island in a hole is its own shape, and contours side by side are two', () => {
  const rings = circle(0, 0, 10) + circle(0, 0, 7, 1) + circle(0, 0, 3);
  const shapes = svgPathShapes(rings, { tolerance: 0.001 });
  assert.deepEqual(shapes.map(s => s.holes.length), [1, 0]);
  close(meshArea(shapes), Math.PI * (100 - 49 + 9), 0.1);
  assert.equal(svgPathShapes(circle(0, 0, 1) + circle(5, 0, 1)).length, 2);
});

test('winding follows SVG: flipY negates y and can be turned off', () => {
  near(bounds(svgPathShapes('M1 2H11V7H1Z')), [1, -7, 11, -2]);
  near(bounds(svgPathShapes('M1 2H11V7H1Z', { flipY: false })), [1, 2, 11, 7]);
});

test('relative commands and implicit repeats give the same outline as absolute ones', () => {
  const absolute = 'M 1 1 L 5 1 L 5 4 L 3 6 L 1 4 Z';
  for (const d of ['m1 1 4 0 0 3-2 2-2-2z', 'M1,1h4v3l-2 2L1 4', 'M1 1 5 1 5 4 3 6 1 4', 'm 1 1 l 4 0 l 0 3 l -2 2 l -2 -2']) {
    assert.deepEqual(svgPathShapes(d)[0].extractPoints(), svgPathShapes(absolute)[0].extractPoints(), d);
  }
  // After z, a relative moveto and a relative lineto start from the closed contour's start.
  near(bounds(svgPathShapes('M10 10h4v4h-4z m6 0h2v2h-2z', { flipY: false })), [10, 10, 18, 14]);
  near(bounds(svgPathShapes('M10 10h4v4z l -2 0 0 -2 z', { flipY: false })), [8, 8, 14, 14]);
});

test('Bézier curves: areas against the closed forms, and the smooth commands', () => {
  // A parabola over a chord: two thirds of base times height; this one is 10 wide and 5 high.
  close(meshArea(svgPathShapes('M0 0 Q5 10 10 0 Z', { tolerance: 0.0005 })), 100 / 3, 0.01);
  // ∫ y dx of the cubic (0,0) (0,10) (10,10) (10,0) is 60 by Green's theorem (x = 10(3t² − 2t³), y = 30 t (1 − t)).
  close(meshArea(svgPathShapes('M0 0 C0 10 10 10 10 0 Z', { tolerance: 0.0005 })), 60, 0.01);
  for (const [smooth, full] of [
    ['M0 0 C0 5 5 5 5 0 S10 -5 10 0 V9 H0', 'M0 0 C0 5 5 5 5 0 C5 -5 10 -5 10 0 V9 H0'],
    ['M0 0 c0 5 5 5 5 0 s5 -5 5 0 v9 h-10', 'M0 0 C0 5 5 5 5 0 C5 -5 10 -5 10 0 V9 H0'],
    ['M0 0 Q2 4 4 0 T8 0 V9 H0', 'M0 0 Q2 4 4 0 Q6 -4 8 0 V9 H0'],
    ['M0 0 T4 3 V9 H0', 'M0 0 Q0 0 4 3 V9 H0'],
  ]) assert.deepEqual(svgPathShapes(smooth)[0].extractPoints(), svgPathShapes(full)[0].extractPoints(), smooth);
});

test('arcs: compact flags, radii too small to reach, a rotated ellipse, degenerate radii', () => {
  // Half a circle of radius 5 (the radius 1 is scaled up to it), written with the flags run together.
  close(meshArea(svgPathShapes('M0 0a1 1 0 0110 0z', { tolerance: 0.001 })), Math.PI * 25 / 2, 0.05);
  // An ellipse with radii 6 and 2 turned a quarter turn is 4 wide and 12 high.
  const turned = svgPathShapes('M0 -6 A6 2 90 0 1 0 6 A6 2 90 0 1 0 -6', { tolerance: 0.0005, flipY: false });
  near(bounds(turned), [-2, -6, 2, 6], 0.001);
  close(meshArea(turned), Math.PI * 12, 0.05);
  // A zero radius draws a line.
  near(bounds(svgPathShapes('M0 0 A0 5 0 0 1 4 0 V3', { flipY: false })), [0, 0, 4, 3]);
});

test('open subpaths are filled closed, and what encloses nothing is left out', () => {
  assert.equal(svgPathShapes('M0 0 L5 0 L10 0 M20 20 h1').length, 0);
  assert.equal(svgPathShapes('').length, 0);
  // A spike that runs straight back does not reach the mesh.
  const [s] = svgPathShapes('M0 0 H10 V10 H15 H10 H0 Z');
  close(meshArea([s]), 100, 1e-6);
});

test('a malformed path names the position; options are checked', () => {
  assert.throws(() => svgPathShapes('L 1 1'), /a moveto first at character 0/);
  assert.throws(() => svgPathShapes('M 1'), /a number at character 3/);
  assert.throws(() => svgPathShapes('M 1 1 K 2'), /a path command at character 6/);
  assert.throws(() => svgPathShapes('M 1 1 Z 2 2'), /a path command at character 8/);
  assert.throws(() => svgPathShapes('M 0 0 A 1 1 0 2 0 3 3'), /an arc flag/);
  assert.throws(() => svgPathShapes('M0 0', { tolerance: 0 }), /tolerance/);
  assert.throws(() => svgPathShapes('M0 0 L1e999 0'), /not finite/);
  assert.throws(() => svgPathShapes(circle(0, 0, 1e6), { tolerance: 1e-9 }), /raise the tolerance/);
});

const DOCUMENT = `<?xml version="1.0"?>
<!DOCTYPE svg [ <!ENTITY x "y"> ]>
<!-- <rect width="1" height="1"/> -->
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
  <title>test</title>
  <defs><rect id="hidden" width="9" height="9"/></defs>
  <g transform="translate(10, 20)" fill="red">
    <g transform="scale(2)">
      <rect id="box" x="1" y="1" width="3" height="4"/>
      <circle id="dot" cx="10" cy="10" r="2" style="fill: #00f"><title>a</title></circle>
    </g>
    <path id="donut" fill-rule="evenodd" d="M0 0h8v8h-8z M2 2h4v4h-4z"/>
  </g>
  <ellipse id="egg" transform="rotate(90 5 5)" cx="5" cy="5" rx="4" ry="1"/>
  <polygon id="tri" points="0,0 4,0 0,4"/>
  <rect id="round" width="10" height="6" rx="2"/>
  <rect id="none" fill="none" width="1" height="1"/>
  <rect id="percent" width="50%" height="1"/>
  <line x1="0" y1="0" x2="1" y2="1"/>
  <text>&lt;hello&gt;</text>
  <g display="none"><rect width="1" height="1"/></g>
</svg>`;

test('a document: shapes with nested transforms, inherited fill, and everything skipped listed', () => {
  const { elements, skipped } = svgShapes(DOCUMENT, { tolerance: 0.001, flipY: false });
  const by = new Map(elements.map(e => [e.id, e]));
  assert.deepEqual([...by.keys()], ['box', 'dot', 'donut', 'egg', 'tri', 'round']);
  near(bounds(by.get('box')!.shapes), [12, 22, 18, 30]);
  near(bounds(by.get('dot')!.shapes), [26, 36, 34, 44], 0.001);
  close(meshArea(by.get('dot')!.shapes), Math.PI * 16, 0.05);
  assert.deepEqual([by.get('box')!.fill, by.get('dot')!.fill, by.get('tri')!.fill], ['red', '#00f', null]);
  assert.equal(by.get('donut')!.shapes[0].holes.length, 1);
  close(meshArea(by.get('donut')!.shapes), 64 - 16, 1e-5);
  near(bounds(by.get('egg')!.shapes), [4, 1, 6, 9], 0.002);
  close(meshArea(by.get('tri')!.shapes), 8, 1e-6);
  // A rectangle less the four corner squares, plus their quarter circles.
  close(meshArea(by.get('round')!.shapes), 60 - (4 - Math.PI) * 4, 0.05);
  assert.deepEqual(skipped.map(s => [s.element, s.id, s.reason]), [
    ['title', null, 'element not supported'], ['defs', null, 'element not supported'], ['rect', 'none', 'fill is none'],
    ['rect', 'percent', 'a length with a unit other than px'], ['line', null, 'element not supported'], ['text', null, 'element not supported'],
    ['g', null, 'display is none'],
  ]);
  // Flipped, the same document is mirrored in y, and every shape extrudes.
  const flipped = svgShapes(DOCUMENT, { tolerance: 0.001 });
  near(bounds(flipped.elements[0].shapes), [12, -30, 18, -22]);
  for (const e of flipped.elements) for (const s of e.shapes) assert.ok(extrude(s, { depth: 2 }).indices.length > 0);
});

test('tag whitespace, both quotes and markup inside attribute values', () => {
  const svg = `<svg  ><rect id = 'a > b &amp; "c"' width\t=\n"3" height = '4'  /></svg  >`;
  const [box] = svgShapes(svg).elements;
  assert.equal(box.id, 'a > b & "c"');
  near(bounds(box.shapes), [0, -4, 3, 0]);
  for (const tag of ['<rect width />', '<rect width=3/>', '<rect width="3/>', '<rect / >']) {
    assert.throws(() => svgShapes(`<svg>${tag}</svg>`), /malformed <rect> at character 5/);
  }
});

test('a broken document fails with what is wrong', () => {
  const svg = (body: string): string => `<svg>${body}</svg>`;
  assert.throws(() => svgShapes('<html/>'), /root element is <html>/);
  assert.throws(() => svgShapes(''), /no <svg> element/);
  assert.throws(() => svgShapes('<svg><g></svg>'), /closes an element that is not open/);
  assert.throws(() => svgShapes('<svg>'), /not closed/);
  assert.throws(() => svgShapes(svg('<g transform="spin(1)"/>')), /unknown transform "spin"/);
  assert.throws(() => svgShapes(svg('<g transform="scale(a)"/>')), /scale takes 1 or 2 numbers/);
  assert.throws(() => svgShapes(svg('<polygon points="1 2 3"/>')), /coordinate pairs/);
  assert.throws(() => svgShapes(svg('<path d="M0 0 L"/>')), /a number/);
  assert.throws(() => svgShapes(svg('<!-- ')), /unterminated/);
  assert.throws(() => svgShapes('<svg>'.repeat(300)), /nest deeper/);
});

const wrapped = (inner: string) => svgShapes(`<svg xmlns="http://www.w3.org/2000/svg">${inner}</svg>`, { flipY: false });
const BOX = 'width="10" height="10"';

test('a CSS transform in style, which is not read, lists its element instead of drawing it in the wrong place', () => {
  const reason = 'a transform in style is not supported (use the transform attribute)';
  const got = wrapped(`<rect id="a" ${BOX} style="fill: red; transform: translate(100px, 0)"/>`
    + `<g id="g" style="transform:rotate(45deg)"><rect ${BOX}/></g>`
    + `<rect id="b" ${BOX} style="transform: none; transform-origin: 1px 1px"/>`);
  assert.deepEqual(got.elements.map(e => e.id), ['b']);
  assert.deepEqual(got.skipped, [{ element: 'rect', id: 'a', reason }, { element: 'g', id: 'g', reason }]);
});

test('transform="none" moves nothing', () => {
  for (const value of ['none', ' none ']) {
    const [element] = wrapped(`<g transform="translate(5 0)"><rect ${BOX} transform="${value}"/></g>`).elements;
    assert.deepEqual(element.shapes[0].extractPoints().shape[0], [5, 0]);
  }
});

test('white space round a presentation attribute does not change what it says', () => {
  assert.deepEqual(wrapped(`<rect ${BOX} fill=" none "/>`).skipped.map(s => s.reason), ['fill is none']);
  assert.deepEqual(wrapped(`<rect ${BOX} display=" none\n"/>`).skipped.map(s => s.reason), ['display is none']);
  assert.deepEqual(wrapped(`<rect ${BOX} visibility=" hidden "/>`).skipped.map(s => s.reason), ['not visible']);
  const [element] = wrapped(`<g fill=" inherit "><rect ${BOX} fill="  red " fill-rule=" evenodd "/></g>`).elements;
  assert.deepEqual([element.fill, element.fillRule], ['red', 'evenodd']);
});

test('an entity named after something every object has is left as written', () => {
  const [element] = wrapped(`<rect ${BOX} id="&constructor;&toString;&__proto__;&amp;"/>`).elements;
  assert.equal(element.id, '&constructor;&toString;&__proto__;&');
});

// The bounds of one document. Each of these takes the reader without them many seconds, minutes or more memory than a
// page has; the limits of time are many times what the case takes, so a loaded machine stays under them.
const ringData = (n: number, r: number): string =>
  `M${Array.from({ length: n }, (_, i) => `${(r * Math.cos(i * 2 * Math.PI / n)).toFixed(4)} ${(r * Math.sin(i * 2 * Math.PI / n)).toFixed(4)}`).join('L')}Z`;
const doc = (body: string, head = ''): string => `${head}<svg xmlns="http://www.w3.org/2000/svg">${body}</svg>`;
function within(seconds: number, run: () => void): void {
  const start = performance.now();
  run();
  const took = (performance.now() - start) / 1000;
  assert.ok(took < seconds, `took ${took.toFixed(1)} s`);
}

test('the points are counted over the whole document, not per element', () => {
  // 70 circles of some 22,000 points each: every one is far under the limit, all of them over it.
  assert.throws(() => svgShapes(doc('<circle r="1e7"/>'.repeat(100))), /more than \d+ points in the document; raise the tolerance for curves, or simplify or split the file/);
});

test('two nested loops in one short path nest in seconds', () => {
  within(60, () => {
    const { elements } = svgShapes(doc('<path d="M0 0C4e9 4e9 -4e9 4e9 0 0ZM0 1e6C3e9 3e9 -3e9 3e9 0 1e6Z"/>'));
    assert.equal(elements[0].shapes.length, 1);
    assert.equal(elements[0].shapes[0].holes.length, 0, 'both loops turn the same way, so the inner one is no hole');
  });
});

test('two nested rings of 100,000 points give one shape with one hole', () => {
  within(15, () => {
    const [{ shapes }] = svgShapes(doc(`<path fill-rule="evenodd" d="${ringData(100_000, 1000)}${ringData(100_000, 900)}"/>`)).elements;
    assert.equal(shapes.length, 1);
    assert.equal(shapes[0].holes.length, 1);
    assert.equal((shapes[0].holes[0] as readonly unknown[]).length, 100_000);
  });
});

test('a long number in a length and many <!> are read in time that grows with their length', () => {
  within(5, () => {
    const { skipped } = svgShapes(doc(`<rect width="${'1'.repeat(100_000)}x" height="1"/>`));
    assert.equal(skipped[0].reason, 'a length with a unit other than px');
  });
  within(5, () => assert.equal(svgShapes(doc('<rect width="2" height="1"/>', '<!>'.repeat(400_000))).elements.length, 1));
});

test('a doctype with an internal subset is still passed over', () => {
  const { elements } = svgShapes(doc('<rect width="2" height="1"/>', '<!DOCTYPE svg [ <!ENTITY a ">"> ]>\n<!x>'));
  assert.equal(elements.length, 1);
});
