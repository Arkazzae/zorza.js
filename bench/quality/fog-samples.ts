// Run the installed reference engine's shader chunks on a chart of linear RGB
// inputs. Transform feedback reads float display values before framebuffer clamping.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHROME } from '../../tools/chrome.ts';

export const OPERATORS = ['ACESFilmic', 'Neutral', 'AgX', 'Linear', 'None'] as const;
export type Chart = { exposure: number; colors: number[][]; display: number[][][] };

// Serialised into the temporary measurement page. All inputs are local.
function draw(vertexSource: string, exposure: number, inputs: number[][], modes: number): number[][][] {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) throw new Error('WebGL 2 unavailable');
  const program = gl.createProgram()!;
  for (const [type, source] of [[gl.VERTEX_SHADER, vertexSource], [gl.FRAGMENT_SHADER, '#version 300 es\nprecision highp float; out vec4 pixel; void main(){ pixel=vec4(0.0); }']] as const) {
    const shader = gl.createShader(type)!;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader)!);
    gl.attachShader(program, shader);
  }
  gl.transformFeedbackVaryings(program, ['displayRGB'], gl.INTERLEAVED_ATTRIBS);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program)!);
  gl.useProgram(program);
  gl.uniform1f(gl.getUniformLocation(program, 'toneMappingExposure'), exposure);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, Float32Array.from(inputs.flat()), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
  const buffer = gl.createBuffer();
  gl.bindBuffer(gl.TRANSFORM_FEEDBACK_BUFFER, buffer);
  const rgb = new Float32Array(3 * inputs.length);
  gl.bufferData(gl.TRANSFORM_FEEDBACK_BUFFER, rgb.byteLength, gl.STREAM_READ);
  gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER, 0, buffer);
  gl.enable(gl.RASTERIZER_DISCARD);
  return Array.from({ length: modes }, (_, mode) => {
    gl.uniform1i(gl.getUniformLocation(program, 'mode'), mode);
    gl.beginTransformFeedback(gl.POINTS);
    gl.drawArrays(gl.POINTS, 0, inputs.length);
    gl.endTransformFeedback();
    gl.getBufferSubData(gl.TRANSFORM_FEEDBACK_BUFFER, 0, rgb);
    if (gl.getError() !== gl.NO_ERROR) throw new Error('WebGL chart readback failed');
    return inputs.map((_, i) => Array.from(rgb.subarray(3 * i, 3 * i + 3)));
  });
}

export async function measureChart(exposure: number, colors: number[][]): Promise<Chart> {
  const vendor = new URL('../.vendor/node_modules/three/src/renderers/shaders/ShaderChunk/', import.meta.url);
  const chunk = async (name: string): Promise<string> => (await import(new URL(name + '_pars_fragment.glsl.js', vendor).href)).default;
  const shader = `#version 300 es
precision highp float;
layout(location=0) in vec3 hdr;
out vec3 displayRGB;
uniform int mode;
${await chunk('tonemapping')}
${await chunk('colorspace')}
void main() {
  vec3 c = hdr;
  ${OPERATORS.map((op, i) => op === 'None' ? '' : `if(mode == ${i}) c = ${op}ToneMapping(hdr);`).join('\n')}
  displayRGB = sRGBTransferOETF(vec4(c,1.0)).rgb;
  gl_Position = vec4(0,0,0,1);
}`;
  const dir = mkdtempSync(join(tmpdir(), 'zorza-fog-'));
  try {
    const page = join(dir, 'chart.html');
    writeFileSync(page, `<body><script>try { document.body.textContent=JSON.stringify((${draw})(${JSON.stringify(shader)},${exposure},${JSON.stringify(colors)},${OPERATORS.length})); } catch(e) { document.body.textContent=String(e); }</script></body>`);
    const run = spawnSync(CHROME, ['--headless', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--disable-extensions',
      '--no-first-run', '--user-data-dir=' + join(dir, 'profile'), '--dump-dom', pathToFileURL(page).href], { encoding: 'utf8', timeout: 30000 });
    const body = run.stdout?.match(/<body>([\s\S]*?)<\/body>/)?.[1];
    if (run.error || run.status !== 0 || !body?.startsWith('[')) throw new Error(`fog chart: ${run.error ?? body ?? run.stderr}`);
    return { exposure, colors, display: JSON.parse(body) };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
