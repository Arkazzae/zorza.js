// The text of every forward and shadow module the engine can create, hashed against a fixture (ARCHITECTURE §20,
// Performance rules, rule 1): a change that alters a module's text must change this table and say why. The
// default forward text and the shadow texts are the ones every scene compiles; the others are created only by
// scenes with the feature they carry.
//
// The feature word (2026-12-01, §20 Material features) changed the nine texts of placed and specular materials and
// nothing else: their parameter regions are found through the frame uniform's counts.w instead of arrayLength. For
// each, the test puts the two lines of before back and checks the text hashes as it did then.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import forwardWgsl, { forwardModuleName, forwardModuleWgsl, MODULE_EXTENDED, MODULE_FOG, MODULE_MORPH, MODULE_PLACED, MODULE_SPECULAR } from '../../shaders/forward.wgsl.ts';
import { shadowDepthMorphWgsl, shadowDepthWgsl, shadowTileWgsl } from '../../shaders/shadow.wgsl.ts';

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

/** Every combination of module features, by the name the pipelines create its module under. */
function forwardModules(): Map<string, string> {
  const out = new Map<string, string>();
  for (let f = 0; f < 16; f++) {
    const features = f & MODULE_MORPH ? f | MODULE_EXTENDED : f;
    out.set(forwardModuleName(features), forwardModuleWgsl(features));
  }
  return out;
}

test('module texts: every forward and shadow module hashes as the fixture says', () => {
  const texts = forwardModules();
  assert.equal(texts.size, 12);
  assert.equal(texts.get('forward'), forwardWgsl);
  texts.set('shadow.depth', shadowDepthWgsl).set('shadow.depth.morph', shadowDepthMorphWgsl).set('shadow.tile', shadowTileWgsl);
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
 * built with fog. Fog changed none of the fifteen texts above (the first test); test/render/fog.test.ts checks that each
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
  const texts = new Map<string, string>();
  for (let f = 0; f < 16; f++) {
    const features = (f & MODULE_MORPH ? f | MODULE_EXTENDED : f) | MODULE_FOG;
    texts.set(forwardModuleName(features), forwardModuleWgsl(features));
  }
  assert.deepEqual([...texts.keys()].sort(), Object.keys(FOG_FIXTURE).sort());
  for (const [name, text] of texts) assert.equal(sha(text), FOG_FIXTURE[name], name);
});

test('module features: names and texts compose; the default text without any', () => {
  assert.equal(forwardModuleName(0), 'forward');
  assert.equal(forwardModuleName(MODULE_PLACED | MODULE_MORPH | MODULE_SPECULAR), 'forward.placed.morph.specular');
  assert.equal(forwardModuleName(MODULE_MORPH), forwardModuleName(MODULE_MORPH | MODULE_EXTENDED));
  assert.equal(forwardModuleWgsl(MODULE_MORPH), forwardModuleWgsl(MODULE_MORPH | MODULE_EXTENDED));
  assert.equal(forwardModuleWgsl(0), forwardWgsl);
});
