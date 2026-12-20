import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createPath2D, type PathGeometry2D } from '../../src/2d/vector-paths.ts';

const fill = [1,0,0,1] as const;
const stroke = { width: 2, color: [0,0,1,0.5] } as const;
const square = [0,0, 10,0, 10,10, 0,10];

function area({ positions: p, indices, colors }: PathGeometry2D) {
  assert.equal(colors.length, p.length * 2);
  assert.equal(indices.length % 3, 0);
  let sum = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = 2*indices[i], b = 2*indices[i+1], c = 2*indices[i+2];
    const cross = (p[b]-p[a])*(p[c+1]-p[a+1]) - (p[b+1]-p[a+1])*(p[c]-p[a]);
    assert.ok(cross >= 0);
    sum += cross / 2;
  }
  return sum;
}

test('even-odd handles holes, islands, concavity and crossings', () => {
  const path = createPath2D().poly(square).poly([2,2, 8,2, 8,8, 2,8]);
  assert.equal(area(path.tessellate({fill})), 64);
  assert.equal(area(path.poly([3,3, 3,4, 4,4, 4,3]).tessellate({fill})), 65);
  assert.equal(area(path.clear().poly([0,0, 4,0, 4,2, 2,2, 2,4, 0,4]).tessellate({fill})), 12);
  assert.equal(area(path.clear().poly([0,0, 4,4, 0,4, 4,0]).tessellate({fill})), 8);
});

test('solid fills share vertices for a visible fan in either winding', () => {
  const color = [0.25, 0.5, 1, 0.5] as const;
  for (const xy of [[0,0, 4,0, 4,4, 2,3, 0,4], [0,0, 0,4, 2,3, 4,4, 4,0]]) {
    const data = createPath2D().poly(xy).tessellate({fill:color});
    assert.equal(area(data), 14);
    assert.equal(data.positions.length, xy.length);
    assert.equal(data.indices.length, 9);
    for (let i = 0; i < data.colors.length; i += 4) assert.deepEqual([...data.colors.slice(i,i+4)], color);
  }
});

test('consistently turning rays can still overlap under even-odd fill', () => {
  // The first quadrant is drawn twice, leaving three of four sectors.
  const path = createPath2D().poly([0,0, 4,0, 0,4, -4,0, 0,-4, 4,0, 0,4]);
  assert.equal(area(path.tessellate({fill})), 24);
});

test('miter stroke covers corners once, including repeated endpoints and wide joins', () => {
  const path = createPath2D().poly([...square, 0,10, 0,0]);
  assert.equal(area(path.tessellate({stroke})), 80);
  assert.equal(area(path.tessellate({stroke,fill})), 180);
  assert.equal(area(path.tessellate({stroke:{...stroke,width:12}})), 484);
  path.clear().moveTo(0,0).lineTo(10,0).lineTo(10,10);
  assert.equal(area(path.tessellate({stroke})), 40);
});

test('quadratic and cubic approximate the area under the curve', () => {
  const path = createPath2D(0.001).moveTo(0,0).quadraticCurveTo(5,10,10,0);
  assert.ok(Math.abs(area(path.tessellate({fill})) - 100/3) < 0.02);
  path.clear().moveTo(0,0).bezierCurveTo(0,10,10,10,10,0).closePath();
  assert.ok(Math.abs(area(path.tessellate({fill})) - 60) < 0.02);
});

test('gradient stops cut triangles, clamping beyond the endpoints', () => {
  const gradient = { start:[2,0], end:[8,0], stops:[[0,fill], [0.5,[0,1,0,1]], [1,stroke.color]] } as const;
  const data = createPath2D().poly(square).tessellate({fill:gradient});
  assert.equal(area(data), 100);
  const xs = new Set<number>();
  for (let i = 0; i < data.positions.length; i += 2) {
    const x = data.positions[i];
    xs.add(x);
    assert.deepEqual([...data.colors.slice(i*2,i*2+4)], x <= 2 ? fill : x >= 8 ? stroke.color : [0,1,0,1]);
  }
  assert.deepEqual([...xs].sort((a,b) => a-b), [0,2,5,8,10]);
});

test('reuse by value, invalidation on mutation and independent snapshots', () => {
  const path = createPath2D().poly(square);
  const tint: [number,number,number,number] = [...fill];
  const first = path.tessellate({fill:tint});
  assert.equal(first,path.tessellate({fill}));
  tint[0] = 0;
  assert.equal(path.tessellate({fill:tint}).colors[0],0);
  assert.equal(first.colors[0],1);
  assert.equal(path.clear().tessellate({fill}).indices.length,0);
  assert.equal(area(first),100);
});

test('invalid input fails before mutating a cached contour', () => {
  const path = createPath2D().poly(square), data = path.tessellate({fill});
  assert.throws(() => path.poly([...square,Infinity,0]));
  assert.throws(() => path.lineTo(1,2));
  assert.throws(() => path.tessellate({stroke:{...stroke,width:0}}));
  assert.throws(() => path.tessellate({fill:{start:[1,1],end:[1,1],stops:[]}}));
  assert.equal(path.tessellate({fill}),data);
});
