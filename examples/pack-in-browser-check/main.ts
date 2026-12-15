// Browser check of zorzajs/pack: the packer runs in the page with no codecs, on GLBs with PNG textures fetched beside
// it, and its pack must hold what the CLI path's pack of the same GLBs holds (bench/gen/pack-in-browser-check.ts, made
// with Node's zlib). The inputs make both of the packer's own codecs work: `compress` decodes every PNG texture with
// its inflate, a room baked as an impostor reads its PNG base colour and gets two PNG atlases from its deflate, and
// every section is compressed with it. Checked, after both packs open with the pack reader and verify:
//   - the same models, meshes, materials, skeletons, clips and textures in the TOC (an atlas's file hash apart), the
//     same sections by name, kind and decoded length, and the warnings the CLI path gave;
//   - every section decodes to the same bytes, except the two atlases, whose PNG files differ where the compressors do:
//     they decode to the same pixels, with the packer's PNG decoder and, for opaque texels, with the browser's;
//   - the page's pack has deflate-raw sections, BC variants made from the decoded PNGs, and an impostor.
// Container bytes (stored sections, CRCs, offsets) are not compared: they differ wherever compression does.
// Run with
//   node tools/build.ts && node bench/gen/pack-in-browser-check.ts dist/examples/pack-in-browser-check
//   node tools/shot.ts --page examples/pack-in-browser-check/index.html
// A failed check sets __zorza.error, so tools/shot.ts exits non-zero. The page needs no GPU.

import { openPack } from '../../src/asset/pack-reader.ts';
import type { PackToc, TocTexture } from '../../src/asset/pack-format.ts';
import { buildPack, type PackBuildOptions, type PackInput } from '../../src/pack/index.ts';
import { inflate } from '../../src/pack/inflate.ts';
import { decodePngPixels } from '../../src/pack/png-pixels.ts';

const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as Record<string, unknown> };
Object.assign(globalThis, { __zorza: harness });

const failures: string[] = [];
const check = (ok: boolean, message: string): void => {
  if (!ok) failures.push(message);
};

interface CheckInputs {
  inputs: Omit<PackInput, 'bytes'>[];
  options: PackBuildOptions;
  warnings: string[];
}

async function fetchBytes(file: string): Promise<Uint8Array> {
  const r = await fetch(file);
  if (!r.ok) throw new Error(`${file}: HTTP ${r.status} (write it with node bench/gen/pack-in-browser-check.ts dist/examples/pack-in-browser-check)`);
  return new Uint8Array(await r.arrayBuffer());
}

/** The image sections the packer encoded itself (impostor atlases): their PNG files differ where the compressors do. */
function encodedHere(toc: PackToc): Set<number> {
  const out = new Set<number>();
  for (const t of toc.textures) if (t.usages.some((u) => u === 'impostorColor' || u === 'impostorNormal')) out.add(t.section);
  return out;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);
const withoutHash = (textures: readonly TocTexture[], encoded: Set<number>): unknown =>
  textures.map(({ hash, ...rest }) => (encoded.has(rest.section) ? rest : { ...rest, hash }));

/** The texels of a PNG as the browser decodes it, without premultiplying or colour conversion. */
async function browserTexels(png: Uint8Array, width: number, height: number): Promise<Uint8ClampedArray> {
  const bitmap = await createImageBitmap(new Blob([png as Uint8Array<ArrayBuffer>], { type: 'image/png' }), { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  if (bitmap.width !== width || bitmap.height !== height) throw new Error(`the browser decodes a ${bitmap.width} × ${bitmap.height} PNG, not ${width} × ${height}`);
  const context = new OffscreenCanvas(width, height).getContext('2d', { willReadFrequently: true })!;
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  return context.getImageData(0, 0, width, height).data;
}

async function main(): Promise<void> {
  const spec = JSON.parse(new TextDecoder().decode(await fetchBytes('inputs.json'))) as CheckInputs;
  const [files, expected] = await Promise.all([Promise.all(spec.inputs.map((i) => fetchBytes(i.file))), fetchBytes('expected.bin')]);
  const inputs: PackInput[] = spec.inputs.map((input, k) => ({ ...input, bytes: files[k] }));

  // No codecs: the packer's own inflate and deflate.
  const started = performance.now();
  const built = buildPack(inputs, spec.options);
  const buildMs = performance.now() - started;
  const [ours, cli] = [await openPack(built.bytes, { verify: true }), await openPack(expected, { verify: true })];
  const a = ours.toc, b = cli.toc, encoded = encodedHere(b);

  check(same(a.models, b.models), 'the models differ');
  check(same(a.meshes, b.meshes), 'the meshes differ');
  check(same(a.materials, b.materials), 'the materials differ');
  check(a.textures.length === b.textures.length, `${a.textures.length} textures, the CLI's pack ${b.textures.length}`);
  check(same(withoutHash(a.textures, encoded), withoutHash(b.textures, encoded)), 'the textures differ');
  check(same(a.skeletons, b.skeletons) && same(a.clips, b.clips), 'the skeletons or clips differ');
  check(same(built.warnings, spec.warnings), `warnings ${JSON.stringify(built.warnings)}, the CLI path's ${JSON.stringify(spec.warnings)}`);
  check(a.sections.length === b.sections.length, `${a.sections.length} sections, the CLI's pack ${b.sections.length}`);
  check(a.sections.some((s) => s.codec === 'deflate-raw'), 'no section is compressed');
  check(a.textures.some((t) => (t.variants ?? []).length > 0), 'no texture has a BC variant');
  check(a.models.some((m) => m.impostor !== undefined) && encoded.size === 2, 'no impostor with two atlases');

  let sameSections = 0, atlasTexels = 0, browserOpaque = 0;
  for (let i = 0; i < Math.min(a.sections.length, b.sections.length); i++) {
    const sa = a.sections[i], sb = b.sections[i];
    check(sa.name === sb.name && sa.kind === sb.kind, `section ${i}: ${sa.kind} '${sa.name}', the CLI's ${sb.kind} '${sb.name}'`);
    const [da, db] = [await ours.section(i), await cli.section(i)];
    if (!encoded.has(i)) {
      check(sa.rawLength === sb.rawLength && sameBytes(da, db), `section '${sa.name}' decodes to other bytes`);
      if (sa.rawLength === sb.rawLength && sameBytes(da, db)) sameSections++;
      continue;
    }
    // An atlas: the same texels, decoded by the packer's PNG decoder and, where opaque, by the browser's.
    const [pa, pb] = [decodePngPixels(da, inflate), decodePngPixels(db, inflate)];
    check(pa.width === pb.width && pa.height === pb.height && sameBytes(pa.rgba, pb.rgba), `atlas '${sa.name}' decodes to other texels`);
    atlasTexels += pa.width * pa.height;
    const seen = await browserTexels(da, pa.width, pa.height);
    for (let t = 0; t < pa.width * pa.height; t++) {
      if (pa.rgba[t * 4 + 3] !== 255) continue;
      browserOpaque++;
      for (let c = 0; c < 4; c++) {
        if (seen[t * 4 + c] !== pa.rgba[t * 4 + c]) {
          failures.push(`atlas '${sa.name}' texel ${t}: the browser decodes ${seen.slice(t * 4, t * 4 + 4).join(',')}, the packer ${pa.rgba.slice(t * 4, t * 4 + 4).join(',')}`);
          t = pa.width * pa.height;
          break;
        }
      }
    }
  }
  check(browserOpaque > 0, 'no opaque atlas texel to compare with the browser\'s decoder');

  const out = document.getElementById('out');
  harness.stats = {
    buildMs: Math.round(buildMs),
    bytes: { page: built.bytes.length, cli: expected.length, same: sameBytes(built.bytes, expected) },
    models: a.models.map((m) => m.name), meshes: a.meshes.length, materials: a.materials.length, textures: a.textures.length,
    sections: { total: a.sections.length, sameBytes: sameSections, atlases: encoded.size, deflated: a.sections.filter((s) => s.codec === 'deflate-raw').length },
    atlasTexels, browserOpaque,
    checks: failures.length === 0 ? 'pass' : failures,
  };
  if (out) out.textContent = JSON.stringify(harness.stats, null, 2);
  if (failures.length > 0) harness.error = failures.join('; ');
  harness.ready = true;
}

main().catch((e: unknown) => {
  harness.error = e instanceof Error ? `${e.message}\n${e.stack}` : String(e);
  harness.ready = true;
}).finally(() => {
  // The harness waits for frames to advance.
  const tick = (): void => { harness.frame++; requestAnimationFrame(tick); };
  requestAnimationFrame(tick);
});
