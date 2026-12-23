// The limits of the selected-object outline (createOutline) and the layout of its styles, shared by the selection
// (scene/outline-selection.ts) and the passes. No import: the selection must reach no engine module at run time.

export const MAX_OUTLINE_SETS = 8;
export const MAX_OUTLINE_WIDTH = 16;
/** The two dynamic sets a mask draws from. */
export const SOURCE_LIVE = 0, SOURCE_STATIC = 1;
/** Floats of `OutlineModel.style`: a colour (display sRGB, straight alpha) a set, then width and hidden opacity a set. */
export const STYLE_FLOATS = MAX_OUTLINE_SETS * 8;
export const STYLE_WIDTH = MAX_OUTLINE_SETS * 4;
