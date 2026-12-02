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

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/**
 * Every module by its cache name: [hash now, hash before the ambient cube (forward texts), hash before the feature word
 * where it differs].
 */
const FIXTURE: Record<string, readonly [string, string?, string?]> = {
  'forward': ['1c6afa0959db38169294de439a6037812afdf84090a4bb255c0e127e156b2d2f', '6d78fbcbc8b3e46ebf9897fda2cafffd873d8cae21e4321adafefa9dda2757e1'],
  'forward.placed': ['907118059d267b4318c9f2a0343004b7a988f156b44481132c80a055af92c721', 'a71086a6bdf88cb061aa7a74fdd11188452b7589171ccf6619516a9bd850190a', 'c0c80221ac4d1c5a8a21724a08e1581e22cd4e85358ceb01421af0fce4fce344'],
  'forward.extended': ['ff06660da929c0de271421bb820404a250721a4d58510a4c25dd1b9c5f4a89cb', 'bf83ae5359130d7bdc9a1c32738bbab6ef619db4d80d8889f70126310b1a3857'],
  'forward.placed.extended': ['7908a847077248e8f903dc9565f353be1d05afd7e182854472e5557e412adb2a', '2cceeab447355b0922d98b95ef9c9dbb6c86c4d9fa3b16771ad71458e576e9d5', 'ffdc5ec92de9314c382c7577dd6839c0b7ad61c313d28b518aecde5dc7066e8a'],
  'forward.morph': ['9a1fea8d0f9a4baf0e2efdedd024dc6e0488fedfd038da5b98488284ac944e91', 'c3f00f0ef6a4c4b686d350d6d30663aadcca7a1ca18bfe58bf6f8e5dc492dc6f'],
  'forward.placed.morph': ['aa2335d7328876d64ba9b500988b4e016e7c86f29a7805f58c42ec98d52e3d5b', '6cd557935366ecb194ecf4c2786cae7908da3fb2e1061c0ecf088555b0cd77e7', '915b4a1c4466458913d43893fdb0e721417570e8656621890e14e66c771508a6'],
  'forward.specular': ['529a14af5c2bc8a634a6c4dd3b813014c629afa1a90c085a52709cd00a4437ec', '903f94b0068fe476e167df5269fc47cf6cf16660fc6d941354fa7c6200fc945b', 'f892a2f339f2786561f8365e1cea57d0fe1ef1b87d29c2cd524f79bc0042d9b1'],
  'forward.placed.specular': ['519fa7eaadc65cf12f6767599c5f28f7b8e0193d46b34fb8535300a893058846', '8fc925ab49bfd3999758f2527fecef03172169a3db505a4ea9b148525aa8183e', '725c4803a25dbe54733327d8e29af5a6ac024897450f67f6bd90e44350bf0b1f'],
  'forward.extended.specular': ['b3e307750a01273f8d320923aab1e81a06a65bbaff29380cbe1fc96ae277f11c', 'd09b86c6243ab16eacf7906302b1dda1995b6efbc04436f1152342591d68bd01', '60f2abb399b66dced7e29ac2bef6e4a71816f0d850acf3468ec15bbc59e9915a'],
  'forward.placed.extended.specular': ['0a6d0251e1254f920d0355843bd63bb78f25b8d43895b7a66a224093f96fa1f8', '21deb1e9faf7be0e14be7c9691179a6b2ece8ab392e4fa648a4f504784838de7', '1a6fe4abd2a2bb9452adb3639d410ea86268f5c5791034333607179946936d52'],
  'forward.morph.specular': ['533fa628fed7dbf726c64f26f4fd4c652f0615bae30b1cd366933e5a91859332', '056016609939bef03248e62a0ed27a1bcb638663a941107323ff1a65cfc94656', 'f14fa1f2d5da61ace11658a785002a641eaa90abfef5f0230f4fb16be8c1716d'],
  'forward.placed.morph.specular': ['3f287afbceaca501ded3260c481b20e64c5bb25aa14a6ed46da24b4ec86f8de2', '455c77e66685e08234ef9b4933801e10ab8b22de335d935881ff3754920bf2dd', '3fdf2809cb6dc17065df25e608b09bea160b8324ce741329c951e22b13c28327'],
  'shadow.depth': ['a95cbedd666849e8155bbdd9a6053fa6d03b8d421bb352bec40403e0476f4940'],
  'shadow.depth.morph': ['6bb4ec3a532922dadf820b95aac467914f16378327d669fcb384513801a28611'],
  'shadow.tile': ['54aa476499c55befd0a98c3ac94eb770b6f58b5b69c324649482c61ba60372df'],
  // The stretch modules (per-axis instance scale), new with it.
  'forward.stretch': ['f62d2097714dca05d98f937da9d38b6f750f53afdc4391f61587f2d2d6d78861', 'b237eb31be6b2fe5313113b4a41e547ce65d7c421d1e2ae8372425b873852efe'],
  'forward.placed.stretch': ['d14932bad52db90f0abe2e09bc9b2bd93470767f8a961d97c866cdf40fe0afa7', '7d39a35ed7a29c21a7f08121065607c7ddea98a27da92f36e5e8fe5330ef6a14'],
  'forward.morph.stretch': ['125eef42b2350bb12fb77f7bcc7ec8c70b8a2fa19c04d828c213881e514a452b', '85bfd6befa96b736981ff8a21ab92e844415a407fc175afa0140f6d5aa58b890'],
  'forward.placed.morph.stretch': ['0c4f6677a5e44783dd17c30c24c33fa924de6988a6ee4022adae500a45d330cd', 'ca6cb189144a76b7c89f4826aa1b5e2d4fb34162dc36a2d965cfb4288d72e54f'],
  'forward.stretch.specular': ['17839aa050524efea159f7454bc808d9eb3f8f1b3181f464a6f4f6da4454d3de', '0396e32c1d8282e980e49bd75a9c8e3d02bcd15c9c2dd7abe907153745d83999'],
  'forward.placed.stretch.specular': ['b0bce50e2be1b3f00111368b593a9c52c188cc68e9f5219d9303719bb8aaab8e', 'f82dae0e34cdd70050280d5f2ba36eeea06b9af3adc3ecec2c861da267a4a718'],
  'forward.morph.stretch.specular': ['e63aaf0fe6d2c7dd91819732be50ed301c4cfb8208b611aa821ae4abd27da261', '6cecc5fba0a7444d1edb4e362a39793e6a7aedd2d0eb442ec35fd9c9621daec0'],
  'forward.placed.morph.stretch.specular': ['2033513b79f13eb39569a4604506880a086513a8dad0242769f5bbc6acec10b0', 'dacad9b0f244bded106934312d6be9694105b710d272b1347469941809ce0307'],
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
      out.set(name, undoCustomEnvironment(forwardModuleWgsl(features), name));
    }
  }
  return out;
}

test('module texts: every forward and shadow module hashes as the fixture says', () => {
  assert.equal(forwardModules().size, 12);
  const texts = forwardModules(true);
  assert.equal(texts.size, 20);
  assert.equal(texts.get('forward'), undoCustomEnvironment(forwardWgsl, 'forward'));
  texts.set('shadow.depth', shadowDepthWgsl).set('shadow.depth.morph', shadowDepthMorphWgsl).set('shadow.tile', shadowTileWgsl);
  texts.set('shadow.depth.stretch', shadowDepthStretchWgsl).set('shadow.depth.morph.stretch', shadowDepthMorphStretchWgsl);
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
  'forward.fog': ['a42124e7b455a9fcd5a4f050917a214eefb311e604f1b8de80a1560adce3e088', 'c2886b19654c5cc7cab605203ebbc4007637fd411bfb7651d297690645de1c01'],
  'forward.placed.fog': ['3e362bca18d3619af58919c84cce93cc2e4754bde5d9b1a9fdd3fab3b96e848a', 'ff07874659a9a4f66150a3a5175d864f3b93143a286381c6ac2d2516ad49dd14'],
  'forward.extended.fog': ['10a468c709944843cb0e36ba8a8873a469377a37876379f6016d681386f3c1ae', '28535de569a7f2f0455d0b539a7d53470367ea0c5db8d66ff4ef04068de418bf'],
  'forward.placed.extended.fog': ['b2322eddd385be78135442c99e9db48feed8de6649a61578f09e8e754424abd4', 'bdad57b9e12e7ba85bf18af702843c424742d0b893b23ae17631bdb455cfeb1c'],
  'forward.morph.fog': ['307f5405823fff818802ba97b50e430cbe683aff831281acc0ffec072cc8131c', '425c6439804a563b3bbf108068785b72d7071371971d3c66baf2555b50cc3448'],
  'forward.placed.morph.fog': ['2a4687ad7fb47ebd40a58c918135d22a8c2012ae4d1ecd3d0cfe7f86c5ba5332', 'e51ad080666da14d52bba9f0967d627a96f7923b3513de518dba94aefe9c817b'],
  'forward.specular.fog': ['abbb6e8064f213bae14b940ecac9b235a3fd432bdf06320f62291f5150dc1a6d', '9da3693acad819f8dcd731d93d857d60c9f2775f99b573fed379399c1735808c'],
  'forward.placed.specular.fog': ['22a5a8a4a753fd50004ad5b60617770a40b606091f0e672fa63575a7592cf3a1', 'f1b8a4efea6d60638783148b4a0ab09f8f538a0887273756a129ac0460ce9ce9'],
  'forward.extended.specular.fog': ['4a2271ed464c231467080fdbb7c5eb6f0f16c158fbafcb1f438ebdeecd3f4a64', 'f1178f334a89fc795728c87f5675093b63601e98d7338b2e95ae1f06ccd414c1'],
  'forward.placed.extended.specular.fog': ['4a5873b53d6fcd736b93e9fcd0631abf488fea57244279400f372968e0de52c7', 'bcae72c1753db248a6597b90ac7c10306fa5dca6f47c8ab0cf4e66cf82622de6'],
  'forward.morph.specular.fog': ['bfe56352371c99bf9bd892b87bd1896cadab7366f333bf96a925ed61b25e32c6', 'a2527a0d247ccf14ffe081332286ab67b3bbcae692d2a153f7945464ecc3d927'],
  'forward.placed.morph.specular.fog': ['4f54fc66278905557924f1079bd18752544dded1c4502ab5507dd319154382e6', '75e622043cb58943426ff041dd7f970cedf4045a94eefd68576fb669f6f3f271'],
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
  'forward.stretch.fog': ['08ba0989c1b6595dd2135cdba787c6ef7cda52cbdb9e945b14c92b3eb0bd5269', '812bd29c9d897af9dcce304ab84821f2e57554a7a3f589ef3df7e7444166dfcf'],
  'forward.placed.stretch.fog': ['1fd9fb3ad7611d3f23c2aab62ebf71400444d87de1eb9cfccce32c55bca892c0', 'c43bd7f0e449009bd9b6b0374e351fbe59ae079235ec1f8ba58903fb2cf7bc72'],
  'forward.morph.stretch.fog': ['e97f9654050c2108cde49ab6465a076b3f3808e4451ea9d01feab511e880a34a', '12142555e0c02e91cb902e0d30cebeb54bd66806babc51744029a43383336ad3'],
  'forward.placed.morph.stretch.fog': ['60b67bae08e9d6661f5904ab1bb29755010c8fb9baab4e64557fb9cdb736f735', 'de2b17779de30ce1848262c47ff7dc544e185e802299d7da97717e361e343ec8'],
  'forward.stretch.specular.fog': ['2f691f6deb968a0d673032f533e37a998f4a7a2b62e7169811e2c5ef24d95ec8', '133c494684e51b56de9215a4772a7188dc653b1242a0229ff40cfb0fec2088ff'],
  'forward.placed.stretch.specular.fog': ['022dbf28b705e248df6d856518904d68a859098806b48095344e82d9ab454788', '6965b485afa2300f30de48a70677afe3e6676e28bced6d2dcc4b1c57b044ba2d'],
  'forward.morph.stretch.specular.fog': ['5a7d2fa03bb916600a5adeac9f64396906363abee7a171529cd0669c9c28fc73', 'f421ca94b5eb66953cd38894b4e851e471868f4b836158121745afbdc3351712'],
  'forward.placed.morph.stretch.specular.fog': ['3f0a5e6e1dad7f0a7a6a27c43808e5f1f7f7ad1d26a28f84abd3abb0e282e64f', 'fd52495511cc33ef4b67466f3b1e9762f04734f102aae8b88e67f01ebdc727ce'],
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
        const text = undoCustomEnvironment(forwardModuleWgsl(features | MODULE_BASE_UV), name);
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
