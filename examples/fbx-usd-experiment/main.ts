// The experiment's page: converts a chosen .fbx, .usda or .usdz to .glb, or a .glb to .usdz, and lists what was lost.

import { importFbx } from './fbx.ts';
import { toGlb } from './scene.ts';
import { importUsd } from './usd.ts';
import { glbToUsdz } from './usdz-export.ts';

const chooser = document.querySelector<HTMLInputElement>('#file')!;
const link = document.querySelector<HTMLAnchorElement>('#result')!;
const report = document.querySelector<HTMLPreElement>('#report')!;

chooser.addEventListener('change', async () => {
  const file = chooser.files?.[0];
  if (!file) return;
  link.hidden = true;
  report.textContent = 'Converting…';
  try {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const extension = file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase();
    let data: Uint8Array, losses, out = 'glb';
    if (extension === 'glb') {
      ({ usdz: data, losses } = glbToUsdz(bytes));
      out = 'usdz';
    } else ({ glb: data, losses } = toGlb(extension === 'fbx' ? await importFbx(bytes) : await importUsd(bytes)));
    URL.revokeObjectURL(link.href);
    link.href = URL.createObjectURL(new Blob([data as Uint8Array<ArrayBuffer>]));
    link.download = `${file.name.slice(0, file.name.lastIndexOf('.'))}.${out}`;
    link.textContent = `Save ${link.download} (${data.length} bytes)`;
    link.hidden = false;
    report.textContent = losses.length === 0 ? 'Nothing was left out.' : losses.map((l) => `${l.element}: ${l.detail}`).join('\n');
  } catch (error) {
    report.textContent = error instanceof Error ? error.message : String(error);
  }
});
