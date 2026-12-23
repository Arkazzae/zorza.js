import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as uvAffine from '../../src/core/math/uv-affine.ts';
import { affineOfTransform, bakeFor, basisSlot, normalFrameTurns, placeMaterialUv } from '../../src/asset/texture-transform.ts';
import type { TocMaterial, TocTextureRef, TocTextureTransform } from '../../src/asset/pack-format.ts';

const SAMPLER = { addressModeU: 'repeat', addressModeV: 'repeat', magFilter: 'linear', minFilter: 'linear', mipmapFilter: 'linear', mipmaps: true } as const;

function ref(texture: number, transform: TocTextureTransform | null = null, texCoord = 0): TocTextureRef {
  return { texture, texCoord, sampler: { ...SAMPLER }, transform };
}

function material(over: Partial<TocMaterial>): TocMaterial {
  return {
    name: 'm', model: 0, alphaMode: 'opaque', alphaCutoff: 0.5, doubleSided: false, unlit: false,
    baseColorFactor: [1, 1, 1, 1], metallicFactor: 1, roughnessFactor: 1, emissiveFactor: [0, 0, 0], emissiveStrength: 1,
    normalScale: 1, occlusionStrength: 1, baseColorTexture: null, normalTexture: null, emissiveTexture: null,
    occlusion: null, roughness: null, metallic: null, ormPacked: false, ...over,
  };
}

const tr = (offset: [number, number], rotation: number, scale: [number, number]): TocTextureTransform => ({ offset, rotation, scale });
const at = (m: ArrayLike<number>, u: number, v: number): [number, number] => { const o = [0, 0]; uvAffine.apply(o, 0, m, u, v); return [o[0], o[1]]; };
const near = (a: ArrayLike<number>, b: ArrayLike<number>, eps = 1e-12): void => {
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) <= eps, `[${Array.from(a)}] vs [${Array.from(b)}] at ${i}`);
};

test('KHR_texture_transform: offset and scale are what the extension says', () => {
  assert.deepEqual(affineOfTransform(null), [1, 0, 0, 1, 0, 0]);
  assert.deepEqual(affineOfTransform(tr([0.5, 0.25], 0, [1, 1])), [1, 0, 0, 1, 0.5, 0.25]);
  assert.deepEqual(affineOfTransform(tr([0, 0], 0, [2, 3])), [2, 0, 0, 3, 0, 0]);
  // No rotation leaves exact zeros (not −0 from −sx · sin 0), so a tiled material folds exactly.
  for (const x of affineOfTransform(tr([1, 0], 0, [-1, 1]))) assert.ok(!Object.is(x, -0));
  assert.deepEqual(at(affineOfTransform(tr([0.5, 0.25], 0, [2, 3])), 1, 1), [2.5, 3.25]);
});

test('KHR_texture_transform: rotation turns about the UV origin, in the sense of the extension\'s example', () => {
  const quarter = affineOfTransform(tr([0, 0], Math.PI / 2, [1, 1]));
  // The pivot is the origin, not the centre of the image.
  near(at(quarter, 0, 0), [0, 0]);
  // u' = cos·u + sin·v, v' = −sin·u + cos·v: (1, 0) goes to (0, −1), (0, 1) to (1, 0).
  near(at(quarter, 1, 0), [0, -1]);
  near(at(quarter, 0, 1), [1, 0]);

  // Example 1 of the extension: offset [0, 1], rotation π/2, scale [0.5, 0.5] "utilizes only the lower
  // left quadrant of the source image": u in [0, 0.5], v in [0.5, 1] (the origin is the top left corner).
  const example = affineOfTransform(tr([0, 1], 1.57079632679, [0.5, 0.5]));
  for (const [u, v] of [[0, 0], [1, 0], [0, 1], [1, 1], [0.3, 0.8]]) {
    const [x, y] = at(example, u, v);
    assert.ok(x >= -1e-9 && x <= 0.5 + 1e-9 && y >= 0.5 - 1e-9 && y <= 1 + 1e-9, `(${u}, ${v}) → (${x}, ${y})`);
  }
  // The matrix the extension's GLSL gives when read column by column has the other sign on the sines; it sends
  // the same square outside [0, 1]², which is how the two readings are told apart.
  const c = Math.cos(1.57079632679), s = Math.sin(1.57079632679);
  const literal = [0.5 * c, -0.5 * s, 0.5 * s, 0.5 * c, 0, 1];
  assert.ok(at(literal, 1, 1)[0] < 0);

  // Example 2: offset [0, 1], scale [1, −1] "inverts the T axis".
  const flip = affineOfTransform(tr([0, 1], 0, [1, -1]));
  assert.deepEqual(at(flip, 0.25, 0), [0.25, 1]);
  assert.deepEqual(at(flip, 0.25, 1), [0.25, 0]);
});

test('KHR_texture_transform: the order is scale, then rotation, then offset', () => {
  const m = affineOfTransform(tr([10, 20], Math.PI / 2, [2, 1]));
  // (1, 0) → scale (2, 0) → rotate (0, −2) → offset (10, 18). Any other order gives another point:
  // rotate first: (0, −1) → scale (0, −1) → (10, 19); offset first: (11, 20) → … far away.
  near(at(m, 1, 0), [10, 18]);
  near(at(m, 0, 1), [11, 20]);
  // The same from the three matrices multiplied out: T · R · S.
  const S = [2, 0, 0, 1, 0, 0], R = affineOfTransform(tr([0, 0], Math.PI / 2, [1, 1])), T = [1, 0, 0, 1, 10, 20];
  near(m, uvAffine.compose(uvAffine.create(), T, uvAffine.compose(uvAffine.create(), R, S)));
  // The values of the Khronos TextureTransformTest "All" quad, against the formula written out.
  const all = affineOfTransform(tr([-0.2, -0.1], 0.3, [1.5, 1.5]));
  near(at(all, 0.4, 0.7), [1.5 * Math.cos(0.3) * 0.4 + 1.5 * Math.sin(0.3) * 0.7 - 0.2, -1.5 * Math.sin(0.3) * 0.4 + 1.5 * Math.cos(0.3) * 0.7 - 0.1]);
});

test('uv-affine: compose, invert, identity test and the tangent frame of a transformed mapping', () => {
  const a = affineOfTransform(tr([0.3, -0.2], 0.7, [2, 0.5]));
  const inv = uvAffine.invert(uvAffine.create(), a) as number[];
  assert.ok(uvAffine.isIdentity(uvAffine.compose(uvAffine.create(), a, inv), 1e-12));
  assert.ok(uvAffine.isIdentity(uvAffine.compose(uvAffine.create(), inv, a), 1e-12));
  assert.ok(!uvAffine.isIdentity(a, 1e-3));
  assert.equal(uvAffine.invert(uvAffine.create(), [0, 0, 0, 3, 1, 1]), null);
  // compose applies the right-hand map first, and may write over an argument.
  const b = [1, 0, 0, 1, 5, 0];
  near(at(uvAffine.compose(uvAffine.create(), a, b), 0, 0), at(a, 5, 0));
  const c = [...a];
  uvAffine.compose(c, c, b);
  near(at(c, 0, 0), at(a, 5, 0));

  // Frame: T runs along growing u and B along falling v (§2); the new tangent is ∂p/∂u' on (T, B).
  near(uvAffine.tangentFrame([0, 0, 0], [1, 0, 0, 1]), [1, 0, 1]);
  near(uvAffine.tangentFrame([0, 0, 0], [3, 0, 0, 3]), [1, 0, 1]);          // tiling does not turn the frame
  near(uvAffine.tangentFrame([0, 0, 0], [-1, 0, 0, 1]), [-1, 0, -1]);       // mirrored U: tangent reversed, handedness flipped
  near(uvAffine.tangentFrame([0, 0, 0], [1, 0, 0, -1]), [1, 0, -1]);        // mirrored V: tangent kept, handedness flipped
  near(uvAffine.tangentFrame([0, 0, 0], [-1, 0, 0, -1]), [-1, 0, 1]);       // both: a half turn
  // The extension's rotation by θ turns the texture's U axis by θ from T towards −B.
  const th = 0.4, rot = affineOfTransform(tr([0, 0], th, [1, 1]));
  near(uvAffine.tangentFrame([0, 0, 0], rot), [Math.cos(th), -Math.sin(th), 1]);
  // Checked against the mapping itself: a step x·T + y·B on the surface is (x, −y) in the old UVs, and it
  // must move u' forward and leave v' alone. Also for a transform with unequal scales and a mirror.
  for (const m of [rot, affineOfTransform(tr([0, 0], 2.2, [3, 3])), affineOfTransform(tr([0, 0], -0.9, [-2, 2]))]) {
    const f = uvAffine.tangentFrame([0, 0, 0], m);
    const du = m[0] * f[0] - m[1] * f[1], dv = m[2] * f[0] - m[3] * f[1];
    assert.ok(du > 0 && Math.abs(dv) < 1e-12, `${m}`);
    assert.equal(f[2], uvAffine.determinant(m) < 0 ? -1 : 1);
  }
});

test('texture placement: a scale and offset shared by every texture is folded; nothing else happens', () => {
  const t = tr([0.25, 0], 0, [3, 2]);
  const m = material({ baseColorTexture: ref(0, t), normalTexture: ref(1, { ...t }), roughness: { ...ref(2, { ...t }), channel: 'g' }, metallic: { ...ref(2, { ...t }), channel: 'b' }, emissiveTexture: ref(3, { ...t }), ormPacked: true });
  assert.equal(bakeFor(m), null);
  const p = placeMaterialUv(m);
  assert.deepEqual(p.fold, [3, 2, 0.25, 0]);      // the file's own numbers, exactly
  assert.deepEqual(p.residual, {
    baseColor: null, normal: null, orm: null, emissive: null, specular: null, specularColor: null, transmission: null, thickness: null,
    clearcoat: null, clearcoatRoughness: null, clearcoatNormal: null, sheenColor: null, sheenRoughness: null, diffuseRoughness: null, iridescence: null, iridescenceThickness: null, anisotropy: null,
  });
  assert.deepEqual(p.notes, []);
  // An untransformed or untextured material has no placement at all.
  assert.deepEqual(placeMaterialUv(material({ baseColorTexture: ref(0) })).fold, null);
  assert.equal(basisSlot(material({})), null);
  const none = {
    baseColor: null, normal: null, orm: null, emissive: null, specular: null, specularColor: null, transmission: null, thickness: null,
    clearcoat: null, clearcoatRoughness: null, clearcoatNormal: null, sheenColor: null, sheenRoughness: null, diffuseRoughness: null, iridescence: null, iridescenceThickness: null, anisotropy: null,
  };
  assert.deepEqual(placeMaterialUv(material({})), { fold: null, secondary: [], residual: none, total: none, notes: [] });
});

test('texture placement: uv0 follows the first textured slot; a slot placed differently gets a residual', () => {
  // Base colour untransformed, normal map tiled ×2 (the three materials of the real scene that need the shader).
  let p = placeMaterialUv(material({ baseColorTexture: ref(0), normalTexture: ref(1, tr([0, 0], 0, [2, 2])) }));
  assert.equal(p.fold, null);
  assert.deepEqual(p.residual.normal, [2, 0, 0, 2, 0, 0]);
  assert.deepEqual(p.notes, []);
  // Base colour tiled ×2, normal map as authored: the fold tiles everything, the residual undoes it for the normal map.
  p = placeMaterialUv(material({ baseColorTexture: ref(0, tr([0, 0], 0, [2, 2])), normalTexture: ref(1) }));
  assert.deepEqual(p.fold, [2, 2, 0, 0]);
  assert.deepEqual(p.residual.normal, [0.5, 0, 0, 0.5, 0, 0]);
  // No base colour texture: the normal map is the basis and needs no residual.
  p = placeMaterialUv(material({ normalTexture: ref(1, tr([0, 0], 0, [214, 1])), emissiveTexture: ref(2) }));
  assert.deepEqual(p.fold, [214, 1, 0, 0]);
  assert.equal(p.residual.normal, null);
  near(p.residual.emissive as number[], [1 / 214, 0, 0, 1, 0, 0]);
  // Whatever the mix, residual ∘ fold is the slot's own transform.
  const tb = tr([0.1, 0.2], 0, [3, 0.5]), tn = tr([-0.4, 0.3], 1.1, [0.7, 2]), te = tr([0, 1], 0, [1, -1]);
  p = placeMaterialUv(material({ baseColorTexture: ref(0, tb), normalTexture: ref(1, tn), emissiveTexture: ref(2, te) }));
  const fold = p.fold as number[];
  for (const [u, v] of [[0, 0], [1, 0], [0.3, 0.9], [-2, 5]]) {
    const seen = [u * fold[0] + fold[2], v * fold[1] + fold[3]];
    near(seen, at(affineOfTransform(tb), u, v), 1e-12);
    near(at(p.residual.normal as number[], seen[0], seen[1]), at(affineOfTransform(tn), u, v), 1e-12);
    near(at(p.residual.emissive as number[], seen[0], seen[1]), at(affineOfTransform(te), u, v), 1e-12);
    near(at(p.total.normal as number[], u, v), at(affineOfTransform(tn), u, v), 1e-12);
  }
});

test('texture placement: a rotation or a mirror is baked with its scale divided out, and the rest is folded', () => {
  const t = tr([0.705, 0.285], Math.PI / 2, [0.35, 0.35]);
  const m = material({ baseColorTexture: ref(0, t), normalTexture: ref(1, { ...t }) });
  const bake = bakeFor(m);
  assert.ok(bake);
  assert.equal(bake.texCoord, 0);
  near(bake.matrix, [0, 1, -1, 0], 1e-15);          // the quarter turn alone: the scale 0.35 is left to the fold
  m.uvBake = bake;
  const p = placeMaterialUv(m);
  near(p.fold as number[], [0.35, 0.35, 0.705, 0.285], 1e-12);
  assert.equal(p.residual.normal, null);            // same transform: same UVs
  assert.deepEqual(p.notes, []);
  // fold ∘ bake is the file's transform.
  for (const [u, v] of [[0, 0], [1, 0], [0.2, 0.7]]) {
    const bu = bake.matrix[0] * u + bake.matrix[1] * v, bv = bake.matrix[2] * u + bake.matrix[3] * v;
    const f = p.fold as number[];
    near([bu * f[0] + f[2], bv * f[1] + f[3]], at(affineOfTransform(t), u, v), 1e-12);
  }

  // A mirror: [-1, 1] with offset [1, 0] (three.js texture.repeat.x = −1). Without a normal map nothing
  // depends on the UVs' orientation, so it is a scale like any other and goes to the record as it is.
  const mirror = material({ baseColorTexture: ref(0, tr([1, 0], 0, [-1, 1])), emissiveTexture: ref(1, tr([1, 0], 0, [-1, 1])) });
  assert.equal(bakeFor(mirror), null);
  const pf = placeMaterialUv(mirror);
  assert.deepEqual(pf.fold, [-1, 1, 1, 0]);
  assert.equal(pf.residual.emissive, null);
  assert.deepEqual(pf.notes, []);
  // With a normal map the tangents must mirror with the UVs, which only the packer can do: the mirror is baked.
  const mirrorN = material({ baseColorTexture: ref(0, tr([1, 0], 0, [-1, 1])), normalTexture: ref(1, tr([1, 0], 0, [-1, 1])) });
  assert.deepEqual(bakeFor(mirrorN), { texCoord: 0, matrix: [-1, 0, 0, 1] });
  mirrorN.uvBake = bakeFor(mirrorN) as NonNullable<TocMaterial['uvBake']>;
  const pm = placeMaterialUv(mirrorN);
  near(pm.fold as number[], [1, 1, 1, 0], 1e-12);
  assert.equal(pm.residual.normal, null);
  assert.deepEqual(pm.notes, []);
  // A normal map placed on its own still makes the mirrored basis bake: the residual's frame is then a plain one.
  const mirrorR = material({ baseColorTexture: ref(0, tr([1, 0], 0, [-1, 1])), normalTexture: ref(1, tr([0, 0], 0, [2, 2])) });
  assert.deepEqual(bakeFor(mirrorR), { texCoord: 0, matrix: [-1, 0, 0, 1] });

  // A non-uniform scale under a rotation: the larger scale is divided out, so the baked UVs keep their extent.
  const stretched = bakeFor(material({ baseColorTexture: ref(0, tr([0, 0], 0.5, [40, 2])) })) as { matrix: number[] };
  near(stretched.matrix, [Math.cos(0.5), 2 / 40 * Math.sin(0.5), -Math.sin(0.5), 2 / 40 * Math.cos(0.5)], 1e-15);

  // A slot with another transform than the baked basis: residual ∘ fold ∘ bake is still its own transform.
  const tn = tr([0.1, 0], 0, [2, 2]);
  const mixed = material({ baseColorTexture: ref(0, t), normalTexture: ref(1, tn) });
  mixed.uvBake = bakeFor(mixed) as NonNullable<TocMaterial['uvBake']>;
  const px = placeMaterialUv(mixed);
  for (const [u, v] of [[0, 0], [1, 0], [0.2, 0.7]]) {
    const b = mixed.uvBake.matrix, f = px.fold as number[];
    const seen = [(b[0] * u + b[1] * v) * f[0] + f[2], (b[2] * u + b[3] * v) * f[1] + f[3]];
    near(at(px.residual.normal as number[], seen[0], seen[1]), at(affineOfTransform(tn), u, v), 1e-12);
  }
});

test('texture placement: TEXCOORD_1 is baked when the material uses it; mixed sets are refused by name', () => {
  // Every texture on TEXCOORD_1: the packer copies that set into uv0.
  const m = material({ emissiveTexture: ref(0, null, 1) });
  assert.deepEqual(bakeFor(m), { texCoord: 1, matrix: [1, 0, 0, 1] });
  m.uvBake = { texCoord: 1, matrix: [1, 0, 0, 1] };
  assert.deepEqual(placeMaterialUv(m).notes, []);
  assert.equal(placeMaterialUv(m).fold, null);

  // Base colour on set 0, occlusion-roughness-metallic on set 1: one UV set per material.
  const mixed = material({ baseColorTexture: ref(0), roughness: { ...ref(1, null, 1), channel: 'g' }, ormPacked: true });
  assert.equal(bakeFor(mixed), null);
  const notes = placeMaterialUv(mixed).notes;
  assert.equal(notes.length, 1);
  assert.match(notes[0], /metallicRoughnessTexture uses TEXCOORD_1 but baseColorTexture uses TEXCOORD_0/);
});

test('texture placement: a pack written before the packer baked anything says what it does not show', () => {
  // A rotation without the bake record: not applied, and said so.
  let p = placeMaterialUv(material({ baseColorTexture: ref(0, tr([0, 0], 0.4, [1, 1])) }));
  assert.equal(p.fold, null);
  assert.match(p.notes[0], /baseColorTexture has a texture transform that rotates and was not applied when this pack was written/);
  // A mirror without it still places the textures, but a normal map would be lit wrongly.
  p = placeMaterialUv(material({ baseColorTexture: ref(0, tr([1, 0], 0, [-1, 1])), normalTexture: ref(1, tr([1, 0], 0, [-1, 1])) }));
  assert.deepEqual(p.fold, [-1, 1, 1, 0]);
  assert.match(p.notes[0], /mirrors and was not applied when this pack was written/);
  p = placeMaterialUv(material({ baseColorTexture: ref(0, tr([1, 0], 0, [-1, 1])) }));
  assert.deepEqual(p.notes, []);
  // TEXCOORD_1 without it.
  p = placeMaterialUv(material({ baseColorTexture: ref(0, null, 1) }));
  assert.match(p.notes[0], /baseColorTexture uses TEXCOORD_1, which this pack does not hold in uv0/);
  // A zero scale collapses the basis: another slot cannot be placed from it.
  const zero = material({ baseColorTexture: ref(0, tr([0, 0], 0, [0, 1])), normalTexture: ref(1) });
  assert.equal(bakeFor(zero), null);
  p = placeMaterialUv(zero);
  assert.deepEqual(p.fold, [0, 1, 0, 0]);
  assert.match(p.notes[0], /normalTexture cannot be placed: baseColorTexture has a zero scale/);
});

test('texture placement: the normal frame turns only where the normal map\'s own placement rotates or mirrors it', () => {
  const base = ref(0);
  const turns = (normal: TocTextureTransform | null, b: TocTextureRef = base): boolean => normalFrameTurns(placeMaterialUv(material({ baseColorTexture: b, normalTexture: ref(1, normal) })));
  assert.equal(turns(null), false);                                    // no placement of its own
  assert.equal(turns(tr([0.3, 0], 0, [4, 2])), false);                 // a tiling of its own: same directions
  assert.equal(turns(tr([0, 0], 0.5, [1, 1])), true);                  // turned
  assert.equal(turns(tr([1, 0], 0, [-1, 1])), true);                   // mirrored: the handedness flips
  // Base colour tiled, normal map as authored: the residual scales, but turns nothing.
  assert.equal(turns(null, ref(0, tr([0, 0], 0, [3, 5]))), false);
  // A normal map alone is uv0's placement: no residual, no turn.
  assert.equal(normalFrameTurns(placeMaterialUv(material({ normalTexture: ref(1, tr([0, 0], 0.5, [1, 1])) }))), false);
});
