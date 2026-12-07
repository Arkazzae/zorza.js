// What the orthographic projection (2026-12-07, src/scene/camera.ts) changed in the forward module texts, as
// [now, before]: the view block (shaders/view.wgsl.ts: eyeDepth and viewDirection) after group 0's bindings,
// the lines that read view depth as near / z or the view direction from the camera position, and the start of
// the first shadow cascade read from cascadeInfo.z (0 under perspective, as the line had it). Undoing them
// gives each text of before byte for byte, which test/render/shader-hashes.test.ts and additive.test.ts check
// against their fixtures; nothing else in any text changed. Under perspective the two functions compute what
// the lines did (test/render/fog.test.ts and test/scene/camera.test.ts).

import { createHash } from 'node:crypto';
import { VIEW_WGSL } from '../../shaders/view.wgsl.ts';

/** The view block's hash: a change to it is a change to every forward text and must change this too. */
const VIEW_BLOCK_SHA = '64e7923c96a1884521fab02fca0592ff97f56d216ddfca61406a5d428cbdb502';

/** Lines in every forward text. */
const REQUIRED: readonly (readonly [string, string])[] = [
  ['\n' + VIEW_WGSL + '\n', '\n\n'],
  ['// slice from the view depth (eyeDepth: near / z under perspective).', '// slice from the view depth (near / z with the infinite reverse-Z projection).'],
  ['  let depth = eyeDepth(clip.z);', '  let depth = frame.camera.w / clip.z;'],
  ['  let V = viewDirection(P);', '  let V = normalize(frame.camera.xyz - P);'],
  ['cascadeShadow(light.info.z - 1u, P, s.ng, L, eyeDepth(in.clip.z))', 'cascadeShadow(light.info.z - 1u, P, s.ng, L, frame.camera.w / in.clip.z)'],
  ['// cascade cross-faded into the next, the last cascade fading out to lit. The\n// first cascade starts at cascadeInfo.z (0 under perspective).\n',
    '// cascade cross-faded into the next, the last cascade fading out to lit.\n'],
  ['  var start = frame.cascadeInfo.z;\n', '  var start = 0.0;\n'],
];

/** Lines only in the texts that carry them: display-referred glass and fog. */
const OPTIONAL: readonly (readonly [string, string])[] = [
  ['  let V = viewDirection(in.world);', '  let V = normalize(frame.camera.xyz - in.world);'],
  ['  let x = frame.fog.w * eyeDepth(max(clip.z, 1e-30));', '  let x = frame.fog.w * (frame.camera.w / max(clip.z, 1e-30));'],
];

/** The text before the orthographic projection; throws unless each changed line occurs as expected (`name` in the message). */
export function undoOrthographic(text: string, name: string): string {
  if (createHash('sha256').update(VIEW_WGSL).digest('hex') !== VIEW_BLOCK_SHA) throw new Error('the view block changed');
  let t = text;
  for (const [now, before] of REQUIRED) {
    const parts = t.split(now);
    if (parts.length !== 2) throw new Error(`${name}: ${parts.length - 1} occurrences of an orthographic line`);
    t = parts.join(before);
  }
  for (const [now, before] of OPTIONAL) {
    const parts = t.split(now);
    if (parts.length > 2) throw new Error(`${name}: ${parts.length - 1} occurrences of an orthographic line`);
    t = parts.join(before);
  }
  if (t.includes('eyeDepth') || t.includes('viewDirection')) throw new Error(`${name}: a view function call left after the undo`);
  return t;
}
