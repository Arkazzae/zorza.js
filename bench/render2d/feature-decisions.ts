import { timingHealthReasons, type TimingHealth } from '../../tools/bench/browser-gate-health.ts';
import { judgePairedRatios, noiseMargin, pairedRatio, validatedControlMargin } from '../../tools/bench/gate.ts';
import { featureRequirements, referenceIdentity, type Backend, type ComparisonRule, type FeatureCase, type Metric, type Reference } from './feature-requirements.ts';

const baseline = 'ec9611e1ec3318190520be7695f78928c723dbff';
// pixi.js@8.22.0 dist/pixi.min.mjs as installed from the benchmark vendor lock.
const pixiArtifact = '66257bc46776898bf8c54daaed402ed8f9ac109379c47b2dfa8aa048544d2953';
const hash = /^[a-f0-9]{64}$/;
const revision = /^[a-f0-9]{40}$/;
type Status = 'pass' | 'fail' | 'hold' | 'incomplete' | 'review';
type Sample = Partial<Record<Metric, number>> & {
  mode?: string; backend?: string; hash?: string; health?: TimingHealth;
  width?: number; height?: number; glRenderer?: string | null; gpuSamples?: number; captures?: number[]; drawCalls?: number;
  lumaGain?: number; targetBytes?: number; lateCompiles?: number;
};
export interface FeatureReport {
  case: FeatureCase;
  backend: Backend;
  revision?: string;
  baselineRevision?: string;
  harnessRevision?: string;
  harnessDirty?: boolean;
  pixi?: string;
  pixiSha256?: string;
  pixiFilters?: string;
  strict?: boolean;
  reps?: number;
  aaProtocol?: string;
  releaseMachine?: boolean;
  platform?: NodeJS.Platform;
  cpu?: string;
  chrome?: { version?: string; flags?: string[] };
  hardware?: { fallback?: boolean; vendor?: string; architecture?: string };
  glRenderer?: string;
  stopped?: string;
  powerLimit?: string | null;
  match?: string;
  samples?: Record<string, Sample[]>;
  comparison?: { metric: string; margin?: number; variants?: { variant: string; verdict?: unknown }[] }[];
}
interface Decision {
  requirement: string;
  status: Status;
  reason?: string;
  evidence?: unknown;
}

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const nine = (lane: readonly Sample[]) => lane.length === 9;
const manual = (requirement: string, reason: string): Decision => ({ requirement, reason, status: 'review' });

function healthIssues(sample: Sample, platform: NodeJS.Platform | undefined): string[] {
  const health = sample.health;
  if (!health || !health.machine) return ['missing launch health'];
  if (platform === 'darwin' && (health.machine.linux || health.machine.platform && health.machine.platform !== 'darwin')) {
    return ['foreign-platform launch'];
  }
  // Old h3 archives replaced full DRM samples with a count. Keep their observational scope.
  const linux = health.machine.linux;
  const machine = linux && !Array.isArray(linux.gpu?.samples)
    ? { ...health.machine, linux: { ...linux, gpu: { ...linux.gpu, samples: [] } } } : health.machine;
  return timingHealthReasons({ ...health, machine }, platform ?? 'linux');
}

function value(sample: Sample, metric: Metric): number | undefined {
  if (metric !== 'captureMs') return sample[metric];
  if (!Array.isArray(sample.captures) || sample.captures.length !== 4 || !sample.captures.every(finite)) return undefined;
  const [, b, c] = sample.captures.slice().sort((x, y) => x - y);
  return (b + c) / 2;
}

export function evaluateFeature(name: FeatureCase, backend: Backend, report?: FeatureReport, expectedRevision?: string) {
  const fixture = featureRequirements(name);
  const lanes = (lane: string): Sample[] => {
    const samples = report?.samples?.[lane];
    return Array.isArray(samples) ? samples : [];
  };
  const expected = [...new Set(fixture.comparisons.map(rule => rule.reference))];
  const controlNames = ['a', 'b', 'c', 'd'];
  const controls = controlNames.map(lanes);
  const isM5 = report?.releaseMachine === true && report.platform === 'darwin' && report.cpu === 'Apple M5';
  const complete = report?.reps === 9 && controls.every(nine);
  const missing: string[] = [];
  if (!report) missing.push('feature report absent');
  else {
    if (report.stopped) missing.push(`runner stopped: ${report.stopped}`);
    if (!complete) missing.push('nine launches required in each control lane');
    if (report.aaProtocol !== 'independent-cd') missing.push('missing independent C/D control protocol');
  }
  // Report issues at the lane that established the reference. A missing lane cannot borrow another comparator.
  const hold: string[] = [];
  if (report && !missing.length) {
    if (!report.strict || report.harnessDirty !== false || report.powerLimit !== null) hold.push('strict/clean provenance unavailable');
    if (!revision.test(report.revision ?? '') || !revision.test(report.harnessRevision ?? '') ||
        (expectedRevision && expectedRevision !== report.revision)) hold.push('candidate or harness revision mismatch or missing');
    if (report.case !== name || report.backend !== backend || report.match !== fixture.match) hold.push('fixture identity mismatch');
    if (!report.chrome?.version || !Array.isArray(report.chrome.flags) ||
        !report.chrome.flags.includes(`--window-size=${fixture.width},${fixture.height}`)) hold.push('missing or wrong browser fixture size');
    if (backend === 'webgpu' && (report.hardware?.fallback !== false || !report.hardware.architecture)) {
      hold.push('hardware WebGPU adapter required');
    }
    if (backend === 'webgl2' && (!report.glRenderer || /swiftshader|llvmpipe|software/i.test(report.glRenderer))) {
      hold.push('hardware WebGL 2 renderer required');
    }
    for (const lane of [...controlNames, ...expected]) {
      const mode = controlNames.includes(lane) ? fixture.native : lane;
      for (const [index, run] of lanes(lane).entries()) {
        if (run.mode !== mode || run.backend !== (mode === 'canvas2d' ? 'canvas2d' : backend) ||
            run.width !== undefined && run.width !== fixture.width || run.height !== undefined && run.height !== fixture.height ||
            backend === 'webgl2' && mode !== 'canvas2d' && run.glRenderer !== report.glRenderer) {
          hold.push(`${lane}/${index + 1}: wrong workload or backend`);
        }
        for (const issue of healthIssues(run, report.platform)) hold.push(`${lane}/${index + 1}: ${issue}`);
      }
    }
  }

  function identify(reference: Reference): string[] {
    if (reference === 'pixi') {
      if (report?.pixi !== '8.22.0' || report.pixiSha256 !== pixiArtifact ||
          fixture.match === 'luma' && report.pixiFilters !== '6.1.5') return ['wrong or unrecorded PixiJS identity'];
    }
    if (reference.endsWith('060') && report?.baselineRevision !== baseline) return ['wrong or unrecorded v0.6.0 identity'];
    return [];
  }
  const exactOutput = (runs: readonly Sample[]) => {
    const digest = controls[0][0]?.hash;
    return hash.test(digest ?? '') && runs.every(run => run.hash === digest);
  };
  const luma = (runs: readonly Sample[]) => {
    const gain = controls[0][0]?.lumaGain;
    return finite(gain) && gain > 0 && runs.every(run => finite(run.lumaGain) && run.lumaGain > 0 &&
      Math.abs(run.lumaGain - gain) <= Math.max(0.5, gain * 0.05));
  };
  function linkedCheck(reference: Reference): string[] {
    const all = [...controls.flat(), ...lanes(reference)];
    if (fixture.match === 'exact' && !exactOutput(all)) return ['output digests do not match'];
    if (fixture.match === 'probes' && !exactOutput(controls.flat())) return ['native control digests do not match'];
    if (fixture.match === 'luma' && !luma(all)) return ['matched-luma check failed'];
    return [];
  }

  function compare(rule: ComparisonRule): Decision {
    const { metric, reference, threshold, scope, diagnostic } = rule;
    const evidence = { metric, reference, identity: referenceIdentity(name, reference), threshold, scope };
    const requirement = `${metric} / ${reference}`;
    const archived = report?.comparison?.find(item => item.metric === metric);
    const absent = [...missing];
    if (!nine(lanes(reference))) absent.push(`nine launches required in ${reference}`);
    if (absent.length) return { requirement, status: 'incomplete', reason: absent.join('; '), evidence: {
      ...evidence, archivedSummary: archived?.variants?.find(item => item.variant === reference)?.verdict,
    } };
    const issues = [...hold, ...identify(reference), ...linkedCheck(reference)];
    if (issues.length) return { requirement, status: 'hold', reason: issues.join('; '), evidence };
    const samples = [...controls, lanes(reference)];
    if (samples.some(lane => lane.some(run => !finite(value(run, metric)) ||
        metric === 'gpuMs' && (run.gpuSamples !== 24 || !(run.gpuMs! > 0))))) {
      return { requirement, status: 'incomplete', reason: 'missing or invalid metric samples', evidence };
    }
    const ratios = (a: Sample[], b: Sample[]) => a.map((run, i) => pairedRatio(value(run, metric)!, value(b[i], metric)!) ?? NaN);
    const noise = noiseMargin(ratios(controls[0], controls[1]).slice(0, 5));
    const cd = ratios(controls[2], controls[3]);
    const validation = judgePairedRatios(cd.slice(0, 5), noise, 5);
    const replay = judgePairedRatios(cd, validatedControlMargin(noise, validation), 9);
    const margin = validatedControlMargin(noise, replay);
    const measured = judgePairedRatios(ratios(controls[0], lanes(reference)), margin, 9);
    const minimumRatio = margin === null ? null : threshold === 'win' ? 1 + margin : 1 / (1 + margin);
    const details = { ...evidence, noise, validation, replay, margin, measured, archivedMargin: archived?.margin,
      minimumRatio, minimumWins: threshold === 'win' ? 8 : undefined,
      measuredMs: Object.fromEntries([...controlNames, reference].map(lane => [lane, lanes(lane).map(run => value(run, metric))])) };
    if (margin === null || measured.verdict === 'incomplete') return { requirement, status: 'hold', reason: 'independent A/A did not validate', evidence: details };
    if (!isM5) return { requirement, status: 'hold', reason: 'supplementary host; Apple M5 release timing required', evidence: details };
    if (archived?.margin !== undefined && archived.margin !== margin) {
      return { requirement, status: 'hold', reason: 'recomputed and recorded margins differ', evidence: details };
    }
    const pass = threshold === 'win' ? measured.verdict === 'win' : Number(measured.medianRatio) >= minimumRatio!;
    return diagnostic ? { requirement, status: 'review', reason: 'overall run timing is supplementary to the capture-window condition',
      evidence: { ...details, wholeRunNoRegression: pass } } : { requirement, status: pass ? 'pass' : 'fail', evidence: details };
  }

  const decisions = fixture.comparisons.map(compare);
  const primaryTiming = decisions.filter((_, i) => !fixture.comparisons[i].diagnostic);
  const aggregate = (checks: Decision[]): Status => {
    for (const status of ['fail', 'incomplete', 'hold', 'review'] as const) {
      if (checks.some(check => check.status === status)) return status;
    }
    return 'pass';
  };
  const timingStatus = aggregate(primaryTiming);
  function directCheck(requirement: string, valid: boolean | undefined, evidence: unknown, issues: string[] = []) {
    const reason = [...hold, ...issues].join('; ');
    decisions.push({ requirement, evidence, status: missing.length || valid === undefined ? 'incomplete'
      : reason || !isM5 ? 'hold' : valid ? 'pass' : 'fail',
      reason: missing.length ? missing.join('; ') : valid === undefined ? 'missing or invalid samples'
        : reason || (!isM5 ? 'supplementary host' : undefined) });
  }
  const a = controls[0], pixi = lanes('pixi'), tag = lanes('alpha060');
  if (fixture.match === 'luma') {
    const added = nine(a) && nine(pixi) && [...a, ...pixi].every(run => finite(run.targetBytes) && run.targetBytes > 0 && Number.isSafeInteger(run.targetBytes));
    directCheck('added target bytes are no higher', added ? a.every((run, i) => run.targetBytes! <= pixi[i]?.targetBytes!) : undefined,
      { candidate: a.map(run => run.targetBytes), comparator: pixi.map(run => run.targetBytes), identity: referenceIdentity(name, 'pixi') },
      [...identify('pixi'), ...linkedCheck('pixi')]);
  }
  if (name.startsWith('blend-alpha')) {
    const counts = nine(a) && nine(tag) && [...a, ...tag].every(run => finite(run.drawCalls) && Number.isSafeInteger(run.drawCalls));
    directCheck('tagged alpha draw-count parity', counts ? a.every((run, i) => run.drawCalls === tag[i]?.drawCalls) : undefined,
      { candidate: a.map(run => run.drawCalls), reference: tag.map(run => run.drawCalls), baselineRevision: report?.baselineRevision },
      [...identify('alpha060'), ...linkedCheck('alpha060')]);
  }
  if (name === 'hooks') {
    const timings = a.every(run => finite(run.firstDrawMs) && finite(run.cpuP99Ms));
    directCheck('first hook draw stays within warmed CPU p99', timings ? a.every(run => run.firstDrawMs! <= run.cpuP99Ms!) : undefined,
      a.map(run => ({ firstDrawMs: run.firstDrawMs, warmedCpuP99Ms: run.cpuP99Ms })), linkedCheck('pixi'));
    if (a.length && a.every(run => finite(run.lateCompiles))) {
      directCheck('zero late hook compilations', a.every(run => run.lateCompiles === 0), a.map(run => run.lateCompiles));
    } else decisions.push(manual('zero late hook compilations', 'verify the pinned hook harness error guard or attach explicit counts'));
  }
  if (name === 'targets') {
    decisions.push(manual('p99 of frames surrounding captures', 'the aggregate capture-run p99 does not isolate those frames'));
    decisions.push(manual('packaged pilot capture comparison', 'the reconstructed composition and the legacy standalone figures do not establish packaged pilot paired timing'));
  }
  const timings = [...a, ...expected.flatMap(lanes)];
  const reported = ['a', ...expected].every(lane => nine(lanes(lane))) && timings.every(run => finite(run.firstFrameMs) && finite(run.cpuP99Ms) && finite(run.frameP99Ms));
  directCheck('first-frame and capped p99 reported', reported ? true : undefined,
    Object.fromEntries(['a', ...expected].map(lane => [lane, lanes(lane).map(run =>
      ({ firstFrameMs: run.firstFrameMs, warmedCpuP99Ms: run.cpuP99Ms, cappedP99FrameIntervalMs: run.frameP99Ms }))])));
  decisions.push(manual('zero steady-state allocations', 'attach workload- and revision-specific allocation evidence'),
    manual('0.6.0 off-state parity and acceptance fixtures', 'attach the separate image, pass, pipeline and memory checks and acceptance fixture results'));
  const status = aggregate(decisions);
  return { case: name, backend, status, timingStatus, scope: isM5 ? 'release-machine' : report ? 'supplementary' : 'missing',
    provenance: report && { revision: report.revision, harnessRevision: report.harnessRevision, baselineRevision: report.baselineRevision,
      chrome: report.chrome, hardware: report.hardware, glRenderer: report.glRenderer, platform: report.platform, cpu: report.cpu,
      pixi: report.pixi, pixiSha256: report.pixiSha256, pixiFilters: report.pixiFilters, aaProtocol: report.aaProtocol },
    decisions };
}
