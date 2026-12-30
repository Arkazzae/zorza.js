import assert from 'node:assert/strict';
import { test } from 'node:test';
import { exportObj, importObj } from '../../src/exchange/index.ts';
import { resolveNames } from '../../src/scene/named.ts';
import { areaVector, close, corners, decode, png } from './decode.ts';

test('positions, texture coordinates (flipped) and normals of one triangle', async () => {
  const r = await importObj('v 0 0 0\nv 1 0 0\nv 0 2 0\nvt 0 0\nvt 1 0\nvt 0 0.75\nvn 0 0 1\nf 1/1/1 2/2/1 3/3/1\n');
  assert.equal(r.meshes.length, 1);
  assert.equal(r.meshes[0].name, 'obj');
  const d = decode(r.meshes[0]);
  close(d.positions, [[0, 0, 0], [1, 0, 0], [0, 2, 0]]);
  close(d.uvs, [[0, 1], [1, 1], [0, 0.25]]);
  close(d.normals, [[0, 0, 1], [0, 0, 1], [0, 0, 1]]);
  assert.deepEqual(d.indices, [0, 1, 2]);
  assert.deepEqual(r.losses, []);
});

test('negative indices count back from the last element so far, with a continued line', async () => {
  const r = await importObj('v 9 9 9\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf -3 \\\n-2 -1\nv 5 5 5\n');
  close(corners(decode(r.meshes[0])), [[0, 0, 0], [1, 0, 0], [0, 1, 0]]);
});

test('a concave face is cut inside its outline', async () => {
  // An arrowhead: the notch at (2, 1) makes a fan from the first corner fold outside. Area 4 - 2 = 2.
  const r = await importObj('v 0 0 0\nv 2 1 0\nv 4 0 0\nv 2 3 0\nf 4 1 2 3\n');
  const d = decode(r.meshes[0]);
  assert.equal(d.indices.length, 6);
  close(areaVector(d), [0, 0, 8], 1e-3, 'twice the area, counter-clockwise');
  for (let t = 0; t < 6; t += 3) {
    close(areaVector({ ...d, indices: d.indices.slice(t, t + 3) }).slice(0, 2), [0, 0]);
    assert.ok(areaVector({ ...d, indices: d.indices.slice(t, t + 3) })[2] > 0, 'no triangle folds over');
  }
});

test('a concave face seen from the other side keeps its winding', async () => {
  const r = await importObj('v 0 0 0\nv 2 0 1\nv 4 0 0\nv 2 0 3\nf 1 2 3 4\n');
  // In XZ this order is counter-clockwise seen from -Y.
  close(areaVector(decode(r.meshes[0])), [0, -8, 0], 1e-3);
});

test('smoothing groups share a normal, s off keeps faces flat', async () => {
  // Two faces at a right angle along the edge (0 0 0)-(1 0 0).
  const faces = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 -1\n';
  const smooth = decode((await importObj(`${faces}s 1\nf 1 2 3\nf 1 2 4\n`)).meshes[0]);
  assert.equal(smooth.positions.length, 4);
  const h = Math.SQRT1_2;
  close(smooth.normals[0], [0, h, h]);
  close(smooth.normals[2], [0, 0, 1]);
  close(smooth.normals[3], [0, 1, 0]);
  for (const s of ['s off\n', '']) {
    const flat = decode((await importObj(`${faces}${s}f 1 2 3\nf 1 2 4\n`)).meshes[0]);
    assert.equal(flat.positions.length, 6);
    close(flat.normals[0], [0, 0, 1]);
  }
});

test('o and g make meshes, usemtl makes submeshes', async () => {
  const r = await importObj([
    'v 0 0 0', 'v 1 0 0', 'v 0 1 0', 'o first', 'usemtl red', 'f 1 2 3', 'usemtl blue', 'f 1 2 3', 'usemtl red', 'f 3 2 1',
    'o second', 'g part', 'f 1 2 3', 'l 1 2', 'curv 0 1',
  ].join('\n'));
  assert.deepEqual(r.meshes.map((m) => m.name), ['first', 'part']);
  assert.deepEqual(r.meshes[0].submeshes, [{ firstIndex: 0, indexCount: 6, material: 0 }, { firstIndex: 6, indexCount: 3, material: 1 }]);
  assert.deepEqual(r.meshes[1].submeshes, [{ firstIndex: 0, indexCount: 3, material: 0 }]);
  assert.deepEqual(r.materials.map((m) => m.name), ['red', 'blue']);
  assert.deepEqual(r.losses.map((l) => l.element).sort(), ['curv', 'l', 'usemtl blue', 'usemtl red']);
});

const MTL = `newmtl paint
Kd 0.5 0.25 0.125
Ke 2 0 0
d 0.5
Pr 0.3
Pm 0.8
Ni 1.4
map_Kd -clamp on base color.png
map_Bump -bm 0.5 normal.png
map_Pr rough.png
newmtl dull
Ks 0 0 0
Tr 0.25
map_Bump height.png
newmtl shiny
Ks 1 1 1
Ns 198
`;

test('MTL statements and textures', async () => {
  const asked: string[] = [];
  const files: Record<string, Uint8Array | string> = { 'a b.mtl': MTL, 'base color.png': png(2), 'normal.png': png(2), 'height.png': png(0) };
  const r = await importObj('mtllib a b.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl paint\nf 1 2 3\nusemtl dull\nf 1 2 3\nusemtl shiny\nf 1 2 3\n', {
    resolve: (path) => { asked.push(path); return files[path]; },
  });
  const [paint, dull, shiny] = r.materials;
  assert.deepEqual(paint, {
    name: 'paint', color: [0.5, 0.25, 0.125], emissive: [2, 0, 0], roughness: 0.3, metallic: 0.8, ior: 1.4, alpha: 0.5, alphaMode: 'blend',
    colorTexture: 0, normalTexture: 1, normalScale: 0.5,
  });
  assert.equal(dull.roughness, 1);
  assert.equal(dull.alpha, 0.75);
  assert.equal(dull.normalTexture, undefined);
  close([shiny.roughness!], [0.1], 1e-12, 'sqrt(2 / 200)');
  assert.deepEqual(r.textures.map((t) => [t.name, t.usage, t.mime]), [['base color.png', 'color', 'image/png'], ['normal.png', 'normal', 'image/png']]);
  assert.deepEqual(asked, ['a b.mtl', 'base color.png', 'normal.png', 'height.png']);
  const lost = r.losses.map((l) => l.element);
  for (const element of ['map_Pr', 'map_Bump height.png', 'Ks']) assert.ok(lost.includes(element), element);
});

test('without a resolver the library is a loss', async () => {
  const r = await importObj('mtllib x.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
  assert.equal(r.losses[0].element, 'mtllib x.mtl');
});

test('unit and up axis', async () => {
  const r = await importObj('v 0 0 0\nv 1000 0 0\nv 0 0 2000\nf 1 2 3\n', { unit: 'mm', up: 'z' });
  const d = decode(r.meshes[0]);
  close(d.positions, [[0, 0, 0], [1, 0, 0], [0, 2, 0]]);
  close(d.normals[0], [0, 0, 1], 1e-4, 'the file normal -Y is +Z here');
});

test('round trip: positions, normals, uvs, indices, materials and textures', async () => {
  const source = await importObj(
    'mtllib m\no a\nv 0 0 0\nv 3 0 0\nv 0 2 1\nv 3 2 1\nvt 0 0\nvt 1 0\nvt 0 1\nvt 1 1\nusemtl m1\nf 1/1 2/2 4/4\nusemtl m2\nf 1/1 4/4 3/3\no b\nv 5 0 0\nv 6 0 0\nv 5 1 0\nf 5 6 7\n',
    { resolve: (p) => p === 'm' ? 'newmtl m1\nKd 0.2 0.4 0.6\nPr 0.5\nmap_Kd t.png\nnewmtl m2\nKe 1 2 3\nd 0.5\n' : png(2) },
  );
  const out = exportObj(source);
  const back = await importObj(out.obj, { resolve: (p) => p === 'scene.mtl' ? out.mtl : out.files[p] });
  assert.deepEqual(back.meshes.map((m) => m.name), ['a', 'b', ]);
  source.meshes.forEach((mesh, i) => {
    const a = decode(mesh), b = decode(back.meshes[i]);
    // unorm16 over at most 3 units, twice.
    close(b.positions, a.positions, 3 / 65535);
    close(b.normals, a.normals, 2e-4);
    if (i === 0) close(b.uvs, a.uvs, 2 / 65535);
    assert.deepEqual(b.indices, a.indices);
    assert.deepEqual(back.meshes[i].submeshes, mesh.submeshes);
  });
  assert.equal(back.materials[0].roughness, 0.5);
  close(back.materials[0].color as number[], [0.2, 0.4, 0.6], 1e-6);
  assert.deepEqual(back.materials[1].emissive, [1, 2, 3]);
  assert.equal(back.materials[1].alphaMode, 'blend');
  assert.deepEqual(back.textures[0].bytes, png(2));
});

test('createScene content resolves as it is', async () => {
  const r = await importObj('o tri\nv 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
  const content = resolveNames({ meshes: r.meshes, materials: r.materials, textures: r.textures, statics: [{ mesh: 'tri' }] }).content;
  assert.equal(content.statics![0].mesh, 0);
});

test('OBJ and MTL material names keep interior spaces and backslashes but drop continuations', async () => {
  const { meshes } = await importObj('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
  for (const [name, expected] of [['  oak\\wood  #1\r\nred\\ \t\\ ', 'oak\\wood  #1 red'], [' \\ \t\\', 'unnamed']]) {
    const { obj, mtl } = exportObj({ meshes, materials: [{ name }] });
    assert.ok(obj.includes(`usemtl ${expected}\n`));
    assert.ok(mtl.includes(`newmtl ${expected}\n`));
  }
});

test('export reports what OBJ cannot hold', async () => {
  const r = await importObj('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
  const out = exportObj({ meshes: r.meshes, materials: [{ name: 'g', glass: { transmission: 1 }, alphaMode: 'mask' }], statics: [{}], lights: [{}] });
  assert.deepEqual(out.losses.map((l) => l.element).sort(), ["lights", "material 'g'.alphaMode", "material 'g'.glass", 'statics']);
});

test('malformed files fail with the line', async () => {
  for (const [text, message] of [
    ['v 0 0 0\nv 1 0\n', /line 2: 'v' needs 3 numbers/],
    ['v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 4\n', /line 4: vertex index 4, with 3 so far/],
    ['v 0 0 0\nf 0 0 0\n', /line 2: vertex index 0/],
    ['v 0 0 x\n', /line 1: 'x' is not a finite number/],
  ] as const) await assert.rejects(importObj(text), message);
  await assert.rejects(importObj('v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\nf 1 2 3\n', { limits: { triangles: 1 } }), /line 5: 2 triangles/);
  await assert.rejects(importObj('v 0 0 0\nv 1 0 0\n', { limits: { vertices: 1 } }), /line 2: 2 vertices/);
  await assert.rejects(importObj('v 0 0 0', { limits: { bytes: 3 } }), /limits.bytes/);
});

test('a signal stops a long parse from outside', async () => {
  const text = `v 0 0 0\nv 1 0 0\nv 0 1 0\n${'f 1 2 3\n'.repeat(300000)}`;
  const abort = new AbortController();
  const parse = importObj(text, { signal: abort.signal });
  setTimeout(() => abort.abort(new Error('stop')), 5);
  await assert.rejects(parse, /stop/);
});

test('a smoothing group goes on across g and ends at o', async () => {
  // Two faces at a right angle along the edge (0 0 0)-(1 0 0), in two groups and in two objects.
  const faces = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 -1\ns 1\n';
  const h = Math.SQRT1_2;
  const split = await importObj(`${faces}g a\nf 1 2 3\ng b\nf 1 2 4\n`);
  assert.equal(split.meshes.length, 2);
  for (const mesh of split.meshes) close(decode(mesh).normals[0], [0, h, h]);
  const objects = await importObj(`${faces}o a\nf 1 2 3\no b\nf 1 2 4\n`);
  close(decode(objects.meshes[0]).normals[0], [0, 0, 1]);
  close(decode(objects.meshes[1]).normals[0], [0, 1, 0]);
});

test('a second o of a used name is a second mesh', async () => {
  const r = await importObj('v 0 0 0\nv 1 0 0\nv 1 1 0\no part\nf 1 2 3\no part\nf 1 3 2\n');
  assert.deepEqual(r.meshes.map((m) => [m.name, decode(m).indices.length]), [['part', 3], ['part.2', 3]]);
});

test('s on and a bare s are smoothing group 1', async () => {
  const faces = 'v 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 -1\n';
  for (const s of ['s on', 's']) {
    const d = decode((await importObj(`${faces}${s}\nf 1 2 3\ns 1\nf 1 2 4\n`)).meshes[0]);
    assert.equal(d.positions.length, 4, s);
    close(d.normals[0], [0, Math.SQRT1_2, Math.SQRT1_2]);
  }
});

test('a library that is no library, and a colour with a number missing, are losses', async () => {
  const obj = 'mtllib a.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nusemtl red\nf 1 2 3\n';
  const page = await importObj(obj, { resolve: () => '<!DOCTYPE html>\n<html><body>Not found</body></html>\n' });
  assert.equal(page.meshes.length, 1);
  assert.deepEqual(page.losses.map((l) => l.element), ['mtllib a.mtl', 'usemtl red']);
  const two = await importObj(obj, { resolve: () => 'newmtl red\nKd 0.8 0.2\n' });
  assert.equal(two.materials[0].color, undefined);
  assert.ok(two.losses.some((l) => l.element === 'Kd'), JSON.stringify(two.losses));
});

test('an OBJ and MTL in Latin-1 keep names that differ in an accented letter', async () => {
  const latin = (s: string): Uint8Array => Uint8Array.from(s, (c) => c.charCodeAt(0));
  const obj = 'mtllib a.mtl\nv 0 0 0\nv 1 0 0\nv 0 1 0\nv 0 0 1\nusemtl T\u00fcr\nf 1 2 3\nusemtl T\u00f6r\nf 1 2 4\n';
  const mtl = 'newmtl T\u00fcr\nKd 1 0 0\nnewmtl T\u00f6r\nKd 0 0 1\n';
  for (const bytes of [latin, (s: string) => new TextEncoder().encode(s)]) {
    const r = await importObj(bytes(obj), { resolve: () => bytes(mtl) });
    assert.deepEqual(r.materials.map((m) => [m.name, m.color]), [['T\u00fcr', [1, 0, 0]], ['T\u00f6r', [0, 0, 1]]]);
    assert.deepEqual(r.losses.filter((l) => l.element !== 'Ni'), []);
  }
});
