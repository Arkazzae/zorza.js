import { createHash, randomUUID } from 'node:crypto';
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';

export type Phase = 'calibrate' | 'validate' | 'compare';
export type Lane = 'cpu' | 'pilot';
export type Slot = 0 | 1;
export interface Group { phase: Phase; index: number }
export interface Observation { position: Slot; slot: Slot; report: string; sha256: string; power: string | null }
export interface SealedPair { group: Group; batch: string; observations: Observation[] }

export function schedule(strict: boolean): Group[] {
  const groups: Group[] = [{ phase: 'compare', index: 0 }];
  if (strict) {
    for (let index = 0; index < 5; index++) groups.push({ phase: 'calibrate', index });
    for (let index = 0; index < 9; index++) {
      groups.push({ phase: 'validate', index });
      if (index > 0) groups.push({ phase: 'compare', index });
    }
  }
  return groups;
}

export const order = (group: Group): [Slot, Slot] => group.index % 2 === 0 ? [0, 1] : [1, 0];
export const groupName = ({ phase, index }: Group): string => `${phase}-${index + 1}`;
export const sha256 = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

export function readRegular(path: string): Buffer {
  if (!lstatSync(path).isFile()) throw new Error(`Expected a regular file: ${path}`);
  return readFileSync(path);
}

export function readJson<T>(path: string): T {
  return JSON.parse(readRegular(path).toString('utf8')) as T;
}

/** Publish a complete record atomically without replacing an earlier result. */
export function writeRecord(path: string, value: unknown): void {
  const temp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', flush: true });
  try { linkSync(temp, path); } finally { unlinkSync(temp); }
}

export function lockResults(out: string): () => void {
  if (!existsSync(out)) mkdirSync(out);
  if (!lstatSync(out).isDirectory()) throw new Error('Expected a regular Pyre results directory');
  const lock = join(out, 'active.lock');
  const owner = { host: hostname(), pid: process.pid, token: randomUUID() };
  const ownerText = JSON.stringify(owner, null, 2) + '\n';
  try {
    writeRecord(lock, owner);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new Error(`Pyre checkpoint is locked: ${lock}. See bench/pyre/README.md for stale lock recovery.`);
  }
  return () => {
    if (existsSync(lock) && readRegular(lock).toString('utf8') === ownerText) unlinkSync(lock);
  };
}

export function expectPins(out: string, pins: unknown): void {
  const path = join(out, 'pins.json');
  if (existsSync(path)) {
    if (readRegular(path).toString('utf8') !== JSON.stringify(pins, null, 2) + '\n') throw new Error('Saved Pyre inputs differ');
    return;
  }
  if (readdirSync(out).some(name => name !== 'active.lock' && !name.startsWith('active.lock.stale-') &&
    !/^(?:pins\.json|active\.lock)\.[a-f\d-]+\.tmp$/.test(name))) throw new Error('Existing Pyre results lack checkpoint pins');
  writeRecord(path, pins);
}

const batchPattern = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/;
const reportPrefix = (group: Group, batch: string, slot: Slot): string => `${groupName(group)}-${batch}-slot-${slot}-attempt-`;
export const reportName = (group: Group, batch: string, slot: Slot, attempt: number): string =>
  `${reportPrefix(group, batch, slot)}${attempt}.json`;

export function verifyObservation(out: string, group: Group, batch: string, slot: Slot, observation: Observation): Buffer {
  const prefix = reportPrefix(group, batch, slot), { report } = observation;
  if (!batchPattern.test(batch) || observation.position !== order(group).indexOf(slot) ||
    observation.slot !== slot || typeof report !== 'string' ||
    !report.startsWith(prefix) || !/^[1-3]\.json$/.test(report.slice(prefix.length)) ||
    !/^[a-f\d]{64}$/.test(observation.sha256) || (observation.power !== null && typeof observation.power !== 'string')) {
    throw new Error(`Invalid observation in ${groupName(group)}`);
  }
  const bytes = readRegular(join(out, report));
  if (sha256(bytes) !== observation.sha256) throw new Error(`Saved report changed: ${report}`);
  return bytes;
}

export function readPrefix(out: string, groups: readonly Group[]): SealedPair[] {
  const files = readdirSync(out).filter(name => /^pair-.*\.json$/.test(name));
  return files.map((_, index) => {
    const file = pairFile(index), group = groups[index];
    if (!group || !files.includes(file)) throw new Error('Saved Pyre pairs do not form a continuous schedule prefix');
    const pair = readJson<SealedPair>(join(out, file));
    if (pair.group?.phase !== group.phase || pair.group?.index !== group.index || !Array.isArray(pair.observations) ||
      pair.observations.length !== 2) throw new Error(`Incorrect schedule at ${file}`);
    for (const [position, slot] of order(group).entries()) verifyObservation(out, group, pair.batch, slot, pair.observations[position]);
    return pair;
  });
}

export const pairFile = (ordinal: number): string => `pair-${ordinal + 1}.json`;
export const observedName = (group: Group, batch: string, slot: Slot): string => `observed-${groupName(group)}-${batch}-${slot}.json`;

/** Check clean, unpaired attempts for compatibility. Their measurements never enter a comparison. */
export function readUnpaired(out: string, group: Group | undefined, later: readonly Group[]): SealedPair[] {
  const candidates = readdirSync(out).filter(name => /^observed-.*\.json$/.test(name));
  if (later.some(next => candidates.some(name => name.startsWith(`observed-${groupName(next)}-`)))) {
    throw new Error('Saved Pyre observations skip an unsealed pair');
  }
  if (!group) return [];
  const prefix = `observed-${groupName(group)}-`;
  const batches = new Map<string, Observation[]>();
  for (const name of candidates.filter(name => name.startsWith(prefix)).sort()) {
    const batch = name.slice(prefix.length, -7);
    const observation = readJson<Observation>(join(out, name));
    if (name !== observedName(group, batch, observation.slot)) throw new Error(`Invalid observation filename: ${name}`);
    const slots = batches.get(batch) ?? [];
    slots.push(observation);
    batches.set(batch, slots);
  }
  const slots = order(group);
  return [...batches].map(([batch, observations]) => {
    const ordered = observations.sort((a, b) => a.position - b.position);
    if (ordered.length > slots.length) throw new Error(`Invalid observation count in ${groupName(group)}`);
    for (const [position, observation] of ordered.entries()) verifyObservation(out, group, batch, slots[position], observation);
    return { group, batch, observations: ordered };
  });
}
