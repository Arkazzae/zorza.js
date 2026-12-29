// Who holds a scene texture besides the materials. A scene edit knows what materials sample (its ledger) and nothing
// else, so each other holder says here what it holds, on the scene's texture list (one array a scene, edited in place).
// A holder that reads that list again as it draws follows a replaced texture; only a release is refused then.
// Types only: a module of code here would be one more file that every 3D start loads.

export interface TextureHolder {
  readonly texture: number;
  /** What holds it, as a message names it: "particle kind 'spark'". */
  readonly what: string;
  /** True: it draws the replacement. False: it is made for the texture it has. */
  readonly follows: boolean;
}

/** A scene's texture list with what holds its textures. */
export interface HeldTextures {
  holders?: TextureHolder[];
}
