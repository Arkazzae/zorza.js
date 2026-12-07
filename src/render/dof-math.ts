// Depth of field as the shaders compute it (shaders/post-dof.wgsl.ts: prefilter, tiles, gather; the output pass's
// composite in shaders/output.wgsl.ts), written once more on the CPU so tests and the GPU check page
// (examples/dof-check/) can say what each stage gives, and the GLSL twin can be held to the same reference.
//
//   prefilter  half resolution: the scene colour bilinearly at the pixel's scene uv, and the signed circle of confusion
//              of the nearest (reverse-Z: largest) of the 2 × 2 depth texels there: clamp(K · (1 − (focus / near) · d),
//              −maxRadius, maxRadius), negative nearer than the focus plane;
//   tiles      per DOF_TILE × DOF_TILE block, the largest foreground CoC (−coc);
//   gather     a golden-angle disc around each pixel (its radius the larger of its own |CoC| and the 3 × 3 tiles' reach,
//              about 1.5 samples a pixel² of radius, 8 at least and at most the sample budget, rotated per pixel by
//              interleaved gradient noise): a sample counts by how far its own disc covers this pixel, a sample behind
//              the centre at most with the centre's CoC (no background halo over an in-focus foreground), and the result,
//              premultiplied by its blend weight, says how much of the pixel the blur replaces;
//   composite  four bilinear taps of the half-resolution result half a texel apart, then scene · (1 − a) + rgb. A
//              transparent canvas's scene is premultiplied: its tap is made straight first, and the result multiplied
//              by the pixel's coverage at the end.
//
// Images are RGBA floats, rows top to bottom; bilinear sampling clamps to the edge (a linear, clamping sampler).

export const DOF_TILE_SIZE = 16;
const GOLDEN_ANGLE = 2.39996323;

export interface DofImage {
  readonly width: number;
  readonly height: number;
  readonly data: Float32Array;
}

/** What the Post uniform gives depth of field (post-settings.ts writes it): K, focus / near, the largest radius, the sample budget. */
export interface DofParams {
  /** CoC at infinity in half-resolution pixels. */
  readonly k: number;
  readonly focusOverNear: number;
  readonly maxRadius: number;
  readonly samples: number;
}

function bilinear(img: DofImage, u: number, v: number, out: number[]): void {
  const fx = u * img.width - 0.5, fy = v * img.height - 0.5;
  const x0 = Math.floor(fx), y0 = Math.floor(fy), tx = fx - x0, ty = fy - y0;
  out[0] = out[1] = out[2] = out[3] = 0;
  for (let k = 0; k < 4; k++) {
    const dx = k & 1, dy = k >> 1, w = (dx ? tx : 1 - tx) * (dy ? ty : 1 - ty);
    const x = Math.min(Math.max(x0 + dx, 0), img.width - 1), y = Math.min(Math.max(y0 + dy, 0), img.height - 1), o = (y * img.width + x) * 4;
    for (let c = 0; c < 4; c++) out[c] += img.data[o + c] * w;
  }
}

export function cocOf(p: DofParams, d: number): number {
  return Math.min(Math.max(p.k * (1 - p.focusOverNear * d), -p.maxRadius), p.maxRadius);
}

/**
 * The prefilter: `width` × `height` (half the canvas) of colour and CoC, from the scene (`renderWidth` × `renderHeight`
 * rendered at the top left of its image) and its depth (one reverse-Z value a texel, same size as the scene).
 */
export function dofPrefilter(
  scene: DofImage, depth: Float32Array, renderWidth: number, renderHeight: number, width: number, height: number, p: DofParams,
): DofImage {
  const su = renderWidth / scene.width, sv = renderHeight / scene.height;
  const mu = renderWidth === scene.width ? 1 : (renderWidth - 0.5) / scene.width, mv = renderHeight === scene.height ? 1 : (renderHeight - 0.5) / scene.height;
  const out = new Float32Array(width * height * 4), c = [0, 0, 0, 0];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const u = ((x + 0.5) / width) * su, v = ((y + 0.5) / height) * sv;
      bilinear(scene, Math.min(u, mu), Math.min(v, mv), c);
      const px = Math.floor(u * scene.width - 0.5), py = Math.floor(v * scene.height - 0.5);
      let d = -Infinity;
      for (const [dx, dy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
        const qx = Math.min(Math.max(px + dx, 0), renderWidth - 1), qy = Math.min(Math.max(py + dy, 0), renderHeight - 1);
        d = Math.max(d, depth[qy * scene.width + qx]);
      }
      out.set([c[0], c[1], c[2], cocOf(p, d)], (y * width + x) * 4);
    }
  }
  return { width, height, data: out };
}

/** The tiles: per block, the largest foreground CoC (a one-channel image, in r). */
export function dofTiles(coc: DofImage): DofImage {
  const tw = Math.ceil(coc.width / DOF_TILE_SIZE), th = Math.ceil(coc.height / DOF_TILE_SIZE), out = new Float32Array(tw * th * 4);
  for (let ty = 0; ty < th; ty++) {
    for (let tx = 0; tx < tw; tx++) {
      let reach = 0;
      for (let y = 0; y < DOF_TILE_SIZE; y++) for (let x = 0; x < DOF_TILE_SIZE; x++) {
        const qx = Math.min(tx * DOF_TILE_SIZE + x, coc.width - 1), qy = Math.min(ty * DOF_TILE_SIZE + y, coc.height - 1);
        reach = Math.max(reach, -coc.data[(qy * coc.width + qx) * 4 + 3]);
      }
      out[(ty * tw + tx) * 4] = reach;
      out[(ty * tw + tx) * 4 + 3] = 1;
    }
  }
  return { width: tw, height: th, data: out };
}

const fract = (x: number): number => x - Math.floor(x);
const ign = (x: number, y: number): number => fract(52.9829189 * fract(x * 0.06711056 + y * 0.00583715));

/** The gather: premultiplied blurred colour and the blend weight per half-resolution pixel. */
export function dofGather(coc: DofImage, tiles: DofImage, p: DofParams): DofImage {
  const { width: w, height: h } = coc, out = new Float32Array(w * h * 4);
  const at = (x: number, y: number): number => (Math.min(Math.max(y, 0), h - 1) * w + Math.min(Math.max(x, 0), w - 1)) * 4;
  for (let py = 0; py < h; py++) {
    for (let px = 0; px < w; px++) {
      const ci = at(px, py), ca = coc.data[ci + 3], cAbs = Math.abs(ca);
      const tpx = Math.floor(px / DOF_TILE_SIZE), tpy = Math.floor(py / DOF_TILE_SIZE);
      let reach = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) {
        const tx = Math.min(Math.max(tpx + i, 0), tiles.width - 1), ty = Math.min(Math.max(tpy + j, 0), tiles.height - 1);
        reach = Math.max(reach, tiles.data[(ty * tiles.width + tx) * 4]);
      }
      const radius = Math.max(cAbs, reach);
      if (radius < 0.5) continue;
      let r0 = coc.data[ci], g0 = coc.data[ci + 1], b0 = coc.data[ci + 2], wsum = 1, nearW = 0;
      const n = Math.min(Math.max(Math.ceil(radius * radius * 1.5), 8), Math.max(p.samples, 8));
      const rot = ign(px + 0.5, py + 0.5) * 6.2831853;
      for (let k = 0; k < n; k++) {
        const fk = k + 0.5, r = radius * Math.sqrt(fk / n), a = fk * GOLDEN_ANGLE + rot;
        const si = at(px + Math.round(Math.cos(a) * r), py + Math.round(Math.sin(a) * r)), sa = coc.data[si + 3];
        let sAbs = Math.abs(sa);
        if (sa > ca) sAbs = Math.min(sAbs, cAbs);
        const wgt = Math.min(Math.max(sAbs - r + 0.5, 0), 1);
        r0 += coc.data[si] * wgt; g0 += coc.data[si + 1] * wgt; b0 += coc.data[si + 2] * wgt;
        wsum += wgt;
        if (sa < 0 && sa < ca) nearW += wgt;
      }
      const t = Math.min(Math.max((cAbs - 0.5) / 1, 0), 1), smooth = t * t * (3 - 2 * t);
      const blend = Math.max(smooth, Math.min(Math.max((2 * nearW) / wsum, 0), 1));
      out.set([(r0 / wsum) * blend, (g0 / wsum) * blend, (b0 / wsum) * blend, blend], ci);
    }
  }
  return { width: w, height: h, data: out };
}

/**
 * The output pass's depth-of-field composite at each canvas pixel (`width` × `height`, the scene rendered at its full
 * size here): scene · (1 − a) + rgb of the tent-filtered gather. `transparent`: the scene is premultiplied by its
 * coverage; its tap is made straight, composited, then multiplied by the coverage again.
 */
export function dofComposite(scene: DofImage, gather: DofImage, transparent: boolean): DofImage {
  const { width: w, height: h } = scene, out = new Float32Array(w * h * 4);
  const ou = 0.5 / gather.width, ov = 0.5 / gather.height, s = [0, 0, 0, 0], d = [0, 0, 0, 0], t = [0, 0, 0, 0];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) / w, v = (y + 0.5) / h;
      bilinear(scene, u, v, s);
      d[0] = d[1] = d[2] = d[3] = 0;
      for (const [dx, dy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        bilinear(gather, u + dx * ou, v + dy * ov, t);
        for (let c = 0; c < 4; c++) d[c] += 0.25 * t[c];
      }
      const a = transparent ? s[3] : 1, k = transparent ? (a > 0 ? 1 / a : 0) : 1;
      const o = (y * w + x) * 4;
      for (let c = 0; c < 3; c++) out[o + c] = (s[c] * k * (1 - d[3]) + d[c]) * (transparent ? a : 1);
      out[o + 3] = s[3];
    }
  }
  return { width: w, height: h, data: out };
}
