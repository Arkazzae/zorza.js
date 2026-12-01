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
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import forwardWgsl, {
  forwardModuleName, forwardModuleWgsl, MODULE_EXTENDED, MODULE_FOG, MODULE_MORPH, MODULE_PLACED, MODULE_SPECULAR, MODULE_STRETCH,
} from '../../shaders/forward.wgsl.ts';
import {
  shadowDepthMorphStretchWgsl, shadowDepthMorphWgsl, shadowDepthStretchWgsl, shadowDepthWgsl, shadowTileWgsl,
} from '../../shaders/shadow.wgsl.ts';
import { forwardStretchPiece } from '../../shaders/stretch.wgsl.ts';

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

/** Every module by its cache name: [hash now, hash before the feature word where it differs]. */
const FIXTURE: Record<string, readonly [string, string?]> = {
  'forward': ['6d78fbcbc8b3e46ebf9897fda2cafffd873d8cae21e4321adafefa9dda2757e1'],
  'forward.placed': ['a71086a6bdf88cb061aa7a74fdd11188452b7589171ccf6619516a9bd850190a', 'c0c80221ac4d1c5a8a21724a08e1581e22cd4e85358ceb01421af0fce4fce344'],
  'forward.extended': ['bf83ae5359130d7bdc9a1c32738bbab6ef619db4d80d8889f70126310b1a3857'],
  'forward.placed.extended': ['2cceeab447355b0922d98b95ef9c9dbb6c86c4d9fa3b16771ad71458e576e9d5', 'ffdc5ec92de9314c382c7577dd6839c0b7ad61c313d28b518aecde5dc7066e8a'],
  'forward.morph': ['c3f00f0ef6a4c4b686d350d6d30663aadcca7a1ca18bfe58bf6f8e5dc492dc6f'],
  'forward.placed.morph': ['6cd557935366ecb194ecf4c2786cae7908da3fb2e1061c0ecf088555b0cd77e7', '915b4a1c4466458913d43893fdb0e721417570e8656621890e14e66c771508a6'],
  'forward.specular': ['903f94b0068fe476e167df5269fc47cf6cf16660fc6d941354fa7c6200fc945b', 'f892a2f339f2786561f8365e1cea57d0fe1ef1b87d29c2cd524f79bc0042d9b1'],
  'forward.placed.specular': ['8fc925ab49bfd3999758f2527fecef03172169a3db505a4ea9b148525aa8183e', '725c4803a25dbe54733327d8e29af5a6ac024897450f67f6bd90e44350bf0b1f'],
  'forward.extended.specular': ['d09b86c6243ab16eacf7906302b1dda1995b6efbc04436f1152342591d68bd01', '60f2abb399b66dced7e29ac2bef6e4a71816f0d850acf3468ec15bbc59e9915a'],
  'forward.placed.extended.specular': ['21deb1e9faf7be0e14be7c9691179a6b2ece8ab392e4fa648a4f504784838de7', '1a6fe4abd2a2bb9452adb3639d410ea86268f5c5791034333607179946936d52'],
  'forward.morph.specular': ['056016609939bef03248e62a0ed27a1bcb638663a941107323ff1a65cfc94656', 'f14fa1f2d5da61ace11658a785002a641eaa90abfef5f0230f4fb16be8c1716d'],
  'forward.placed.morph.specular': ['455c77e66685e08234ef9b4933801e10ab8b22de335d935881ff3754920bf2dd', '3fdf2809cb6dc17065df25e608b09bea160b8324ce741329c951e22b13c28327'],
  'shadow.depth': ['a95cbedd666849e8155bbdd9a6053fa6d03b8d421bb352bec40403e0476f4940'],
  'shadow.depth.morph': ['6bb4ec3a532922dadf820b95aac467914f16378327d669fcb384513801a28611'],
  'shadow.tile': ['54aa476499c55befd0a98c3ac94eb770b6f58b5b69c324649482c61ba60372df'],
  // The stretch modules (per-axis instance scale), new with it.
  'forward.stretch': ['b237eb31be6b2fe5313113b4a41e547ce65d7c421d1e2ae8372425b873852efe'],
  'forward.placed.stretch': ['7d39a35ed7a29c21a7f08121065607c7ddea98a27da92f36e5e8fe5330ef6a14'],
  'forward.morph.stretch': ['85bfd6befa96b736981ff8a21ab92e844415a407fc175afa0140f6d5aa58b890'],
  'forward.placed.morph.stretch': ['ca6cb189144a76b7c89f4826aa1b5e2d4fb34162dc36a2d965cfb4288d72e54f'],
  'forward.stretch.specular': ['0396e32c1d8282e980e49bd75a9c8e3d02bcd15c9c2dd7abe907153745d83999'],
  'forward.placed.stretch.specular': ['f82dae0e34cdd70050280d5f2ba36eeea06b9af3adc3ecec2c861da267a4a718'],
  'forward.morph.stretch.specular': ['6cecc5fba0a7444d1edb4e362a39793e6a7aedd2d0eb442ec35fd9c9621daec0'],
  'forward.placed.morph.stretch.specular': ['dacad9b0f244bded106934312d6be9694105b710d272b1347469941809ce0307'],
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
      out.set(forwardModuleName(features), forwardModuleWgsl(features));
    }
  }
  return out;
}

test('module texts: every forward and shadow module hashes as the fixture says', () => {
  assert.equal(forwardModules().size, 12);
  const texts = forwardModules(true);
  assert.equal(texts.size, 20);
  assert.equal(texts.get('forward'), forwardWgsl);
  texts.set('shadow.depth', shadowDepthWgsl).set('shadow.depth.morph', shadowDepthMorphWgsl).set('shadow.tile', shadowTileWgsl);
  texts.set('shadow.depth.stretch', shadowDepthStretchWgsl).set('shadow.depth.morph.stretch', shadowDepthMorphStretchWgsl);
  assert.deepEqual([...texts.keys()].sort(), Object.keys(FIXTURE).sort());
  for (const [name, text] of texts) assert.equal(sha(text), FIXTURE[name][0], name);
});

test('module texts: the feature word changed the placed and specular texts in their region lines only', () => {
  for (const [name, text] of forwardModules()) {
    const [, before] = FIXTURE[name];
    if (before === undefined) {
      for (const [now] of REGION_LINES) assert.ok(!text.includes(now), name);
      continue;
    }
    let t = text;
    for (const [now, old] of REGION_LINES) t = t.split(now).join(old);
    assert.notEqual(t, text, name);
    assert.equal(sha(t), before, name);
  }
});

/**
 * The fog modules (ARCHITECTURE §17, 2026-12-01): each module text above with FORWARD_FOG_EDITS, created only by a scene
 * built with fog. Fog changed none of the texts above (the first test); test/render/fog.test.ts checks that each
 * fog text, its edits undone, is its text without fog byte for byte.
 */
const FOG_FIXTURE: Record<string, string> = {
  'forward.fog': 'c2886b19654c5cc7cab605203ebbc4007637fd411bfb7651d297690645de1c01',
  'forward.placed.fog': 'ff07874659a9a4f66150a3a5175d864f3b93143a286381c6ac2d2516ad49dd14',
  'forward.extended.fog': '28535de569a7f2f0455d0b539a7d53470367ea0c5db8d66ff4ef04068de418bf',
  'forward.placed.extended.fog': 'bdad57b9e12e7ba85bf18af702843c424742d0b893b23ae17631bdb455cfeb1c',
  'forward.morph.fog': '425c6439804a563b3bbf108068785b72d7071371971d3c66baf2555b50cc3448',
  'forward.placed.morph.fog': 'e51ad080666da14d52bba9f0967d627a96f7923b3513de518dba94aefe9c817b',
  'forward.specular.fog': '9da3693acad819f8dcd731d93d857d60c9f2775f99b573fed379399c1735808c',
  'forward.placed.specular.fog': 'f1b8a4efea6d60638783148b4a0ab09f8f538a0887273756a129ac0460ce9ce9',
  'forward.extended.specular.fog': 'f1178f334a89fc795728c87f5675093b63601e98d7338b2e95ae1f06ccd414c1',
  'forward.placed.extended.specular.fog': 'bcae72c1753db248a6597b90ac7c10306fa5dca6f47c8ab0cf4e66cf82622de6',
  'forward.morph.specular.fog': 'a2527a0d247ccf14ffe081332286ab67b3bbcae692d2a153f7945464ecc3d927',
  'forward.placed.morph.specular.fog': '75e622043cb58943426ff041dd7f970cedf4045a94eefd68576fb669f6f3f271',
};

test('module texts: every fog module hashes as its fixture says', () => {
  const texts = forwardModules(false, true);
  assert.deepEqual([...texts.keys()].sort(), Object.keys(FOG_FIXTURE).sort());
  for (const [name, text] of texts) assert.equal(sha(text), FOG_FIXTURE[name], name);
});

/**
 * The fog stretch modules (fog and the per-axis instance scale merged, 2026-12-01): a fogged material on a stretch or
 * mirror twin row, created only by a scene built with fog that has stretched content. Fog makes its edits last, on the
 * stretch text, whose appended piece is vertex code only, so each is the fog text of its base with the stretch piece
 * appended; the merge changed none of the texts above.
 */
const FOG_STRETCH_FIXTURE: Record<string, string> = {
  'forward.stretch.fog': '812bd29c9d897af9dcce304ab84821f2e57554a7a3f589ef3df7e7444166dfcf',
  'forward.placed.stretch.fog': 'c43bd7f0e449009bd9b6b0374e351fbe59ae079235ec1f8ba58903fb2cf7bc72',
  'forward.morph.stretch.fog': '12142555e0c02e91cb902e0d30cebeb54bd66806babc51744029a43383336ad3',
  'forward.placed.morph.stretch.fog': 'de2b17779de30ce1848262c47ff7dc544e185e802299d7da97717e361e343ec8',
  'forward.stretch.specular.fog': '133c494684e51b56de9215a4772a7188dc653b1242a0229ff40cfb0fec2088ff',
  'forward.placed.stretch.specular.fog': '6965b485afa2300f30de48a70677afe3e6676e28bced6d2dcc4b1c57b044ba2d',
  'forward.morph.stretch.specular.fog': 'f421ca94b5eb66953cd38894b4e851e471868f4b836158121745afbdc3351712',
  'forward.placed.morph.stretch.specular.fog': 'fd52495511cc33ef4b67466f3b1e9762f04734f102aae8b88e67f01ebdc727ce',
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
  for (const [name, text] of texts) assert.equal(sha(text), FOG_STRETCH_FIXTURE[name], name);
});

test('module features: names and texts compose; the default text without any', () => {
  assert.equal(forwardModuleName(0), 'forward');
  assert.equal(forwardModuleName(MODULE_PLACED | MODULE_MORPH | MODULE_SPECULAR), 'forward.placed.morph.specular');
  assert.equal(forwardModuleName(MODULE_MORPH), forwardModuleName(MODULE_MORPH | MODULE_EXTENDED));
  assert.equal(forwardModuleWgsl(MODULE_MORPH), forwardModuleWgsl(MODULE_MORPH | MODULE_EXTENDED));
  assert.equal(forwardModuleWgsl(0), forwardWgsl);
});
