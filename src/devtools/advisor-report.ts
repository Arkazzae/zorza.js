// The advice file and its text form (docs/reference/api/devtools.md#advice-file).
import { fail } from '../core/assert.ts';
import { ADVICE_FORMAT, ADVICE_VERSION, type Advice, type Finding } from './advisor.ts';

const ms = (v: number): string => `${v} ms`;

function findingText(f: Finding, index: number): string[] {
  const s = f.saving;
  const saved = s ? `, saved ${ms(s.medianMs)} (${(s.ratio * 100).toFixed(1)} %), ${Math.round(s.coverage * 100)} % interval ${s.lowMs} to ${ms(s.highMs)}, ${s.pairs} pairs` : '';
  return [
    `${index}. ${f.id} [${f.kind}]: ${f.status}${saved}. ${f.detail}.`,
    `   change: ${f.change}${f.view === null ? '' : `, view ${f.view}`}${f.target === null ? '' : `, target ${f.target}`}`,
    ...(f.frames.length ? [`   frames: ${f.frames.join(', ')}`] : []),
    ...(f.pass ? [`   pass: ${f.pass.name}, ${ms(f.pass.originalMs)} in the original`] : []),
    ...(f.quality ? [`   quality: mean difference ${f.quality.meanAbs}, largest ${f.quality.maxAbs} of 255, ${(f.quality.changed * 100).toFixed(1)} % of pixels changed`]
      : f.lowersQuality ? ['   quality: lowered on purpose, difference not measured'] : []),
    `   reproduce: ${f.reproduce}`,
  ];
}

/** The report as plain text. */
export function adviceText(advice: Advice): string {
  const o = advice.original;
  const out = [
    `Advice: ${advice.status}. Budget ${ms(advice.budgetMs)} of ${advice.metric} per frame, GPU time ${advice.gpu}.`,
    `Original: ${o.frames} frames, p50 ${ms(o.p50Ms)}, p95 ${ms(o.p95Ms)}, ${o.missed} over budget.`
      + (advice.noise ? ` A/A noise ${ms(advice.noise.ms)} over ${advice.noise.pairs} pairs.` : ''),
  ];
  if (advice.affected.length) {
    out.push('', 'Frames over budget, costliest first:', ...advice.affected.map(f => `- run ${f.run}, frame ${f.frame}, view ${f.view}: ${ms(f.costMs)}`));
  }
  if (advice.candidates.length) {
    out.push('', 'Candidates from the counters (observations, not confirmed savings):', ...advice.candidates.map(c =>
      `- ${c.source} ${c.name}: ${c.over} on slow frames, ${c.ordinary ?? 'no frame'} otherwise; frames ${c.frames.join(', ')}`));
  }
  if (advice.findings.length) out.push('', 'Trials:', ...advice.findings.flatMap((f, i) => findingText(f, i + 1)));
  const retained = advice.retained ?? [];
  if (retained.length) {
    out.push('', 'Retained after load and release:', ...retained.map(r =>
      `- ${r.status}: ${r.kind} '${r.label}'${r.format ? ` ${r.format}` : ''}, ${r.bytes} bytes, held by ${r.owners.join(', ')}, added per cycle ${r.added.join(', ')}`));
  }
  if (advice.skipped.length) out.push('', 'Skipped:', ...advice.skipped.map(k => `- ${k.id}: ${k.reason}`));
  if (advice.notes.length) out.push('', ...advice.notes.map(n => `Note: ${n}.`));
  return out.join('\n') + '\n';
}

/**
 * Reads an advice file, from its text or the parsed value.
 * @throws {EngineError} For text that is not JSON, another format or version, or a missing part.
 */
export function readAdvice(json: unknown): Advice {
  let value = json;
  if (typeof json === 'string') {
    try { value = JSON.parse(json); } catch { fail('readAdvice: the advice is not JSON'); }
  }
  if (value === null || typeof value !== 'object') fail('readAdvice: advice must be an object');
  const advice = value as Advice;
  if (advice.format !== ADVICE_FORMAT) fail(`readAdvice: advice.format must be '${ADVICE_FORMAT}'`);
  if (advice.version !== ADVICE_VERSION) fail(`readAdvice: advice.version ${String(advice.version)} is not version ${ADVICE_VERSION}`);
  for (const key of ['affected', 'candidates', 'findings', 'skipped', 'notes'] as const) {
    if (!Array.isArray(advice[key])) fail(`readAdvice: advice.${key} must be an array`);
  }
  if (!(advice.budgetMs > 0) || typeof advice.original !== 'object' || advice.original === null) fail('readAdvice: advice.budgetMs and original are needed');
  return advice;
}
