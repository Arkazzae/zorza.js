// The 0.5.1 fixtures use the separable PCF sampler in all forward variants.
// The text of every forward and shadow module the engine can create, hashed against a fixture (ARCHITECTURE §20,
// Performance rules, rule 1): a change that alters a module's text must change this table and say why. The
// default forward text and the shadow texts are the ones every scene compiles; the others are created only by
// scenes with the feature they carry.
//
// The feature word (2026-12-01, §20 Material features) changed the nine texts of placed and specular materials and
// nothing else: their parameter regions are found through the frame uniform's counts.w instead of arrayLength. For
// each, the test puts the two lines of before back and checks the text hashes as it did then.
//
// The per-axis instance scale (2026-12-01, §5 Instance data) added ten texts (the stretch modules: each an existing text
// with one piece appended, test/render/stretch.test.ts) and changed none. Fog (§17) added the fog texts and changed
// none; with both merged, a scene with fog and stretched content adds the fog stretch texts and changes none.
// Additive blending (§7) added the additive texts, each a text here with fs_additive appended
// (test/render/additive.test.ts hashes them), and changed none.
//
// The ambient cube (2026-12-01, §23 piece A1) changed every forward text in three places and nothing else: group 0
// binding 10, and in shadeSurface the indirect term's gate (frame.time.w) and its diffuse lookup (the ambient cube at
// level 0 in place of the environment's last level × envIntensity). Every fixture below keeps the hash of before; the
// test undoes the three lines (test/render/ambient-lines.ts) and checks it. The shadow texts did not change.
// Custom environments (§23 A3 and A5) add a table binding, BRDF helpers and one conditional. These blocks
// are removed before the historical fixtures are checked so changes elsewhere still fail this test.
//
// The orthographic projection (2026-12-07, src/scene-contract/camera.ts) added the view block (shaders/view.wgsl.ts:
// eyeDepth and viewDirection, read from frame.proj) to every forward text and changed the lines that read view
// depth as near / z or the view direction from the camera position. Under perspective they compute what the lines
// did. Like the custom environment blocks, undoOrthographic (view-lines.ts, which pins the block's hash) removes
// them before the fixtures are checked, so every hash below is the one of before. The shadow texts did not change.
//
// The receiver shadow changes (2026-12-07, shaders/shadow-sample.wgsl.ts) replaced the five-texel tent with a
// three-texel one and scaled the offset towards the light by the receiver's depth slope, two blocks in every forward
// text: a thin caster's shadow (a foliage card's on the next card) was spread under half its darkness, and the casters'
// slope bias, now none on WebGPU, pushed a caster nearly edge-on to the light out of reach. undoShadowKernel
// (shadow-kernel-lines.ts) puts the blocks of before back first. The shadow texts did not change.
//
// The jitter slot (2026-12-14, src/render/material-layout.ts) named the frame block's reserved vec4 for what it now holds,
// the temporal resolve's jitter, one line in every text that declares the block. undoJitterSlot (jitter-slot-lines.ts)
// puts the old name back first, so every hash below is the one of before.
//
// The guarded half vector (2026-12-16, shaders/pbr.wgsl.ts halfVector) added one function to the PBR text and replaced
// each normalize(L + V) with a call to it, so L = −V gives no NaN. undoHalfVector (half-vector-lines.ts) puts the calls
// of before back and removes the function first, so every hash below is the one of before.
//
// A shadow's own strength (2026-12-28, shaders/shadow-sample.wgsl.ts localShadow) changed two lines of every text with
// local shadows. undoShadowStrength (shadow-strength-lines.ts) puts them back first, so every hash below is the one of
// before.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import forwardWgsl, {
  FORWARD_BASE_UV_EDITS, forwardModuleName, forwardModuleWgsl, MODULE_BASE_UV, MODULE_EXTENDED, MODULE_FOG, MODULE_MORPH, MODULE_PLACED,
  MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import {
  shadowDepthMorphStretchWgsl, shadowDepthMorphWgsl, shadowDepthStretchWgsl, shadowDepthWgsl, shadowTileWgsl,
} from '../../shaders/shadow.wgsl.ts';
import { forwardStretchPiece } from '../../shaders/stretch.wgsl.ts';
import outputWgsl from '../../shaders/output.wgsl.ts';
import { undoAmbient, undoCustomEnvironment } from './ambient-lines.ts';
import { undoShadowKernel } from './shadow-kernel-lines.ts';
import { undoLocalLightWalk } from './light-walk-lines.ts';
import { undoOrthographic } from './view-lines.ts';
import { undoJitterSlot } from './jitter-slot-lines.ts';
import { undoHalfVector } from './half-vector-lines.ts';
import { undoShadowStrength } from './shadow-strength-lines.ts';
import { undoMorphWindow } from './morph-window-lines.ts';
import { undoRatioStride } from './ratio-stride-lines.ts';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/**
 * Every module by its cache name: [hash now, hash before the ambient cube (forward texts), hash before the feature word
 * where it differs].
 */
const FIXTURE: Record<string, readonly [string, string?, string?]> = {
  'forward': ['866484f5793fdec90a45fe6936812081f182f8c8e677dae2c6e2500105620427', 'd552f52567aedab81e9cd33a15e65a49298ea912801c37eba8740cadeafd6971'],
  'forward.placed': ['745900cf8094492c7186864eda660f35819ed25e4509042a004bff24b85255a4', 'b0217be1625284713dff8d7b89a32ef55df41912b9feba622bb7888843b0174d', 'd7c8e02a9ad9d6c0a33456fe7f1789ffd42036df1bb19400f5d69b55133f9a37'],
  'forward.extended': ['f1b528751819d75b154e73341509e27f46395f7667828cdcf0e4f9841a9dba36', 'db267332df97a607542e276517901e0c461fd72344678a1ccab815469655d177'],
  'forward.placed.extended': ['f3c3847e7f0a367bd87920075abe30d9497727fc87e4baa0b912dd45ec0d13c6', 'e2b5c54d9b626a21d439a9097f61ddf51d488f2fd55a80ceb9556c7e1141a262', '86bdc5aa3524cc5c0bafe0bbf8eb285ced789d6126c70e6159b4f8519871a217'],
  'forward.morph': ['d10c2a7fd3faf34e6651aaa0f953b7c468413571770816e2a032db74549a0faa', 'a9066145adc9e3b206808c03f4145008a03e0a1de5cf916250693e9560272257'],
  'forward.placed.morph': ['329d95a6da747d52b519c406385a06a000141e082a65539189f4d79e13e1d14e', '21d39789d019b3d393c1a7b7f948358ad43fad68a17d171ca5b5224dbc85b710', '3b2142275dbf6d3130fc49997e42050e69b11cebc10472667de64dc944902d86'],
  'forward.specular': ['c71c73b3ba4d950957060a0b83fba2b1e55e14a02bc759651ecc60da4f265611', '7adcb7308f0d27c62af6fff57540cef4ccefc9b24ce2c8d94ab455730e272944', 'a7e0da307a21aa0ad7c691899aa24be27f6adaecf53b4987e04fc31cb05444ef'],
  'forward.placed.specular': ['b9464daa6efd25150b8265c2bd36f4d96550954b3b2add0996d15e98f046ab83', 'fe424627e280adac5273dbe30415f44f20eace669f0166b334e464b2ce1689bc', '6f48ad8a09deaf6f0a3edeb71556c9721c08c06bde2e141b25ed4a8917202d43'],
  'forward.extended.specular': ['35089c02ebbd44401d666b1e28bb631c42afc8e3703a3d998c1b6e725b211be2', 'd7fbbfd99c928396f5b897b151f5bc2296779b65401420ad2da4c2ee8c4c75d7', '055a64dbac052b52cb838fdb5f5c16d2a47cd420a12197c104b90f18ff8a44a4'],
  'forward.placed.extended.specular': ['0f86e75c9630992aedc85ed6f026a3c38e0fdff7e7fe0a0f2deafd1ec924f11e', '84563376aba49f6e462b9911ae1223bba0524eb8a218f93337e490d8ca7a90f3', '2a049811dfa243ecc2874e0116b9a0c9b86e0c30a47ca357635ab37145c20199'],
  'forward.morph.specular': ['e5f11a2d46688fdc72dbc875ad582d64525f091d6d9ca66ae4910d2e38d2ebcb', 'eb250fb4b9dd20d98108ab8af4c09993892d49791ebd540f3d0bf7df1842c37e', '9b89323645f36013e568e56371ed11008345e1e3bba27f7f9dacdd9fa7e132ea'],
  'forward.placed.morph.specular': ['15689a409699f011cb3561d4517a7bb69b6c57d2c37df7e6ab5094ae5e21c272', '4ea5cb20e8136566a9b326dcd9d1a65eb625e201b6cd3d85f78e35aae3dc2fe2', '99984e8599574b130810383956d440a2e1122b87e969e3d22a486c03ac128d10'],
  'shadow.depth': ['a95cbedd666849e8155bbdd9a6053fa6d03b8d421bb352bec40403e0476f4940'],
  'shadow.depth.morph': ['6bb4ec3a532922dadf820b95aac467914f16378327d669fcb384513801a28611'],
  'shadow.tile': ['54aa476499c55befd0a98c3ac94eb770b6f58b5b69c324649482c61ba60372df'],
  // The stretch modules (per-axis instance scale), new with it.
  'forward.stretch': ['fc8ed178a6c25317d6e323a62e798e49864a1a7edd66beedcb0f37b47542dfb3', 'e883673080f7f93edba4240a17ea7d09b78acc125b6a9e3b1ce1fae54cd444eb'],
  'forward.placed.stretch': ['3edc3b7507ee34e6de011a565abdde1e070527c7ef898cadb910178eeff71181', 'a063b8b9c355cd067653f5097aa10818a6ddc6c785548ea032fc370ae2bbb190'],
  'forward.morph.stretch': ['036d0dc3892b2a4de76fe2d80db639db9ddf101d4820725202393271695d6e69', '6a889c343baa44a132d8930a39bf8b63b8c3a718a21b3e357179481c1d3c819f'],
  'forward.placed.morph.stretch': ['58a250ef8161e0a4d79a86661c00ad28972ae15cc0ce5bca57f9498d34b81095', 'ad9bec90cad02b55f914d31458439bda15bd44ae5c827627d4760846226d61a7'],
  'forward.stretch.specular': ['19ae99fadd932bb24accfc1ee8016a90c82591f2e0af44f40682dcd4557006e4', '08dc4a9a19fd54e2a52bf1e7257febd1aeeeb47bac0e139667456d4326253adf'],
  'forward.placed.stretch.specular': ['935d935b833e2ba3d8025a64b27ff9ce4cd22b0684f56ec438deb1289981de50', '1648a2e6251444108b3e9dda96b0478cd93fb1ed733d6234f5c591f276709d78'],
  'forward.morph.stretch.specular': ['6d5efd885f8af42d6efbf0339986926428da81e6ee1e5247bbae49e515b3585b', 'af4de58fd11e20c8d0871ebc822d81c6b9034a758a8ef0ce1d0eb2d20b7d5e1a'],
  'forward.placed.morph.stretch.specular': ['a9c1e75d3313f9e4951a018b232916bab4606f3c083fedb4822c3210507382df', '46b788975f0970d609cd961ff228888e20ddc07b82b442167415d0d9e39bafd3'],
  'shadow.depth.stretch': ['78c3b26faa43f4e05b53912b3949675a553f10d9001ef100b3fc3ca392a62a0e'],
  'shadow.depth.morph.stretch': ['05c53aff5dcc1712baf878c54ae56da79553ddbd90c9e71a7c39781387e3f632'],
};

/** The lines the feature word changed, [now, before]. */
const REGION_LINES: readonly (readonly [string, string])[] = [
  [
    '  // Placement blocks of this material: regions 1 and 2, N + slot and 2·N + slot, N = frame.counts.w (material-layout.ts).\n  let blocks = frame.counts.w;',
    '  // Placement blocks of this material: N + slot and 2·N + slot of the array\'s 3·N blocks.\n  let blocks = arrayLength(&materials) / 3u;',
  ],
  [
    '  // region 3: 3·N + slot, N = frame.counts.w (material-layout.ts); the clamp is the extension\'s, before the weight.\n  let sp = materials[3u * frame.counts.w + in.ids.x];',
    '  // arrayLength / 2 + slot (material-layout.ts); the clamp is the extension\'s, before the weight.\n  let sp = materials[arrayLength(&materials) / 2u + in.ids.x];',
  ],
];

/**
 * Every combination of the module features placed, extended, morph and specular (with the stretch feature as well
 * when `stretch`, and with fog on each when `fog`), by the name the pipelines create its module under.
 */
function forwardModules(stretch = false, fog = false): Map<string, string> {
  const out = new Map<string, string>();
  for (let f = 0; f < 16; f++) {
    for (const s of stretch ? [0, MODULE_STRETCH] : [0]) {
      const features = (f & MODULE_MORPH || s ? f | s | MODULE_EXTENDED : f) | (fog ? MODULE_FOG : 0);
      const name = forwardModuleName(features);
      out.set(name, undoJitterSlot(undoLocalLightWalk(undoShadowKernel(undoOrthographic(undoCustomEnvironment(undoHalfVector(undoShadowStrength(undoRatioStride(undoMorphWindow(forwardModuleWgsl(features), name), name), name), name), name), name), name), name), name));
    }
  }
  return out;
}

test('module texts: every forward and shadow module hashes as the fixture says', () => {
  assert.equal(forwardModules().size, 12);
  const texts = forwardModules(true);
  assert.equal(texts.size, 20);
  assert.equal(texts.get('forward'), undoJitterSlot(undoLocalLightWalk(undoShadowKernel(undoOrthographic(undoCustomEnvironment(undoHalfVector(undoShadowStrength(forwardWgsl, 'forward'), 'forward'), 'forward'), 'forward'), 'forward'), 'forward'), 'forward'));
  texts.set('shadow.depth', shadowDepthWgsl).set('shadow.depth.morph', undoMorphWindow(shadowDepthMorphWgsl, 'shadow.depth.morph')).set('shadow.tile', shadowTileWgsl);
  texts.set('shadow.depth.stretch', undoRatioStride(shadowDepthStretchWgsl, 'shadow.depth.stretch')).set('shadow.depth.morph.stretch', undoRatioStride(undoMorphWindow(shadowDepthMorphStretchWgsl, 'shadow.depth.morph.stretch'), 'shadow.depth.morph.stretch'));
  assert.deepEqual([...texts.keys()].sort(), Object.keys(FIXTURE).sort());
  for (const [name, text] of texts) assert.equal(sha(text), FIXTURE[name][0], name);
});

test('module texts: the ambient cube changed every forward text in its three lines only, and no shadow or output text', () => {
  const texts = forwardModules(true);
  assert.equal(texts.size, 20);
  for (const [name, text] of texts) {
    const before = undoAmbient(text, name);
    assert.notEqual(before, text, name);
    assert.ok(!before.includes('ambientCube') && !before.includes('frame.time.w'), name);
    assert.equal(sha(before), FIXTURE[name][1], name);
  }
  for (const t of [shadowDepthWgsl, shadowDepthMorphWgsl, shadowTileWgsl, shadowDepthStretchWgsl, shadowDepthMorphStretchWgsl, outputWgsl]) {
    assert.ok(!t.includes('ambientCube'));
  }
});

test('module texts: the feature word changed the placed and specular texts in their region lines only', () => {
  for (const [name, text] of forwardModules()) {
    const [, , before] = FIXTURE[name];
    if (before === undefined) {
      for (const [now] of REGION_LINES) assert.ok(!text.includes(now), name);
      continue;
    }
    let t = undoAmbient(text, name);
    for (const [now, old] of REGION_LINES) t = t.split(now).join(old);
    assert.notEqual(t, text, name);
    assert.equal(sha(t), before, name);
  }
});

/**
 * The fog modules (ARCHITECTURE §17, 2026-12-01): each module text above with FORWARD_FOG_EDITS, created only by a scene
 * built with fog. Fog changed none of the texts above (the first test); test/render/fog.test.ts checks that each
 * fog text, its edits undone, is its text without fog byte for byte. [now, before the ambient cube].
 */
const FOG_FIXTURE: Record<string, readonly [string, string]> = {
  'forward.fog': ['bf122cb4b92ad50a1433b00699f779289033f1ce081d3175a27bd4fd4cc6d954', '60e4208548b5174eac9740df64536a9b679a2b0871b0c501eeb4f5adb36e9a19'],
  'forward.placed.fog': ['c577a37cd0c7380ab0f13770572637345b8a3d7415f6c667f5a629b87525a2fa', '63d3f9acb84d71928a7fc78585128c3379cea23336933dbffd8438cef96d794a'],
  'forward.extended.fog': ['837b4dbcd0362fdbdb09a9953a1f8fa556f0364908ca7c64511a89e1fce7da1c', '791fe0cd69cce634c73dc3343e35abf41a8f6faf058d62614a1f4d0b42dec66a'],
  'forward.placed.extended.fog': ['c1ce19fb5dd20484116ef7657d54e8435729dda61ba7811c783a1cd373110cbc', '7be3c49ea84dc54a31aaef1f77ce61fdf68ed032e9bab8e62b23cf1f59531332'],
  'forward.morph.fog': ['6dfcaf464580a7535d82a24992f5a400749fe50dde8c536d74ad3bc91b5494af', '804da44ae3ec71c157d3f3980d0c7b7036a59a682b34e5e22f52660c42d2d43b'],
  'forward.placed.morph.fog': ['f8e1185e605f2fd4881488d903c717ce512e92ac9e02605b7465a851714c7f16', 'd13b5590dab59761d14fee6f83bde0df0b586492767e35eeb5a0dd92fd48d992'],
  'forward.specular.fog': ['c667d2bffab6463206e2b4eb4fa9c5654f6dbbbd75ccfec5ea9659323ab7579f', '2768eccd8270c328a6ba0cea7d17a805a776f3ce4ea0c8e83d1d736a421dd8cd'],
  'forward.placed.specular.fog': ['8b2e9fee6286212e4955f7ed264e8f7d144a86cad2b9d19ecbb58778de261091', 'd382830a6456ff2195925d41c0b496bd3660b2eddee1da1843b05f01ddb1c9f2'],
  'forward.extended.specular.fog': ['6eac8e22363ae312473e3dcabad3a2f73a80f2a053599ca8dab4d0220c21de69', '811238f4c865f39320375a9001f29d5a265d810bd43d5357aba9350727ed7ce5'],
  'forward.placed.extended.specular.fog': ['aa17e853d95679c4e401d405cb3e3e11537a6830648193e7d19930433c80bc72', 'e4886405ac75f503c4960cc533d5be6a0f3120ec4e5fb7a911d045681703cfb0'],
  'forward.morph.specular.fog': ['36e708eca09f695d110a09fb5a0aacbfc8e20fd48c6b21f1f9e1fcc78dad8f82', 'cc2c1e3b5f2d613d1b5c74c0da22a21ee29c83e4bbe1d8e96977aee1af0f82d7'],
  'forward.placed.morph.specular.fog': ['1b3480fb8cba5d46c43ed73781869ebb459624329f36749c5c9ec94c6125aba6', '4268f94a8e24f26de99d7c8fe748670710dea5e20f33ec3ed34a26abb46c76f7'],
};

test('module texts: every fog module hashes as its fixture says', () => {
  const texts = forwardModules(false, true);
  assert.deepEqual([...texts.keys()].sort(), Object.keys(FOG_FIXTURE).sort());
  for (const [name, text] of texts) {
    assert.equal(sha(text), FOG_FIXTURE[name][0], name);
    assert.equal(sha(undoAmbient(text, name)), FOG_FIXTURE[name][1], name);
  }
});

/**
 * The fog stretch modules (fog and the per-axis instance scale merged, 2026-12-01): a fogged material on a stretch or
 * mirror twin row, created only by a scene built with fog that has stretched content. Fog makes its edits last, on the
 * stretch text, whose appended piece is vertex code only, so each is the fog text of its base with the stretch piece
 * appended; the merge changed none of the texts above.
 */
const FOG_STRETCH_FIXTURE: Record<string, readonly [string, string]> = {
  'forward.stretch.fog': ['b1eeb8963f0ba5abeb6e8e871a0ca91cfbe86deff96a90be4c7b430bf492eaf2', '827dc30eaf05f56124fb7094ce97fd0f1fbd1b7fa00acc5f21ef3ac6d3e9d65f'],
  'forward.placed.stretch.fog': ['0b1dcdaf81c8ca87e8d945f1cff68ce900973ae31aeccfaef8dd0cda1e5856a4', '0fac2d189b67a764fc26dbad056adbb5ad9c2f16fb0583a0409616e548fbc9d3'],
  'forward.morph.stretch.fog': ['7aac20889246ba41592455b9eff87e725c3288073801d621d93df6c115ae15a2', 'bfe23749157aefb91b97c03355ab314b737cac276e509c6510dea693666d5820'],
  'forward.placed.morph.stretch.fog': ['0d1dbb504245213e5c4fa81ac61368dc2620a69709d98ac53a412aabf122d46a', 'b557bc359adddaa06aa91d83271be2c5328705e183aabd08fdda0e72d6b53e7b'],
  'forward.stretch.specular.fog': ['e0853eb95e8cc6610cd67c011d832c9b15fd5d680608ed4e8eb54d6ec57fa216', 'c74123ea49fb11517197daceacda57f9852a066b8b248209c0e8c9cf7a636dfe'],
  'forward.placed.stretch.specular.fog': ['8877b19accf45904d6e524d24f889e421b864c892f9173088a269d7576786d75', 'c1db9458236aaecd561016acd78a065a428f57c97c14a232dd5a0e31be70dcc1'],
  'forward.morph.stretch.specular.fog': ['5c5a6a5eda0dc25b21d06d16d61d1217c73e202e8f3c0c7b0057b05b35428f25', '41a6ed074ecd80fc87264378572b58387099f32548cf7694cae52a654c8856bc'],
  'forward.placed.morph.stretch.specular.fog': ['5b9f86b471bc5d7f0dda021e2d838c509ff93c287b687be278e6148a3a7fab62', '6ae92fd26d40b6155bdd79f96841ba31da010b009cb5e7869c427aba0244eca4'],
};

test('module texts: every fog stretch module is the fog text of its base with the stretch piece, and hashes as its fixture says', () => {
  const texts = forwardModules(true, true);
  for (const name of Object.keys(FOG_FIXTURE)) texts.delete(name);
  assert.deepEqual([...texts.keys()].sort(), Object.keys(FOG_STRETCH_FIXTURE).sort());
  for (let f = 0; f < 16; f++) {
    const features = f | MODULE_EXTENDED | MODULE_STRETCH | MODULE_FOG;
    const base = forwardModuleWgsl((features & ~MODULE_STRETCH));
    assert.equal(forwardModuleWgsl(features), base + forwardStretchPiece((f & MODULE_MORPH) !== 0), forwardModuleName(features));
  }
  for (const [name, text] of texts) {
    assert.equal(sha(text), FOG_STRETCH_FIXTURE[name][0], name);
    assert.equal(sha(undoAmbient(text, name)), FOG_STRETCH_FIXTURE[name][1], name);
  }
});

test('module texts: the animated base placement and the ambient cube edit disjoint lines; both undone give every hash of before', () => {
  // The base placement text (material animation, MODULE_BASE_UV) is each text with one sampling line replaced
  // (FORWARD_BASE_UV_EDITS); the ambient cube's three lines (ambient-lines.ts) are elsewhere, so each undo list stays
  // valid on the other's texts, in either order.
  const [anchor, replacement] = FORWARD_BASE_UV_EDITS[0];
  const fixtures: Record<string, readonly [string, string?, string?]> = { ...FIXTURE, ...FOG_FIXTURE, ...FOG_STRETCH_FIXTURE };
  let checked = 0;
  for (let f = 0; f < 16; f++) {
    for (const s of [0, MODULE_STRETCH]) {
      for (const fog of [0, MODULE_FOG]) {
        const features = (f & MODULE_MORPH || s ? f | s | MODULE_EXTENDED : f) | fog;
        const name = forwardModuleName(features);
        const text = undoJitterSlot(undoLocalLightWalk(undoShadowKernel(undoOrthographic(undoCustomEnvironment(undoHalfVector(undoShadowStrength(undoRatioStride(undoMorphWindow(forwardModuleWgsl(features | MODULE_BASE_UV), name), name), name), name), name), name), name), name), name);
        assert.equal(text.split(replacement).length, 2, name);
        const a = undoAmbient(text.split(replacement).join(anchor), name);
        const b = undoAmbient(text, name).split(replacement).join(anchor);
        assert.equal(a, b, name);
        assert.equal(sha(a), fixtures[name][1], name);
        checked++;
      }
    }
  }
  assert.equal(checked, 64);
});

test('module features: names and texts compose; the default text without any', () => {
  assert.equal(forwardModuleName(0), 'forward');
  assert.equal(forwardModuleName(MODULE_PLACED | MODULE_MORPH | MODULE_SPECULAR), 'forward.placed.morph.specular');
  assert.equal(forwardModuleName(MODULE_MORPH), forwardModuleName(MODULE_MORPH | MODULE_EXTENDED));
  assert.equal(forwardModuleWgsl(MODULE_MORPH), forwardModuleWgsl(MODULE_MORPH | MODULE_EXTENDED));
  assert.equal(forwardModuleWgsl(0), forwardWgsl);
});
