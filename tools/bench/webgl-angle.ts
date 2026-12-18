// Which ANGLE flags a WebGL 2 launch takes. The caller's flags stay as given when a browser started with them creates a
// WebGL 2 context; only when it creates none do they fall back to GL-backed ANGLE (`--use-angle=gl` in place of
// `--use-angle=vulkan`). Either way the renderer is printed. Measured with Chrome 158 on h3 (Xvfb, Radeon AI PRO R9700,
// 2026-12-17): Vulkan ANGLE gives a context on the Radeon (RADV), while GL ANGLE gives Mesa's llvmpipe, so a blanket
// switch to GL moved every WebGL row onto the CPU. Used by tools/bench.ts (and so by tools/bench/cross-engine.sh) and
// tools/size.ts. A timed row still refuses a software renderer (engines.ts softwareGlRenderer).
//
//   node tools/bench/webgl-angle.ts probe [flags…]   prints the WebGL 2 renderer of one launch with these flags
//   node tools/bench/webgl-angle.ts resolve           prints what a WebGL row would launch with under CHROME_FLAGS

import { spawn } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { CHROME, CHROME_FLAGS, CHROME_HEADLESS } from '../chrome.ts';
import { connectToChrome, removeProfile, stopChrome, type Cdp } from '../cdp.ts';
import { softwareGlRenderer } from './engines.ts';

/** The renderer of a WebGL 2 context made with these flags, or null when no context could be made. */
export type GlProbe = (flags: readonly string[]) => Promise<string | null>;

export interface WebGlFlags {
  /** The flags a WebGL row launches with. */
  flags: string[];
  /** The renderer a probe with those flags saw (null: not probed, or no context at all). */
  renderer: string | null;
  /** Whether the flags are the GL fallback rather than the caller's own. */
  fellBack: boolean;
  /** The software renderer it would draw on, which a timed row refuses (null: hardware, or not known). */
  software: string | null;
}

/** The caller's flags with GL-backed ANGLE in place of Vulkan, or null when they do not ask for Vulkan ANGLE. */
export function angleGlFallback(flags: readonly string[]): string[] | null {
  return flags.includes('--use-angle=vulkan') ? flags.map((f) => (f === '--use-angle=vulkan' ? '--use-angle=gl' : f)) : null;
}

/**
 * Decide a WebGL row's flags. Flags without Vulkan ANGLE have nothing to fall back to and are kept without a probe.
 * Otherwise the caller's flags are probed and kept when they make a context; when they make none and `fallback` is
 * allowed, the GL fallback is probed and taken, context or not (the launch itself then reports the failure).
 */
export async function decideWebGlFlags(flags: readonly string[], probe: GlProbe, fallback = true,
  log: (line: string) => void = console.log): Promise<WebGlFlags> {
  const alternative = angleGlFallback(flags);
  if (!alternative) return { flags: [...flags], renderer: null, fellBack: false, software: null };
  const own = await probe(flags);
  if (own !== null || !fallback) {
    log(own === null ? 'webgl: no WebGL 2 context with --use-angle=vulkan (no fallback asked)' : `webgl: --use-angle=vulkan draws on ${own}`);
    return { flags: [...flags], renderer: own, fellBack: false, software: softwareGlRenderer({ glRenderer: own }) };
  }
  const gl = await probe(alternative);
  log(`webgl: no WebGL 2 context with --use-angle=vulkan; --use-angle=gl ${gl === null ? 'makes none either' : `draws on ${gl}`}`);
  return { flags: alternative, renderer: gl, fellBack: true, software: softwareGlRenderer({ glRenderer: gl }) };
}

const RENDERER = `(() => {
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) return null;
  const debug = gl.getExtension('WEBGL_debug_renderer_info');
  return String(debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
})()`;

/** One launch of CHROME with `flags` (and the usual start-up flags): the renderer of a fresh WebGL 2 context. */
export const probeWebGl2: GlProbe = async (flags) => {
  const profile = await mkdtemp(join(tmpdir(), 'zorza-webgl-probe-'));
  const proc = spawn(CHROME, [...(CHROME_HEADLESS ? ['--headless=new'] : []), '--remote-debugging-port=0', `--user-data-dir=${profile}`,
    '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--window-size=320,240',
    ...flags, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let cdp: Cdp | undefined;
  try {
    cdp = (await connectToChrome(proc, profile)).cdp;
    const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    const reply = await cdp.send('Runtime.evaluate', { expression: RENDERER, returnByValue: true }, sessionId);
    const value = reply.result?.value;
    return typeof value === 'string' ? value : null;
  } finally {
    await stopChrome(proc, profile, cdp);
    await removeProfile(profile);
  }
};

const decided = new Map<string, Promise<WebGlFlags>>();
const settled = new Map<string, WebGlFlags>();

/** decideWebGlFlags once per flag set in this process, with a real launch as the probe. */
export function resolveWebGlFlags(flags: readonly string[], fallback = true, probe: GlProbe = probeWebGl2): Promise<WebGlFlags> {
  const key = `${fallback}\n${flags.join('\n')}`;
  let pending = decided.get(key);
  if (!pending) {
    pending = decideWebGlFlags(flags, probe, fallback).then((r) => { settled.set(key, r); return r; });
    decided.set(key, pending);
  }
  return pending;
}

/** The flags resolveWebGlFlags settled on for this flag set, or undefined while it has not run. */
export function settledWebGlFlags(flags: readonly string[], fallback = true): string[] | undefined {
  return settled.get(`${fallback}\n${flags.join('\n')}`)?.flags;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'probe') {
    const flags = rest.length ? rest : [...CHROME_FLAGS];
    const renderer = await probeWebGl2(flags);
    console.log(JSON.stringify({ chrome: CHROME, headless: CHROME_HEADLESS, flags, renderer, software: softwareGlRenderer({ glRenderer: renderer }) }));
  } else if (command === 'resolve') {
    console.log(JSON.stringify(await resolveWebGlFlags(CHROME_FLAGS)));
  } else {
    throw new Error('usage: webgl-angle.ts probe [flags…] | resolve');
  }
}
