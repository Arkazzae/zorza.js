// The schema of a snapshot. One walk refuses what is not version 1, naming the path, and returns a deep copy with its
// keys sorted: saveScene and restoreScene both go through it, so what one writes the other accepts, and the same
// scene gives the same bytes. Input may be hostile: only plain objects and arrays are read, never getters, and keys
// that would reach a prototype are refused.

import { fail } from '../core/assert.ts';
import { SNAPSHOT_FORMAT, SNAPSHOT_VERSION, type SceneSnapshot } from './types.ts';

type Check = (value: unknown, path: string) => unknown;

/** Longest list, longest string, deepest application data, longest JSON text. */
const MAX_ITEMS = 1_000_000, MAX_STRING = 65_536, MAX_DATA_DEPTH = 32, MAX_TEXT = 64 * 1024 * 1024;
const F32_MAX = 3.4028234663852886e38;
const FORBIDDEN = ['__proto__', 'constructor', 'prototype'];

function shown(v: unknown): string {
  if (typeof v === 'string') return JSON.stringify(v.length > 40 ? v.slice(0, 40) + '…' : v);
  if (v === null || v === undefined || typeof v === 'number' || typeof v === 'boolean') return String(v);
  return Array.isArray(v) ? 'an array' : typeof v === 'object' ? 'an object' : 'a ' + typeof v;
}

function bad(path: string, expected: string, v: unknown): never {
  return fail(`${path}: expected ${expected}, got ${shown(v)}`);
}

const num = (min = -F32_MAX, max = F32_MAX): Check => (v, p) =>
  typeof v === 'number' && v >= min && v <= max ? (v === 0 ? 0 : v)
    : bad(p, min === -F32_MAX && max === F32_MAX ? 'a finite float32 number' : `a number from ${min} to ${max}`, v);
const int = (min: number, max: number): Check => (v, p) =>
  Number.isInteger(v) && (v as number) >= min && (v as number) <= max ? v : bad(p, `a whole number from ${min} to ${max}`, v);
const str: Check = (v, p) => typeof v === 'string' && v.length <= MAX_STRING ? v : bad(p, 'a string', v);
const id: Check = (v, p) => typeof v === 'string' && v !== '' && v.length <= MAX_STRING && !FORBIDDEN.includes(v) ? v : bad(p, 'a name', v);
const bool: Check = (v, p) => typeof v === 'boolean' ? v : bad(p, 'true or false', v);
const oneOf = (...values: unknown[]): Check => (v, p) => values.includes(v) ? v : bad(p, values.map(shown).join(' or '), v);
const ref: Check = (v, p) => typeof v === 'number' ? int(0, 0xffffff)(v, p) : id(v, p);

/** A data property of a plain object or array: never a getter. */
function own(o: object, key: string | number, path: string): unknown {
  const d = Object.getOwnPropertyDescriptor(o, key);
  if (d === undefined) return undefined;
  return 'value' in d ? d.value : fail(`${path}: a getter or setter is not data`);
}

function plain(v: unknown, path: string): Record<string, unknown> {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return bad(path, 'an object', v);
  const proto = Object.getPrototypeOf(v);
  if (proto !== Object.prototype && proto !== null) fail(`${path}: a class instance is not data`);
  return v as Record<string, unknown>;
}

const list = (item: Check, length?: number): Check => (v, p) => {
  if (!Array.isArray(v)) return bad(p, 'an array', v);
  if (length === undefined ? v.length > MAX_ITEMS : v.length !== length) return fail(`${p}: expected ${length ?? 'at most ' + MAX_ITEMS} entries, got ${v.length}`);
  const out = new Array<unknown>(v.length);
  for (let i = 0; i < v.length; i++) out[i] = item(own(v, i, `${p}[${i}]`), `${p}[${i}]`);
  return out;
};

/** An object with exactly these fields; a name ending in '?' may be left out. */
function record(spec: Readonly<Record<string, Check>>): Check {
  const fields = Object.entries(spec)
    .map(([k, check]) => ({ key: k.replace('?', ''), optional: k.endsWith('?'), check }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
  const known = new Set(fields.map(f => f.key));
  return (v, p) => {
    const o = plain(v, p), out: Record<string, unknown> = {};
    for (const key of Object.keys(o)) if (!known.has(key) && own(o, key, `${p}.${key}`) !== undefined) fail(`${p}.${key}: no such field`);
    for (const { key, optional, check } of fields) {
      const value = own(o, key, `${p}.${key}`);
      if (value === undefined) {
        if (!optional) fail(`${p}.${key}: missing`);
      } else out[key] = check(value, `${p}.${key}`);
    }
    return out;
  };
}

/** An object of any names whose values pass `item`. */
const dictionary = (item: Check): Check => (v, p) => {
  const o = plain(v, p), keys = Object.keys(o).sort();
  if (keys.length > MAX_ITEMS) fail(`${p}: too many names`);
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (FORBIDDEN.includes(key)) fail(`${p}.${key}: the name is not allowed`);
    out[key] = item(own(o, key, `${p}.${key}`), `${p}.${key}`);
  }
  return out;
};

function data(v: unknown, p: string, depth: number): unknown {
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? (v === 0 ? 0 : v) : bad(p, 'a finite number', v);
  if (typeof v === 'string') return str(v, p);
  if (typeof v !== 'object') return bad(p, 'JSON data', v);
  if (depth >= MAX_DATA_DEPTH) fail(`${p}: deeper than ${MAX_DATA_DEPTH} levels, or a cycle`);
  const item: Check = (x, q) => data(x, q, depth + 1);
  return Array.isArray(v) ? list(item)(v, p) : dictionary(item)(v, p);
}

const vec = (n: number): Check => list(num(), n);
/** A packed node's movement: translation, scale, rotation quaternion. Its scale divides, so it is above zero. */
const movement: Check = (v, p) => {
  const out = vec(8)(v, p) as number[];
  return out[3] > 0 ? out : bad(`${p}[3]`, 'a scale above 0', out[3]);
};
const params: Check = dictionary((v, p) => Array.isArray(v) ? list(num())(v, p) : num()(v, p));
const scale: Check = (v, p) => Array.isArray(v) ? vec(3)(v, p) : num()(v, p);
const tags = list(id);
const refs = list(ref);
const euler: Check = (v, p) => {
  if (!Array.isArray(v) || v.length !== 4) return bad(p, '[x, y, z, order]', v);
  return [...v.slice(0, 3).map((x, i) => num()(x, `${p}[${i}]`)), oneOf('XYZ', 'YXZ', 'ZXY', 'ZYX', 'YZX', 'XZY')(v[3], `${p}[3]`)];
};

const lightFields = record({
  slot: int(0, 0xffff), 'name?': id, kind: oneOf('point', 'spot', 'directional'), color: vec(3), intensity: num(0),
  'position?': vec(3), 'direction?': vec(3), 'range?': num(0), 'radius?': num(0), 'innerAngle?': num(0, Math.PI), 'outerAngle?': num(0, Math.PI),
  layer: int(0, 0xffffffff), channels: int(0, 0xffffffff), castShadows: bool, visible: bool, 'tags?': tags,
});

const light: Check = (v, p) => {
  const out = lightFields(v, p) as Record<string, unknown>;
  if (out.kind === 'directional' && out.radius !== undefined) fail(`${p}.radius: a directional light has no radius`);
  return out;
};

const node = record({
  id, 'name?': str, 'parent?': id, position: vec(3), rotation: vec(4), 'euler?': euler, scale, visible: bool,
  'data?': (v, p) => data(v, p, 0), 'tags?': tags, 'mesh?': ref, 'model?': id, 'camera?': id, 'light?': int(0, 0xffff),
  'placement?': id, 'source?': int(0, 0xffffff), 'materials?': refs, 'variant?': id, 'tint?': vec(4), 'user?': vec(3),
  'uv?': vec(4), 'params?': params, 'castShadows?': bool, 'visibility?': int(1, 0xffffffff),
  'lightMask?': int(0, 0xffffffff), 'onParentRemoved?': oneOf('remove', 'detach'), 'morph?': list(list(num())),
  'parts?': list(record({ castShadows: bool, visibility: int(1, 0xffffffff), lightMask: int(0, 0xffffffff) })),
});

const part = record({
  mesh: ref, visible: bool, tint: vec(4), materials: refs, 'variant?': id, 'tags?': tags, 'position?': vec(3),
  'rotation?': vec(4), 'scale?': scale, 'morph?': list(num()),
});

const snapshot = record({
  format: oneOf(SNAPSHOT_FORMAT),
  version: oneOf(SNAPSHOT_VERSION),
  assets: list(record({ name: id, hash: (v, p) => typeof v === 'string' && /^sha256:[0-9a-f]{64}$/.test(v) ? v : bad(p, "'sha256:' and 64 hex digits", v) })),
  nodes: list(node),
  lights: list(light),
  cameras: list(record({
    name: id, projection: oneOf('perspective', 'orthographic'), fovY: num(0, Math.PI), near: num(0), height: num(0), far: num(0),
    'safeArea?': record({ x: num(0), y: num(0), width: num(0), height: num(0) }),
    'mask?': int(0, 0xffffffff),
    'position?': vec(3), 'target?': vec(3), 'up?': vec(3), 'aim?': vec(6), 'tags?': tags,
  })),
  placements: list(record({
    id, model: id,
    nodes: list(record({ source: int(0, 0xffffff), visible: bool, parts: list(part), 'light?': light, 'at?': movement })),
  })),
  blocks: list(record({ mesh: ref, capacity: int(1, MAX_ITEMS), count: int(0, MAX_ITEMS), transforms: list(num()) })),
  materials: list(record({
    material: ref, color: vec(3), alpha: num(0, 1), 'emissive?': vec(3), 'metallic?': num(0, 1), 'roughness?': num(0, 1),
    'normalScale?': num(), 'occlusionStrength?': num(0, 1), 'params?': params, 'variantOnly?': bool,
  })),
  screen: list(record({ name: id, params, 'enabled?': oneOf(false) })),
  'root?': id,
  'settings?': record({
    exposure: num(0), envIntensity: num(0), clearColor: list(num()), layers: list(num()),
    'fog?': record({ color: vec(3), density: num(0) }),
    lightCulling: oneOf('auto', 'flat', 'clustered'),
    ambient: record({ sky: vec(3), ground: vec(3), intensity: num(0), direction: vec(3) }),
  }),
  'post?': dictionary((v, p) => typeof v === 'boolean' || typeof v === 'string' ? v : num()(v, p)),
});

/** Refuses two entries of `items` with one `key`. */
function unique<T>(items: readonly T[], key: (item: T) => string | number, path: string, field: string): void {
  const seen = new Set<string | number>();
  items.forEach((item, i) => {
    const k = key(item);
    if (seen.has(k)) fail(`${path}[${i}].${field}: ${shown(k)} is used twice`);
    seen.add(k);
  });
}

/** The references between the parts of a snapshot whose shapes are already right. */
function links(s: SceneSnapshot): void {
  unique(s.assets, a => a.name, 'snapshot.assets', 'name');
  unique(s.nodes, n => n.id, 'snapshot.nodes', 'id');
  unique(s.lights, l => l.slot, 'snapshot.lights', 'slot');
  unique(s.cameras, c => c.name, 'snapshot.cameras', 'name');
  unique(s.placements, p => p.id, 'snapshot.placements', 'id');
  unique(s.materials, m => m.material, 'snapshot.materials', 'material');
  const byId = new Map(s.nodes.map(n => [n.id, n]));
  if (s.root === undefined) {
    if (s.settings === undefined) fail('snapshot.settings: missing');
  } else {
    const root = byId.get(s.root);
    if (root === undefined || root.parent !== undefined) fail(`snapshot.root: ${shown(s.root)} is not a node without a parent`);
    if (s.settings !== undefined || s.post !== undefined || s.screen.length > 0 || s.blocks.length > 0 || s.nodes.some(n => n !== root && n.parent === undefined)) {
      fail('snapshot.root: a subtree holds no scene settings, post settings, screen passes, blocks or second root');
    }
  }
  // Cycles first, so the message names one instead of the order it breaks. `done` keeps the walk linear.
  const done = new Set<string>();
  for (const start of s.nodes) {
    const chain = new Set<string>();
    for (let n: typeof start | undefined = start; n !== undefined && !done.has(n.id); n = n.parent === undefined ? undefined : byId.get(n.parent)) {
      if (chain.has(n.id)) fail(`snapshot.nodes: ${shown(n.id)} is its own ancestor (a cycle of parents)`);
      chain.add(n.id);
    }
    for (const k of chain) done.add(k);
  }
  const before = new Set<string>(), cameras = new Set(s.cameras.map(c => c.name)), linked = new Set<string>();
  const placements = new Map(s.placements.map(p => [p.id, new Set(p.nodes.map(n => n.source))]));
  s.placements.forEach((p, i) => unique(p.nodes, n => n.source, `snapshot.placements[${i}].nodes`, 'source'));
  s.nodes.forEach((n, i) => {
    const p = `snapshot.nodes[${i}]`;
    const kinds = ['mesh', 'model', 'camera', 'light', 'placement'].filter(k => (n as unknown as Record<string, unknown>)[k] !== undefined);
    if (kinds.length > 1) fail(`${p}: has ${kinds.join(' and ')}; a node is one object`);
    const instance = n.mesh !== undefined || n.model !== undefined;
    if (n.parent !== undefined) {
      const parent = byId.get(n.parent);
      if (parent === undefined) fail(`${p}.parent: no node ${shown(n.parent)}`);
      if (!before.has(n.parent)) fail(`${p}.parent: ${shown(n.parent)} must be listed before its child`);
      const parentKind = parent.mesh !== undefined || parent.model !== undefined ? 'instance'
        : parent.camera === undefined && parent.light === undefined && parent.placement === undefined ? 'group' : 'other';
      if (parentKind === 'other' || (parentKind === 'instance' && !instance)) fail(`${p}.parent: ${shown(n.parent)} takes no such child`);
    } else if (kinds.length === 1 && !instance) {
      fail(`${p}.parent: a ${kinds[0]} is listed only inside a group`);
    }
    if (n.camera !== undefined) {
      if (!cameras.has(n.camera)) fail(`${p}.camera: no camera ${shown(n.camera)}`);
      if (linked.has('c' + n.camera)) fail(`${p}.camera: ${shown(n.camera)} is in two groups`);
      linked.add('c' + n.camera);
    }
    if (n.light !== undefined) {
      if (n.light >= s.lights.length) fail(`${p}.light: no light ${n.light}`);
      if (linked.has('l' + n.light)) fail(`${p}.light: light ${n.light} is in two groups`);
      linked.add('l' + n.light);
    }
    if (n.placement !== undefined) {
      const sources = placements.get(n.placement) ?? fail(`${p}.placement: no placement ${shown(n.placement)}`);
      if (n.source === undefined || !sources.has(n.source)) fail(`${p}.source: the placement has no node ${n.source}`);
    } else if (n.source !== undefined) fail(`${p}.source: only a packed node has one`);
    before.add(n.id);
  });
  s.blocks.forEach((b, i) => {
    if (b.count > b.capacity) fail(`snapshot.blocks[${i}].count: more than the capacity ${b.capacity}`);
    if (b.transforms.length !== b.capacity * 8) fail(`snapshot.blocks[${i}].transforms: expected ${b.capacity * 8} numbers`);
  });
}

/** Version migrations: `migrations[v]` takes a snapshot of version v and returns one of a later version. */
export type SnapshotMigrations = Readonly<Record<number, (old: Record<string, unknown>) => Record<string, unknown>>>;

/**
 * The snapshot in `input` (an object, or its JSON text) as a checked copy with sorted keys. An older version goes
 * through `migrations` first; a newer one is refused.
 * @throws {EngineError} Naming the path of what is wrong.
 */
export function parseSnapshot(input: unknown, migrations: SnapshotMigrations = {}): SceneSnapshot {
  let value = input;
  if (typeof value === 'string') {
    if (value.length > MAX_TEXT) fail(`snapshot: the text is longer than ${MAX_TEXT} characters`);
    try { value = JSON.parse(value); }
    catch (e) { fail(`snapshot: not JSON (${(e as Error).message})`); }
  }
  let o = plain(value, 'snapshot');
  if (o.format !== SNAPSHOT_FORMAT) bad('snapshot.format', shown(SNAPSHOT_FORMAT), o.format);
  for (;;) {
    const version = own(o, 'version', 'snapshot.version');
    if (!Number.isInteger(version) || (version as number) < 0) bad('snapshot.version', 'a whole number', version);
    const v = version as number;
    if (v === SNAPSHOT_VERSION) break;
    if (v > SNAPSHOT_VERSION) fail(`snapshot.version: ${v} is newer than ${SNAPSHOT_VERSION}, the newest this build reads; update Zorza.js`);
    const migrate = migrations[v] ?? fail(`snapshot.version: ${v} is older and there is no migration from it (RestoreOptions.migrations)`);
    o = plain(migrate(o), `migrations[${v}]`);
    if (!((o.version as number) > v)) fail(`migrations[${v}]: must return a later version`);
  }
  const out = snapshot(o, 'snapshot') as SceneSnapshot;
  links(out);
  return out;
}

/**
 * The text of a snapshot: keys sorted, no spaces. One scene gives one text.
 * @throws {EngineError} On what is not a snapshot.
 */
export function snapshotToJson(snapshotObject: SceneSnapshot): string {
  return JSON.stringify(parseSnapshot(snapshotObject));
}
