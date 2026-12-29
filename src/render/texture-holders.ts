// Who holds a scene texture besides the materials. A scene edit knows what materials sample (its ledger) and nothing
// else, so each other holder says here what it holds, keyed by the scene's texture list (one array a scene, edited in
// place). A holder that reads that list again as it draws follows a replaced texture; only a release is refused then.
// Loaded with the modules that hold textures, never by a scene without them.

interface TextureHolder {
  readonly texture: number;
  /** What holds it, as a message names it: "particle kind 'spark'". */
  readonly what: string;
  /** True: it draws the replacement. False: it is made for the texture it has. */
  readonly follows: boolean;
}

const holders = new WeakMap<object, Set<TextureHolder>>();

/** Records that `what` holds texture `texture` of `textures`, until the returned call. */
export function holdTexture(textures: object, texture: number, what: string, follows: boolean): () => void {
  let all = holders.get(textures);
  if (all === undefined) holders.set(textures, all = new Set());
  const holder = { texture, what, follows };
  all.add(holder);
  return () => { all.delete(holder); };
}

/** The holder that forbids an edit to release texture `texture`, or with `replacing` to replace it; undefined: none. */
export const holderOf = (textures: object, texture: number, replacing: boolean): string | undefined =>
  [...holders.get(textures) ?? []].find((h) => h.texture === texture && !(replacing && h.follows))?.what;
