// Development server for dist/ that frames pages the way restrictive hosts embed
// games, so pages are tested inside a realistic sandbox.
//
//   node tools/serve.ts [--port 4180] [--mode opaque|origin|plain] [--root dist]
//                       [--ranges media|all] [--connects host,host] [--quiet]
//
// Modes:
//   opaque  strict sandbox (default). A shell page frames
//           /_frame/{per-launch key}/<page> on its own origin with
//           sandbox="allow-scripts allow-forms allow-presentation allow-downloads",
//           so the frame's origin is opaque ("null"): no storage, workers only
//           from blob: URLs (and those are not secure contexts), every request
//           cross-origin, and a CSP that allows only the launch directory.
//   origin  dedicated-origin sandbox. The frame runs on its own origin
//           http://<label>.frames.localhost:<port> with allow-same-origin, and
//           every file needs the partitioned launch cookie set by /_launch/<ticket>.
//   plain   dist/ served directly: no shell, no CSP, ranges on every file.
//
// In opaque and origin modes files are sent with Cache-Control: no-store, so
// nothing is reused from the HTTP cache, and Range is honoured only for audio/*
// and video/* types. A pack (.bin, application/octet-stream) requested with a
// Range header therefore comes back whole with status 200, as from a host that
// serves ranges for media only. `--ranges all` lifts that, for testing a
// range-reading path. Ignored ranges are counted in the request stats.
//
// GET /_serve/stats returns the request counts as JSON (`?reset=1` clears them).
import { createServer, type IncomingMessage, type ServerResponse, type Server as HttpServer } from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export type ServeMode = 'opaque' | 'origin' | 'plain';
export const SERVE_MODES: readonly ServeMode[] = ['opaque', 'origin', 'plain'];

export interface ServeOptions {
  root: string;
  mode: ServeMode;
  /** 0 picks a free port. */
  port?: number;
  /** Opt-in isolation for local top-level timing experiments. */
  isolatedClock?: boolean;
  /** 'media' (default): ranges only for audio and video types. */
  ranges?: 'media' | 'all';
  /** Extra hosts the framed page may load from and connect to, added to its CSP. */
  connects?: readonly string[];
  /** Called once per request. */
  onRequest?: (line: RequestLine) => void;
}

export interface RequestLine {
  method: string;
  host: string;
  /** Path relative to the root for served files, `shell:/…` for the shell. */
  path: string;
  status: number;
  bytes: number;
  range: string | null;
  rangeIgnored: boolean;
  dest: string | null;
  cookie: boolean;
}

export interface RequestStats {
  total: number;
  bytes: number;
  /** Range requests answered with the whole file (non-media types, unless `ranges` is 'all'). */
  ignoredRanges: number;
  byStatus: Record<string, number>;
  /** Served files only: requests and bytes per path. */
  files: Record<string, { requests: number; bytes: number }>;
}

export interface ServeHandle {
  mode: ServeMode;
  port: number;
  root: string;
  /** The address a browser opens for `page` (a path inside root) with extra query parameters. */
  pageUrl(page: string, params?: string): string;
  /** Origin of the frame documents ("null" in the browser for opaque mode). */
  frameOrigin(): string;
  stats(): RequestStats;
  resetStats(): void;
  close(): Promise<void>;
}

const ENGINE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SANDBOX_OPAQUE = 'allow-scripts allow-forms allow-presentation allow-downloads';
const SANDBOX_ORIGIN = 'allow-scripts allow-same-origin allow-forms allow-presentation allow-downloads';
const ALLOW = 'autoplay; encrypted-media; fullscreen; picture-in-picture';

// Types a strict host knows. Everything else, `.bin` packs included, is
// application/octet-stream.
const STRICT_TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', js: 'text/javascript', mjs: 'text/javascript', json: 'application/json',
  css: 'text/css', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  avif: 'image/avif', webp: 'image/webp', gif: 'image/gif', woff: 'font/woff', woff2: 'font/woff2',
  wasm: 'application/wasm', mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg',
};
// plain mode: a convenience superset.
const PLAIN_TYPES: Record<string, string> = {
  ...STRICT_TYPES, txt: 'text/plain; charset=utf-8', ico: 'image/x-icon', ttf: 'font/ttf', otf: 'font/otf',
  gltf: 'model/gltf+json', glb: 'model/gltf-binary', opus: 'audio/ogg', map: 'application/json',
};
const extension = (path: string): string => {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
};
export const strictMediaType = (path: string): string => STRICT_TYPES[extension(path)] ?? 'application/octet-stream';
const plainMediaType = (path: string): string => PLAIN_TYPES[extension(path)] ?? 'application/octet-stream';

type Range = { whole: true } | { unsatisfiable: true } | { first: number; last: number };

// One range only; a list of ranges gets the whole body. The header is `bytes = first - last` with
// optional spaces around each part, split by hand: one pattern for all of it
// (^\s*bytes\s*=\s*(\d*)\s*-\s*(\d*)\s*$) backtracks for time quadratic in the header's
// length, because a run of spaces can belong to the \s* on either side of an empty \d*.
// RFC 9110 §14.2 lets a server ignore a header it cannot use, so any other unit, and a range
// whose last position comes before its first (invalid by §14.1.1), also get the whole body.
export function rangeFor(header: string | undefined, length: number): Range {
  if (length === 0 || header === undefined || header.includes(',')) return { whole: true };
  const eq = header.indexOf('=');
  const dash = eq < 0 ? -1 : header.indexOf('-', eq + 1);
  if (dash < 0) return { whole: true };
  const unit = header.slice(0, eq).trim(), first = header.slice(eq + 1, dash).trim(), last = header.slice(dash + 1).trim();
  if (unit.toLowerCase() !== 'bytes' || !/^[0-9]*$/.test(first) || !/^[0-9]*$/.test(last)) return { whole: true };
  if (!first && !last) return { unsatisfiable: true };
  const from = first ? Number(first) : null;
  const to = last ? Number(last) : null;
  if (from !== null && to !== null && to < from) return { whole: true };
  if (from !== null) return from < length ? { first: from, last: to === null ? length - 1 : Math.min(to, length - 1) } : { unsatisfiable: true };
  return to !== null && to > 0 ? { first: Math.max(0, length - to), last: length - 1 } : { unsatisfiable: true };
}

// The shell page's own headers: a strict document that may frame only itself and the frame host.
function shellHeaders(frameOrigins: string): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'microphone=(self), camera=(self), display-capture=(self)',
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; frame-src 'self' ${frameOrigins}; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'`,
    'Cache-Control': 'no-cache',
  };
}

// Strict sandbox. {origin} is the shell's origin, {files} the per-launch directory.
export function opaqueCsp(origin: string, key: string, external: string): string {
  const files = `${origin}/_frame/${key}/`;
  const frames = external === '' ? "'none'" : external;
  return `sandbox ${SANDBOX_OPAQUE}; default-src 'none'; ` +
    `script-src ${files} 'unsafe-inline' 'wasm-unsafe-eval' ${external}; ` +
    `style-src ${files} 'unsafe-inline' ${external}; img-src ${files} data: blob: ${external}; ` +
    `media-src ${files} blob: ${external}; font-src ${files} data: ${external}; ` +
    `connect-src ${files} ${external}; worker-src ${files} blob:; ` +
    `frame-src ${frames}; frame-ancestors ${origin}; base-uri 'none'; form-action 'none'; object-src 'none'`;
}

// Dedicated-origin sandbox. {origin} is the shell's origin.
export function originCsp(origin: string, external: string): string {
  return `default-src 'self' ${external}; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval' ${external}; style-src 'self' 'unsafe-inline' ${external}; img-src 'self' data: blob: ${external}; media-src 'self' blob: ${external}; worker-src 'self' blob:; frame-ancestors ${origin}; object-src 'none'; base-uri 'none'; form-action 'none'`;
}

interface Launch {
  key: string;
  ticket: string;
  ticketUsed: boolean;
  /** Origin of the shell that launched it. */
  origin: string;
  page: string;
  query: string;
}

const escapeHtml = (s: string): string => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

async function listPages(root: string): Promise<string[]> {
  const pages: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) await walk(path);
      else if (e.name.endsWith('.html')) pages.push(relative(root, path).split(sep).join('/'));
    }
  };
  await walk(root);
  return pages.sort();
}

export async function startServer(options: ServeOptions): Promise<ServeHandle> {
  const root = resolve(options.root);
  const mode = options.mode;
  if (!SERVE_MODES.includes(mode)) throw new Error(`serve: unknown mode '${mode}' (expected ${SERVE_MODES.join(', ')})`);
  if (options.isolatedClock && mode !== 'plain') throw new Error('serve: clock isolation requires plain mode');
  const isolationHeaders: Record<string, string> = options.isolatedClock
    ? { 'Cross-Origin-Opener-Policy': 'same-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' } : {};
  const allRanges = options.ranges === 'all' || mode === 'plain';
  const external = (options.connects ?? []).map(h => `https://${h}`).join(' ');
  // The frame host label: 48 hex digits derived from the root, so it is stable across runs.
  const label = createHash('sha256').update(root).digest('hex').slice(0, 48);
  const channel = randomUUID();
  const launches = new Map<string, Launch>();
  let port = 0;
  let stats: RequestStats = { total: 0, bytes: 0, ignoredRanges: 0, byStatus: {}, files: {} };

  const frameHost = (): string => `${label}.frames.localhost:${port}`;
  const remember = (launch: Launch): void => {
    launches.set(launch.key, launch);
    if (launches.size > 1000) launches.delete(launches.keys().next().value as string);
  };

  async function readFileIn(rel: string): Promise<Buffer | null> {
    const file = resolve(root, rel);
    if (file !== root && !file.startsWith(root + sep)) return null;
    try {
      if (!(await stat(file)).isFile()) return null;
      return await readFile(file);
    } catch { return null; }
  }

  type Sent = { status: number; bytes: number; rangeIgnored: boolean };

  function send(res: ServerResponse, status: number, headers: Record<string, string | string[]>, body: Buffer | string, head: boolean): Sent {
    const data = typeof body === 'string' ? Buffer.from(body) : body;
    res.writeHead(status, { ...headers, 'Content-Length': String(data.length) });
    res.end(head ? undefined : data);
    return { status, bytes: head ? 0 : data.length, rangeIgnored: false };
  }

  // Errors are problem+json, without any of the file headers.
  function problem(res: ServerResponse, status: number, head: boolean, detail?: string): Sent {
    const titles: Record<number, string> = { 403: 'Forbidden', 404: 'Not Found', 405: 'Method Not Allowed' };
    const extra: Record<string, string> = status === 405 ? { Allow: 'GET,HEAD' } : {};
    return send(res, status, { 'Content-Type': 'application/problem+json', ...extra },
      JSON.stringify({ status, title: titles[status] ?? 'Error', ...(detail ? { detail } : {}) }), head);
  }

  // A served file: ranges for media types only, or for every file when allRanges. Only a GET
  // reads Range (RFC 9110 §14.2), so a HEAD gets the whole file's headers.
  function asset(req: IncomingMessage, res: ServerResponse, headers: Record<string, string | string[]>, type: string, bytes: Buffer): Sent {
    const head = req.method === 'HEAD';
    const media = allRanges || type.startsWith('audio/') || type.startsWith('video/');
    const rangeHeader = req.headers.range;
    const range: Range = media && req.method === 'GET' && req.headers['if-range'] === undefined ? rangeFor(rangeHeader, bytes.length) : { whole: true };
    let status = 200;
    let body = bytes;
    if ('unsatisfiable' in range) {
      status = 416; headers['Content-Range'] = `bytes */${bytes.length}`; body = Buffer.alloc(0);
    } else if ('first' in range) {
      status = 206; headers['Content-Range'] = `bytes ${range.first}-${range.last}/${bytes.length}`;
      body = bytes.subarray(range.first, range.last + 1);
    }
    if (media) headers['Accept-Ranges'] = 'bytes';
    const sent = send(res, status, headers, body, head);
    sent.rangeIgnored = rangeHeader !== undefined && !media;
    return sent;
  }

  async function shell(req: IncomingMessage, res: ServerResponse, url: URL, head: boolean): Promise<Sent> {
    const origin = `http://${req.headers.host}`;
    const frameOrigins = mode === 'origin' ? `http://*.frames.localhost:${port}` : '';
    const page = url.searchParams.get('page');
    if (!page) {
      const links = (await listPages(root)).map(p => `<li><a href="/?page=${encodeURIComponent(p)}">${escapeHtml(p)}</a></li>`).join('');
      return send(res, 200, shellHeaders(frameOrigins),
        `<!doctype html><meta charset="utf-8"><title>Zorza.js (${mode})</title><body style="font:14px system-ui;margin:2rem">` +
        `<h1 style="font-size:1.2rem">${escapeHtml(root)} — ${mode} mode</h1><ul>${links || '<li>no .html pages (run node tools/build.ts)</li>'}</ul>`, head);
    }
    const rest = new URLSearchParams(url.searchParams);
    rest.delete('page');
    const query = rest.toString();
    const launch: Launch = { key: randomUUID(), ticket: randomUUID(), ticketUsed: false, origin, page: page.replace(/^\/+/, ''), query };
    remember(launch);
    // A frame on the shell's own origin carries a per-launch nonce in its hash.
    const src = mode === 'opaque'
      ? `${origin}/_frame/${launch.key}/${encodeURI(launch.page)}${query ? '?' + query : ''}#launch=${randomUUID()}`
      : `http://${frameHost()}/_launch/${launch.ticket}`;
    const sandbox = mode === 'opaque' ? SANDBOX_OPAQUE : SANDBOX_ORIGIN;
    return send(res, 200, shellHeaders(frameOrigins),
      `<!doctype html><html lang="en"><meta charset="utf-8"><title>Zorza.js shell (${mode})</title>` +
      `<style>html,body{margin:0;height:100%;overflow:hidden;background:#000}iframe{position:fixed;inset:0;width:100%;height:100%;border:0;display:block}</style>` +
      `<iframe title="Page" src="${escapeHtml(src)}" sandbox="${sandbox}" allow="${ALLOW}" referrerpolicy="no-referrer"></iframe></html>`, head);
  }

  async function opaqueFile(req: IncomingMessage, res: ServerResponse, path: string, head: boolean): Promise<Sent & { file?: string }> {
    const m = /^\/_frame\/([^/]+)\/(.*)$/.exec(path);
    if (!m) return problem(res, 404, head);
    // Service workers and shared workers are refused, as a strict host does.
    const dest = req.headers['sec-fetch-dest'];
    if (req.headers['service-worker'] !== undefined || dest === 'serviceworker' || dest === 'sharedworker') return problem(res, 403, head);
    const launch = launches.get(m[1]);
    if (!launch) return problem(res, 403, head);
    const bytes = m[2] ? await readFileIn(m[2]) : null;
    if (!bytes) return { ...problem(res, 404, head), file: m[2] };
    const type = strictMediaType(m[2]);
    return { ...asset(req, res, {
      'Content-Type': type,
      'Access-Control-Allow-Origin': '*',
      'Content-Security-Policy': opaqueCsp(launch.origin, launch.key, external),
      'Referrer-Policy': 'strict-origin',
      'Cache-Control': 'no-store',
      // Sent twice, as when a proxy repeats an application server's header.
      'X-Content-Type-Options': ['nosniff', 'nosniff'],
      'Permissions-Policy': 'microphone=(), camera=(), display-capture=()',
    }, type, bytes), file: m[2] };
  }

  async function originFile(req: IncomingMessage, res: ServerResponse, path: string, head: boolean): Promise<Sent & { file?: string }> {
    const start = /^\/_launch\/(.+)$/.exec(path);
    if (start) {
      const launch = [...launches.values()].find(l => l.ticket === start[1] && !l.ticketUsed);
      if (!launch) return problem(res, 403, head);
      launch.ticketUsed = true;
      // The ticket is single-use: it sets the launch cookie and redirects to the page.
      res.writeHead(302, {
        Location: `/${encodeURI(launch.page)}${launch.query ? '?' + launch.query : ''}`,
        'Set-Cookie': `__Host-zorza-frame-${channel}=${launch.key}; Path=/; Secure; HttpOnly; SameSite=None; Partitioned`,
        'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Length': '0',
      });
      res.end();
      return { status: 302, bytes: 0, rangeIgnored: false };
    }
    // The launch cookie is the only credential.
    const values = new Set((req.headers.cookie ?? '').split(';').map(p => p.trim()).filter(p => p.startsWith('__Host-zorza-frame-')).map(p => p.slice(p.indexOf('=') + 1)));
    const launch = [...values].map(v => launches.get(v)).find(l => l !== undefined);
    if (!launch) return problem(res, 403, head);
    const rel = path === '/' ? 'index.html' : path.slice(1);
    const bytes = await readFileIn(rel);
    if (!bytes) return { ...problem(res, 404, head), file: rel };
    const type = strictMediaType(rel);
    return { ...asset(req, res, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'Content-Security-Policy': originCsp(launch.origin, external),
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'strict-origin-when-cross-origin',
      'Permissions-Policy': 'camera=(), microphone=(), display-capture=()',
    }, type, bytes), file: rel };
  }

  async function plainFile(req: IncomingMessage, res: ServerResponse, path: string, head: boolean): Promise<Sent & { file?: string }> {
    const rel = path.slice(1);
    if (rel === '') {
      const links = (await listPages(root)).map(p => `<li><a href="/${encodeURI(p)}">${escapeHtml(p)}</a></li>`).join('');
      return send(res, 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' },
        `<!doctype html><meta charset="utf-8"><title>Zorza.js (plain)</title><body style="font:14px system-ui;margin:2rem"><ul>${links}</ul>`, head);
    }
    const bytes = await readFileIn(rel);
    if (!bytes) {
      if (rel === 'favicon.ico') return send(res, 204, {}, '', head);
      return { ...problem(res, 404, head), file: rel };
    }
    const type = plainMediaType(rel);
    return { ...asset(req, res, { 'Content-Type': type, 'Cache-Control': 'no-store', ...isolationHeaders }, type, bytes), file: rel };
  }

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    let path: string;
    try { path = decodeURIComponent(url.pathname); } catch { path = url.pathname; }
    const host = (req.headers.host ?? '').toLowerCase();
    const head = req.method === 'HEAD';
    if (path === '/_serve/stats') {
      const body = JSON.stringify(stats, null, 1);
      if (url.searchParams.has('reset')) stats = { total: 0, bytes: 0, ignoredRanges: 0, byStatus: {}, files: {} };
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(body);
      return;
    }
    let sent: Sent & { file?: string };
    let kind: 'file' | 'shell' = 'file';
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      // GET and HEAD only, so a CORS preflight gets 405.
      sent = problem(res, 405, false);
    } else if (mode === 'plain') {
      sent = await plainFile(req, res, path, head);
    } else if (mode === 'origin' && host === frameHost()) {
      sent = await originFile(req, res, path, head);
    } else if (path.startsWith('/_frame/')) {
      sent = mode === 'opaque' ? await opaqueFile(req, res, path, head) : problem(res, 403, head);
    } else if (path === '/favicon.ico') {
      kind = 'shell';
      sent = send(res, 204, {}, '', head);
    } else {
      kind = 'shell';
      sent = await shell(req, res, url, head);
    }
    const name = kind === 'shell' ? `shell:${path}` : (sent.file ?? path);
    stats.total++;
    stats.bytes += sent.bytes;
    stats.byStatus[sent.status] = (stats.byStatus[sent.status] ?? 0) + 1;
    if (sent.rangeIgnored) stats.ignoredRanges++;
    if (kind === 'file') {
      const f = stats.files[name] ??= { requests: 0, bytes: 0 };
      f.requests++;
      f.bytes += sent.bytes;
    }
    options.onRequest?.({
      method: req.method ?? '', host, path: name, status: sent.status, bytes: sent.bytes,
      range: req.headers.range ?? null, rangeIgnored: sent.rangeIgnored,
      dest: (req.headers['sec-fetch-dest'] as string | undefined) ?? null, cookie: /__Host-zorza-frame-/.test(req.headers.cookie ?? ''),
    });
  }

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    handle(req, res).catch(error => {
      try { res.writeHead(500, { 'Content-Type': 'text/plain' }); res.end(String(error)); } catch { /* already sent */ }
    });
  };
  // Chrome resolves localhost and *.localhost to both loopback families.
  const v4: HttpServer = createServer(listener);
  const v6: HttpServer = createServer(listener);
  await new Promise<void>((ok, fail) => { v4.once('error', fail); v4.listen(options.port ?? 0, '127.0.0.1', () => ok()); });
  port = (v4.address() as { port: number }).port;
  await new Promise<void>(ok => { v6.once('error', () => ok()); v6.listen(port, '::1', () => ok()); });

  return {
    mode, port, root,
    pageUrl(page: string, params = ''): string {
      const clean = page.replace(/^\/+/, '');
      const q = params.replace(/^[?&]+/, '');
      if (mode === 'plain') return `http://localhost:${port}/${encodeURI(clean)}${q ? '?' + q : ''}`;
      return `http://localhost:${port}/?page=${encodeURIComponent(clean)}${q ? '&' + q : ''}`;
    },
    frameOrigin: () => mode === 'origin' ? `http://${frameHost()}` : `http://localhost:${port}`,
    stats: () => structuredClone(stats),
    resetStats: () => { stats = { total: 0, bytes: 0, ignoredRanges: 0, byStatus: {}, files: {} }; },
    close: () => Promise.all([v4, v6].map(s => new Promise<void>(ok => { s.closeAllConnections(); s.close(() => ok()); }))).then(() => undefined),
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      port: { type: 'string', default: '4180' },
      mode: { type: 'string', default: 'opaque' },
      root: { type: 'string', default: join(ENGINE_ROOT, 'dist') },
      ranges: { type: 'string', default: 'media' },
      connects: { type: 'string', default: '' },
      quiet: { type: 'boolean', default: false },
    },
  });
  const mode = values.mode as ServeMode;
  if (!SERVE_MODES.includes(mode)) throw new Error(`--mode must be one of ${SERVE_MODES.join(', ')}`);
  if (values.ranges !== 'media' && values.ranges !== 'all') throw new Error('--ranges must be media or all');
  const root = resolve(values.root);
  if (!(await stat(root).catch(() => null))?.isDirectory()) {
    console.error(`serve: ${root} does not exist; run node tools/build.ts first`);
    process.exit(1);
  }
  const server = await startServer({
    root, mode, port: Number(values.port), ranges: values.ranges,
    connects: values.connects ? values.connects.split(',').map(s => s.trim()).filter(Boolean) : [],
    onRequest: values.quiet ? undefined : l => console.log(`${l.status} ${l.method} ${l.path} ${l.bytes}B${l.range ? ` range=${l.range}${l.rangeIgnored ? ' (ignored: not a media type)' : ''}` : ''}`),
  });
  console.log(`serve: ${mode} mode, ${root}`);
  console.log(`serve: open http://localhost:${server.port}/  (stats: http://localhost:${server.port}/_serve/stats)`);
  if (mode === 'origin') console.log(`serve: frames run on ${server.frameOrigin()} (needs a browser that resolves *.localhost, e.g. Chrome)`);
  if (mode !== 'plain' && values.ranges === 'media') console.log('serve: Range is honoured only for audio/* and video/* (--ranges all to lift)');
  process.on('SIGINT', () => { void server.close().then(() => process.exit(0)); });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
