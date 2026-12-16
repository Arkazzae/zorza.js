// Where a screen hook (src/render/gl/screen-hooks.ts) is composed into shaders/gl/output.glsl.ts. Each anchor
// occurs once per variant; a change to one of these lines must keep the anchor, or composing fails at scene load.
/** main's first declaration: the hook's input, and a distort hook's uv, are made before it. */
export const GL_OUTPUT_MAIN_ANCHOR: string = '  vec3 hdr;\n';
/** The full-size test before the texel fetch: a distort hook that moves the pixel takes the filtered tap instead. */
export const GL_OUTPUT_FETCH_ANCHOR: string = 'all(equal(post.sceneSize.zw, frame.output_.xy))) {\n';
/** The scene, depth of field and bloom taps at the canvas uv (GL rows: 1 − y). */
export const GL_OUTPUT_SCENE_TAP: string = '    vec2 tc = vec2(v_uv.x, 1.0 - v_uv.y) * post.sceneUv.xy;\n';
export const GL_OUTPUT_DOF_TAP: string = '    vec2 u = vec2(v_uv.x, 1.0 - v_uv.y);\n';
export const GL_OUTPUT_BLOOM_TAP: string = 'textureLod(bloomTex, vec2(v_uv.x, 1.0 - v_uv.y), 0.0)';
/** After the bloom mix, before the debug ramp, vignette and exposure: grade. */
export const GL_OUTPUT_GRADE_ANCHOR: string = '  if (debugRampOn) { hdr = debugRamp(v_uv);';
/** After the LUT, before grain and dither: display. */
export const GL_OUTPUT_DISPLAY_ANCHOR: string = '  vec2 p = vec2(gl_FragCoord.x, (outputTop > 0.0 ? outputTop : frame.output_.y) - gl_FragCoord.y);\n';
/** main itself: the hook's text and its glue go before it. */
export const GL_OUTPUT_ENTRY_ANCHOR: string = '\nvoid main() {\n';
