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

type Check = (value: unknown) => boolean;

const str: Check = v => typeof v === 'string';
const num: Check = v => Number.isFinite(v);
const flag: Check = v => typeof v === 'boolean';
const orNull = (check: Check): Check => v => v === null || check(v);
const listOf = (check: Check): Check => v => Array.isArray(v) && v.every(check);
const shape = (fields: Record<string, Check>): Check => v => v !== null && typeof v === 'object' && !Array.isArray(v)
  && Object.entries(fields).every(([key, check]) => check((v as Record<string, unknown>)[key]));

/** Every field of the report that `adviceText` or a reader of its type takes. */
const FIELDS: Record<string, Check> = {
  status: str, metric: str, gpu: str, budgetMs: v => num(v) && (v as number) > 0, percentile: num, pairs: num,
  original: shape({ frames: num, p50Ms: num, p95Ms: num, missed: num }),
  noise: orNull(shape({ ms: num, ratio: num, pairs: num })),
  affected: listOf(shape({ run: num, frame: num, view: num, costMs: num })),
  candidates: listOf(shape({ source: str, name: str, over: num, ordinary: orNull(num), frames: listOf(num) })),
  findings: listOf(shape({
    id: str, kind: str, status: str, change: str, detail: str, reproduce: str, target: orNull(str), view: orNull(num),
    frames: listOf(num), lowersQuality: flag, pass: orNull(shape({ name: str, originalMs: num })),
    saving: orNull(shape({ medianMs: num, ratio: num, lowMs: num, highMs: num, coverage: num, pairs: num })),
    quality: orNull(shape({ meanAbs: num, maxAbs: num, changed: num })),
  })),
  skipped: listOf(shape({ id: str, kind: str, reason: str })),
  retained: v => v === undefined || orNull(listOf(shape({
    label: str, kind: str, format: orNull(str), bytes: num, owners: listOf(str), added: listOf(num), status: str,
  })))(v),
  notes: listOf(str),
};

/**
 * Reads an advice file, from its text or the parsed value.
 * @throws {EngineError} For text that is not JSON, another format or version, or a missing or malformed part.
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
  for (const [key, check] of Object.entries(FIELDS)) {
    if (!check((advice as unknown as Record<string, unknown>)[key])) fail(`readAdvice: advice.${key} is missing or malformed`);
  }
  return advice;
}
