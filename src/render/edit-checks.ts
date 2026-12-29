// What createScene checks of each description, for the ones a scene edit stages (RFC 22): a bad description throws
// at the call that stages it, with createScene's message, and nothing of the edit changes. The scene editor
// (src/scene/edits.ts SceneEditorOptions.checks) calls these after its own checks of indices, ownership and groups.
// What depends on the device (a texture's size against the tier, a block format the device lacks) is the backend's
// prepare to refuse.

import { fillSharedTextures } from './hook-streams.ts';
import { checkVisibilityBits } from '../scene-contract/views.ts';
import { fail } from '../core/assert.ts';
import { resolveMaterial, resolveTexture } from './content-defaults.ts';
import type { MaterialDesc, MeshDesc, StaticInstanceDesc, TextureDesc } from '../scene-contract/content-types.ts';
import { COAT } from './coat.ts';
import { drawnMaterials, LOBES } from './lobes.ts';
import { statesInUse, useLobes } from './material-family.ts';
import { checkStates } from './material-states.ts';
import type { EditHooks } from './backend.ts';
import { MATERIAL_FLOATS } from './material-layout.ts';
import { coatCode, declaresCoat, declaresOptional, declaresStates, materialFeatures } from './materials.ts';
import { checkHookTextures, hookId, validateMaterial, writeHookParams } from './material-options.ts';
import { formatFor, textureSourceKind } from './texture-decode.ts';
import { validateMesh } from './meshes.ts';
import { checkStaticScale } from './stretch-plan.ts';
import { namesShader } from './hook-core.ts';
import { checkHookFields, settleSecondUv } from './hook-streams.ts';
import { checkTypedMaterial } from './typed-textures.ts';
import { LAMP_AREA } from '../lights/lamp-bits.ts';
import { LIGHT_FLOATS, L_INFO, type LightList } from './lights.ts';

/** Fails unless `a` holds `n` finite numbers. */
function finite(a: ArrayLike<number>, n: number, where: string): void {
  if (a === null || typeof a !== 'object' || !(a.length >= n)) fail(`${where} needs ${n} numbers`);
  for (let k = 0; k < n; k++) if (!Number.isFinite(a[k])) fail(`${where} has a non-finite number`);
}

/** A scene created without hooks: a material naming one is refused. */
const NO_HOOKS: EditHooks = { byName: new Map(), fog: null, glassFallback: false, fields: null };

/** Whether a light of the list is an area light: the type in a shaped light's header (src/lights/shapes.ts). */
function areaLit({ descs, u32, f32, count }: LightList): boolean {
  for (let i = 0; i < count; i++) {
    const at = u32[i * LIGHT_FLOATS + L_INFO] >>> 8;
    if (descs[i] !== null && at !== 0 && f32[at * 4 + 3] === LAMP_AREA) return true;
  }
  return false;
}

/**
 * The checks, shaped as the scene editor takes them (src/scene/edit-ledger.ts EditDescChecks). `scene`: what it was built
 * with, which a hooked material an edit adds is checked against as createScene checks its own, and its lights.
 */
export const editDescChecks = ({ editHooks: hooks = NO_HOOKS, lights }: { readonly editHooks?: EditHooks; readonly lights?: LightList } = {}) => ({
  mesh(desc: MeshDesc, index: number, materialCount: number): void {
    validateMesh(desc, index, materialCount);
  },
  texture(desc: TextureDesc, index: number): void {
    // A camera view's target (TextureDesc.target) is drawn into by views, which editable scenes do not take yet.
    if (desc !== null && typeof desc === 'object' && (desc as { target?: unknown }).target !== undefined) {
      fail(`texture ${index}: a texture an edit adds or replaces cannot be a view target (TextureDesc.target) yet`);
    }
    // A typed texture is made with its scene only (zorzajs/texels).
    if (desc !== null && typeof desc === 'object' && desc.texels !== undefined) {
      fail(`texture ${index}: a texture an edit adds or replaces cannot be a typed one (TextureDesc.texels) yet`);
    }
    const t = resolveTexture(desc, index);
    // Block-compressed levels, their format against the usage and the device's support for it are checked when the
    // edit is prepared, with the block-format code, which only an edit that adds such a texture loads.
    textureSourceKind(t);
    formatFor(t);
  },
  share: (desc: MaterialDesc): MaterialDesc => fillSharedTextures(hooks.byName, desc),
  drawn: drawnMaterials,
  settle: settleSecondUv,
  material(desc: MaterialDesc, index: number, textureCount: number, textureAt: (t: number) => TextureDesc | undefined): void {
    // A rung-2 definition (material-shaders.ts) is a whole program with a blend and a cull of its own: not yet.
    if (namesShader(desc)) fail(`material ${index} (${desc.name}): a material an edit adds cannot name a shader definition yet`);
    // Staging is synchronous, so a coat's code (coat.ts) comes with the editor, and the edit's build reads it too.
    if (declaresCoat(desc)) coatCode.m ??= COAT;
    if (declaresOptional(desc)) {
      useLobes(LOBES);
      // Until the edit's prepare has loaded the states' family (openGpuStates, openGlStates), validateMaterial does not
      // reach their checks, and staging is synchronous.
      if (declaresStates(desc) && !statesInUse()) checkStates(desc, `material ${index} (${desc.name})`, textureCount);
    }
    const m = resolveMaterial(desc, index);
    validateMaterial(m, index, textureCount);
    // What createScene refuses beside an area light (src/lights/area.ts), an edit does too.
    if (lights !== undefined && (desc.sheen ?? desc.anisotropy ?? desc.iridescence ?? desc.diffuseRoughness) && areaLit(lights)) {
      fail(`area light: material '${desc.name}' has sheen, anisotropy, iridescence or diffuse roughness, which an area light does not shade; leave one of the two out`);
    }
    // A portable hook is one of those the scene registered when it was built (SceneOptions.hooks): its name, what it
    // cannot be combined with, its parameters, textures and instance fields. What the device has room for (the hook's
    // textures beside the engine's) and the mesh it is drawn on are the prepare's to check.
    if (hookId(m, index, materialFeatures(m, hooks.fog, hooks.glassFallback), hooks.byName) === 0) return;
    const def = hooks.byName.get(m.hook!)!;
    writeHookParams(m, index, def, new Float32Array(MATERIAL_FLOATS), 0);
    checkHookTextures(m, index, def, textureCount);
    checkTypedMaterial(textureAt, m, index, def);
    checkHookFields(def, hooks.fields);
  },
  static(desc: StaticInstanceDesc, index: number): void {
    if (desc.position !== undefined) finite(desc.position, 3, `static ${index}: position`);
    if (desc.visibility !== undefined) checkVisibilityBits(desc.visibility, `static ${index}`);
    if (desc.rotation !== undefined) finite(desc.rotation, 4, `static ${index}: rotation`);
    if (desc.scale !== undefined) checkStaticScale(desc.scale, index);
  },
});
