// A Chrome that is already running and listens for remote debugging, as a target of tools/shot.ts, tools/gpu-pass.ts
// and tools/bench.ts: any Chrome given by --cdp <endpoint>, or the phone's Chrome behind adb's forward
// (--device android[:<serial>], tools/device/adb.ts). The tools never close such a browser: they open tabs of their
// own and close only those.
//
// What a result says about the device (`device` in the report): the model, Android version and system on chip from
// getprop (adb only; for --cdp the browser's own report, labelled so), Chrome's version, and from a page served by
// the run's server (a secure context, as navigator.gpu needs) the WebGPU adapter with its features and the limits the
// engine reads, the WebGL 2 renderer with its extensions and limits, the compressed-texture families each backend
// offers, whether WebGL 2 renders to and reads back float colour (EXT_color_buffer_float, tried for real), the device
// pixel ratio and the screen. Battery and thermal state come from dumpsys around each run.
import { setTimeout as sleep } from 'node:timers/promises';
import { Cdp } from '../cdp.ts';
import { AndroidDevice, type AndroidFacts, type DeviceSnapshot } from './adb.ts';

export interface Endpoint {
  /** http://host:port, where /json/version answers. */
  http: string;
  /** The browser's WebSocket when given directly. */
  ws: string | null;
}

/** `9222`, `host:9222`, `http://host:9222`, or a browser WebSocket URL `ws://host:9222/devtools/browser/<id>`. */
export function parseEndpoint(value: string): Endpoint {
  const text = value.trim();
  if (/^\d+$/.test(text)) return { http: `http://127.0.0.1:${text}`, ws: null };
  if (/^wss?:\/\//.test(text)) {
    const ws = new URL(text);
    return { http: `${ws.protocol === 'wss:' ? 'https' : 'http'}://${ws.host}`, ws: text };
  }
  let url: URL;
  try { url = new URL(/^https?:\/\//.test(text) ? text : `http://${text}`); } catch { url = new URL('http://invalid'); }
  if (!url.port) throw new Error(`--cdp ${value}: expected a DevTools address such as 127.0.0.1:9222`);
  return { http: url.origin, ws: null };
}

export interface RemoteBrowser {
  cdp: Cdp;
  /** http://host:port. */
  endpoint: string;
  /** The browser WebSocket, reusable for another connection while the browser runs. */
  ws: string;
  /** Browser.getVersion's product, e.g. Chrome/131.0.6778.39. */
  product: string;
  userAgent: string;
}

/** Connects to a running Chrome's browser target. */
export async function connectEndpoint(value: string, timeoutMs = 10000): Promise<RemoteBrowser> {
  const endpoint = parseEndpoint(value);
  let ws = endpoint.ws;
  if (!ws) {
    let version: { webSocketDebuggerUrl?: unknown };
    try {
      const response = await fetch(`${endpoint.http}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      version = await response.json() as { webSocketDebuggerUrl?: unknown };
    } catch (error) {
      throw new Error(`No DevTools endpoint answered at ${endpoint.http}/json/version (${(error as Error).message}): start Chrome with --remote-debugging-port=<port> and a --user-data-dir of its own, or check the forwarded port`);
    }
    if (typeof version.webSocketDebuggerUrl !== 'string') throw new Error(`${endpoint.http}/json/version names no browser WebSocket (webSocketDebuggerUrl)`);
    // The browser names its own host and port; through a forwarded port only the address asked for reaches it.
    const advertised = new URL(version.webSocketDebuggerUrl);
    const requested = new URL(endpoint.http);
    ws = `${requested.protocol === 'https:' ? 'wss' : 'ws'}://${requested.host}${advertised.pathname}${advertised.search}`;
  }
  const cdp = await connectSocket(ws, timeoutMs);
  try {
    const v = await cdp.send('Browser.getVersion', {}, undefined, timeoutMs);
    return { cdp, endpoint: endpoint.http, ws, product: String(v.product ?? ''), userAgent: String(v.userAgent ?? '') };
  } catch (error) {
    cdp.close();
    throw error;
  }
}

/** A DevTools connection to `ws`, refused after `timeoutMs`. */
export async function connectSocket(ws: string, timeoutMs = 10000): Promise<Cdp> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    return await Cdp.connect(ws, signal);
  } catch (error) {
    if (!signal.aborted) throw error;
    throw new Error(`No DevTools connection to ${ws} within ${timeoutMs / 1000} s`);
  }
}

/** WebGPU limits the engine reads or asks the device for (src/gpu/gpu.ts, src/render). */
export const ENGINE_LIMITS = [
  'maxBufferSize', 'maxStorageBufferBindingSize', 'maxUniformBufferBindingSize', 'maxTextureDimension2D',
  'maxTextureDimension3D', 'maxTextureArrayLayers', 'maxSampledTexturesPerShaderStage', 'maxColorAttachments',
] as const;

/**
 * Evaluated in a page of the run's origin: what the browser offers on this device. The WebGL 2 context is lost and
 * no WebGPU device is created, so the page under test starts on a clean GPU process state.
 */
export const FACTS_PROBE = `(async () => {
  const facts = {
    secureContext: isSecureContext, userAgent: navigator.userAgent, uaData: null,
    hardwareConcurrency: navigator.hardwareConcurrency ?? null, deviceMemory: navigator.deviceMemory ?? null,
    display: {
      devicePixelRatio, viewport: { width: innerWidth, height: innerHeight },
      screen: { width: screen.width, height: screen.height, orientation: screen.orientation?.type ?? null },
    },
    webgpu: null, webgl2: null,
  };
  try {
    facts.uaData = navigator.userAgentData
      ? await navigator.userAgentData.getHighEntropyValues(['model', 'platformVersion', 'fullVersionList', 'architecture'])
      : null;
  } catch { /* not offered */ }
  if (!navigator.gpu) facts.webgpu = { available: false, reason: isSecureContext ? 'navigator.gpu is missing' : 'not a secure context' };
  else {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) facts.webgpu = { available: false, reason: 'requestAdapter returned null' };
      else {
        const i = adapter.info ?? {};
        const limits = {};
        for (const name of ${JSON.stringify(ENGINE_LIMITS)}) limits[name] = adapter.limits[name] ?? null;
        facts.webgpu = {
          available: true, vendor: i.vendor ?? '', architecture: i.architecture ?? '', device: i.device ?? '', description: i.description ?? '',
          fallback: !!(i.isFallbackAdapter ?? adapter.isFallbackAdapter), features: [...adapter.features].sort(), limits,
        };
      }
    } catch (error) { facts.webgpu = { available: false, reason: String(error) }; }
  }
  const gl = document.createElement('canvas').getContext('webgl2');
  if (!gl) facts.webgl2 = { available: false };
  else {
    const extensions = (gl.getSupportedExtensions() ?? []).slice().sort();
    const debug = gl.getExtension('WEBGL_debug_renderer_info');
    const p = name => { const v = gl.getParameter(gl[name]); return v && typeof v === 'object' ? Array.from(v) : v; };
    const floatColor = extensions.includes('EXT_color_buffer_float') && !!gl.getExtension('EXT_color_buffer_float');
    const readback = internal => {
      const texture = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texStorage2D(gl.TEXTURE_2D, 1, internal, 1, 1);
      const framebuffer = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, texture, 0);
      const complete = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
      let values = null, error = gl.getError();
      if (complete) {
        gl.clearColor(0.25, 1.5, -2, 0.125);
        gl.clear(gl.COLOR_BUFFER_BIT);
        const pixel = new Float32Array(4);
        gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, pixel);
        error = gl.getError();
        values = Array.from(pixel);
      }
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.deleteFramebuffer(framebuffer);
      gl.deleteTexture(texture);
      const ok = complete && error === 0 && values[0] === 0.25 && values[1] === 1.5 && values[2] === -2 && values[3] === 0.125;
      return { complete, glError: error, values, ok };
    };
    facts.webgl2 = {
      available: true, vendor: p('VENDOR'), renderer: p('RENDERER'),
      unmaskedVendor: debug ? gl.getParameter(debug.UNMASKED_VENDOR_WEBGL) : null,
      unmaskedRenderer: debug ? gl.getParameter(debug.UNMASKED_RENDERER_WEBGL) : null,
      version: p('VERSION'), shadingLanguage: p('SHADING_LANGUAGE_VERSION'), extensions,
      limits: {
        maxTextureSize: p('MAX_TEXTURE_SIZE'), max3dTextureSize: p('MAX_3D_TEXTURE_SIZE'), maxArrayTextureLayers: p('MAX_ARRAY_TEXTURE_LAYERS'),
        maxRenderbufferSize: p('MAX_RENDERBUFFER_SIZE'), maxViewportDims: p('MAX_VIEWPORT_DIMS'), maxSamples: p('MAX_SAMPLES'),
        maxDrawBuffers: p('MAX_DRAW_BUFFERS'), maxTextureImageUnits: p('MAX_TEXTURE_IMAGE_UNITS'),
        maxVertexUniformVectors: p('MAX_VERTEX_UNIFORM_VECTORS'), maxFragmentUniformVectors: p('MAX_FRAGMENT_UNIFORM_VECTORS'),
        maxUniformBlockSize: p('MAX_UNIFORM_BLOCK_SIZE'),
      },
      floatReadback: {
        colorBufferFloat: extensions.includes('EXT_color_buffer_float'),
        colorBufferHalfFloat: extensions.includes('EXT_color_buffer_half_float'),
        rgba32f: floatColor ? readback(gl.RGBA32F) : null,
        rgba16f: floatColor ? readback(gl.RGBA16F) : null,
      },
    };
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
  return facts;
})()`;

export interface FloatProbe { complete: boolean; glError: number; values: number[] | null; ok: boolean }

/** What FACTS_PROBE returns (fields as the browser gave them). */
export interface BrowserFacts {
  secureContext: boolean;
  userAgent: string;
  uaData: { model?: string; platform?: string; platformVersion?: string; mobile?: boolean; architecture?: string; fullVersionList?: { brand: string; version: string }[] } | null;
  hardwareConcurrency: number | null;
  deviceMemory: number | null;
  display: { devicePixelRatio: number; viewport: { width: number; height: number }; screen: { width: number; height: number; orientation: string | null } };
  webgpu: {
    available: boolean; reason?: string; vendor?: string; architecture?: string; device?: string; description?: string;
    fallback?: boolean; features?: string[]; limits?: Record<string, number | null>;
  } | null;
  webgl2: {
    available: boolean; vendor?: string; renderer?: string; unmaskedVendor?: string | null; unmaskedRenderer?: string | null;
    version?: string; shadingLanguage?: string; extensions?: string[]; limits?: Record<string, unknown>;
    floatReadback?: { colorBufferFloat: boolean; colorBufferHalfFloat: boolean; rgba32f: FloatProbe | null; rgba16f: FloatProbe | null };
  } | null;
}

/** Opens a tab on `url` (a page of the run's own origin), evaluates FACTS_PROBE there and closes the tab. */
export async function browserFacts(cdp: Cdp, url: string, timeoutMs = 30000): Promise<BrowserFacts> {
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  try {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
    await cdp.send('Page.enable', {}, sessionId);
    let off = (): void => {};
    const loaded = new Promise<void>(resolve => {
      off = cdp.on(event => { if (event.sessionId === sessionId && event.method === 'Page.loadEventFired') resolve(); });
    });
    await cdp.send('Page.navigate', { url }, sessionId);
    const timer = sleep(timeoutMs, 'timeout' as const, { ref: false });
    const settled = await Promise.race([loaded, timer]);
    off();
    if (settled === 'timeout') throw new Error(`the facts page ${url} did not load within ${timeoutMs / 1000} s`);
    const reply = await Promise.race([
      cdp.send('Runtime.evaluate', { expression: FACTS_PROBE, awaitPromise: true, returnByValue: true }, sessionId),
      sleep(timeoutMs, null, { ref: false }),
    ]);
    if (reply === null) throw new Error(`the device facts probe did not finish within ${timeoutMs / 1000} s`);
    if (reply.exceptionDetails) throw new Error(`the device facts probe threw: ${reply.exceptionDetails.exception?.description ?? reply.exceptionDetails.text}`);
    return reply.result.value as BrowserFacts;
  } finally {
    await cdp.send('Target.closeTarget', { targetId }, undefined, 2000).catch(() => {});
  }
}

export type Family = 'bc' | 'astc' | 'etc2';
export const FAMILIES: readonly Family[] = ['bc', 'astc', 'etc2'];
/** What each backend needs to sample a family, as the engine and examples/compressed-check ask for it. */
export const WEBGPU_FEATURE: Readonly<Record<Family, string>> = { bc: 'texture-compression-bc', astc: 'texture-compression-astc', etc2: 'texture-compression-etc2' };
export const WEBGL_EXTENSIONS: Readonly<Record<Family, readonly string[]>> = {
  bc: ['EXT_texture_compression_bptc', 'EXT_texture_compression_rgtc'], astc: ['WEBGL_compressed_texture_astc'], etc2: ['WEBGL_compressed_texture_etc'],
};

/** Whether `backend` samples `family` on this device; null when the backend is not there. */
export function offers(facts: BrowserFacts, backend: 'webgpu' | 'webgl2', family: Family): boolean | null {
  if (backend === 'webgpu') return facts.webgpu?.available ? (facts.webgpu.features ?? []).includes(WEBGPU_FEATURE[family]) : null;
  return facts.webgl2?.available ? WEBGL_EXTENSIONS[family].every(e => (facts.webgl2!.extensions ?? []).includes(e)) : null;
}

export interface Compression {
  webgpu: Record<Family, boolean> | null;
  /** bc, astc and etc2 as the engine uses them, and the older families the browser lists. */
  webgl2: (Record<Family, boolean> & { s3tc: boolean; etc1: boolean; pvrtc: boolean }) | null;
}

export function compression(facts: BrowserFacts): Compression {
  const of = (backend: 'webgpu' | 'webgl2'): Record<Family, boolean> | null => offers(facts, backend, 'bc') === null ? null
    : { bc: offers(facts, backend, 'bc')!, astc: offers(facts, backend, 'astc')!, etc2: offers(facts, backend, 'etc2')! };
  const gl = of('webgl2'), ext = facts.webgl2?.extensions ?? [];
  return {
    webgpu: of('webgpu'),
    webgl2: gl && { ...gl, s3tc: ext.includes('WEBGL_compressed_texture_s3tc'), etc1: ext.includes('WEBGL_compressed_texture_etc1'), pvrtc: ext.includes('WEBGL_compressed_texture_pvrtc') },
  };
}

/** The answer to "is WebGL 2 float readback missing": the extension, and whether a float target read back exactly. */
export function floatReadback(facts: BrowserFacts): { offered: boolean | null; works: boolean | null; detail: string } {
  const f = facts.webgl2?.floatReadback;
  if (!facts.webgl2?.available || !f) return { offered: null, works: null, detail: 'no WebGL 2 context' };
  if (!f.colorBufferFloat) {
    return { offered: false, works: false, detail: f.colorBufferHalfFloat ? 'EXT_color_buffer_float is missing (EXT_color_buffer_half_float is offered)' : 'EXT_color_buffer_float is missing' };
  }
  const works = f.rgba32f?.ok === true && f.rgba16f?.ok === true;
  return {
    offered: true, works,
    detail: works ? 'EXT_color_buffer_float is offered; RGBA32F and RGBA16F targets read back exactly'
      : `EXT_color_buffer_float is offered, but a float target did not read back: RGBA32F ${JSON.stringify(f.rgba32f)}, RGBA16F ${JSON.stringify(f.rgba16f)}`,
  };
}

/** What a remote run reports about its device (`device` in tools/shot.ts's result). */
export interface DeviceReport {
  /** android: from adb and the browser; browser: from the browser alone (--cdp). */
  source: 'android' | 'browser';
  label: string;
  android: AndroidFacts | null;
  chrome: string;
  browser: BrowserFacts;
  compression: Compression;
  floatReadback: ReturnType<typeof floatReadback>;
  thermal: { before: DeviceSnapshot | null; after: DeviceSnapshot | null };
}

/** One line naming the device: from getprop for a phone, from the browser's own report (so labelled) for --cdp. */
export function deviceLabel(android: AndroidFacts | null, browser: BrowserFacts, chrome: string): string {
  if (android) {
    const name = [android.manufacturer, android.model].filter(Boolean).join(' ') || android.serial;
    return `${name} (Android ${android.android || '?'}${android.soc ? `, ${android.soc}` : ''}; ${chrome})${android.emulator ? ', emulator: its GPU results are not evidence' : ''}`;
  }
  const ua = browser.uaData;
  const name = ua?.model || ua?.platform || 'unknown device';
  return `${name}${ua?.platformVersion ? ` ${ua.platformVersion}` : ''} as the browser reports it (${chrome})`;
}

export function deviceReport(android: AndroidFacts | null, browser: BrowserFacts, chrome: string, before: DeviceSnapshot | null): DeviceReport {
  return {
    source: android ? 'android' : 'browser', label: deviceLabel(android, browser, chrome), android, chrome, browser,
    compression: compression(browser), floatReadback: floatReadback(browser), thermal: { before, after: null },
  };
}

export type TargetSpec = { kind: 'local' } | { kind: 'cdp'; endpoint: string } | { kind: 'android'; serial?: string };

/** --device android[:<serial>] and --cdp <endpoint>, as the tools take them. */
export function parseTarget(device: string | undefined, cdp: string | undefined): TargetSpec {
  if (device !== undefined && cdp !== undefined) throw new Error('Give either --device or --cdp, not both');
  if (cdp !== undefined) {
    parseEndpoint(cdp);
    return { kind: 'cdp', endpoint: cdp };
  }
  if (device === undefined) return { kind: 'local' };
  const m = /^android(?::(.+))?$/.exec(device);
  if (m) return m[1] ? { kind: 'android', serial: m[1] } : { kind: 'android' };
  if (/^ios(:|$)/.test(device)) throw new Error('--device ios: iOS is not covered yet; docs/development/gpu-testing.md, "Running on a phone", says what it would take');
  throw new Error(`--device ${device}: expected android or android:<serial> (the serial as \`adb devices\` lists it)`);
}

/** A remote target, ready for the tools: for a phone, adb's session (forward, kept awake) and getprop's facts. */
export interface OpenTarget {
  spec: Exclude<TargetSpec, { kind: 'local' }>;
  /** The DevTools address to connect to (through adb's forward for a phone). */
  endpoint: string;
  device: AndroidDevice | null;
  android: AndroidFacts | null;
}

/** For a phone: picks it, wakes it, starts Chrome if needed and forwards DevTools; close with `target.device.close()`. */
export async function openTarget(spec: Exclude<TargetSpec, { kind: 'local' }>, onDevice?: (device: AndroidDevice) => void): Promise<OpenTarget> {
  if (spec.kind === 'cdp') return { spec, endpoint: spec.endpoint, device: null, android: null };
  const device = await AndroidDevice.open({ serial: spec.serial });
  onDevice?.(device);
  try {
    await device.keepAwake();
    await device.ensureChrome();
    const port = await device.forwardDevtools();
    return { spec, endpoint: `127.0.0.1:${port}`, device, android: await device.facts() };
  } catch (error) {
    // When the caller retained the device, its single cleanup also reports rollback failures.
    if (!onDevice) await device.close();
    throw error;
  }
}
