// Android phones over adb, for running pages in the phone's Chrome: tools/shot.ts --device android[:<serial>],
// tools/gpu-pass.ts and tools/bench.ts with the same option.
//
// Chrome on Android serves DevTools on the abstract socket chrome_devtools_remote (every Chrome channel uses that
// name; chrome://inspect finds it the same way, in /proc/net/unix) once USB debugging is on. A session forwards a
// free port of this machine to that socket and reverses the page server's port to the same number on the phone, so
// that http://localhost:<port> on the phone is this machine's server and the page runs in a secure context. It keeps
// the screen on while plugged in for the run. Closing the session undoes exactly what it set up, newest first, and
// nothing else: other forwards, reverses and the adb server are left alone.
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** The DevTools socket of Chrome on Android (stable, beta, dev and canary alike). */
export const CHROME_SOCKET = 'chrome_devtools_remote';
export const CHROME_PACKAGE = 'com.android.chrome';
const CHROME_ACTIVITY = 'com.android.chrome/com.google.android.apps.chrome.Main';

/**
 * The adb binary: on PATH, else in ANDROID_HOME or ANDROID_SDK_ROOT, else in the SDK's default place on this
 * platform (where Android Studio puts it).
 */
export function findAdb(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
  const name = platform === 'win32' ? 'adb.exe' : 'adb';
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, name))) return join(dir, name);
  }
  const home = env.HOME ?? homedir();
  const sdks = [env.ANDROID_HOME, env.ANDROID_SDK_ROOT,
    platform === 'darwin' ? join(home, 'Library', 'Android', 'sdk') : platform === 'win32' ? join(env.LOCALAPPDATA ?? home, 'Android', 'Sdk') : join(home, 'Android', 'Sdk')];
  const looked: string[] = [];
  for (const sdk of sdks) {
    if (!sdk) continue;
    const path = join(sdk, 'platform-tools', name);
    if (existsSync(path)) return path;
    looked.push(path);
  }
  throw new Error(`adb not found on PATH or at ${looked.join(', ')}: install Android SDK Platform-Tools, then put adb on PATH or set ANDROID_HOME to the SDK`);
}

/** Runs adb and returns its standard output; a failure carries adb's own message. */
export function runAdb(adb: string, args: readonly string[], timeoutMs = 20000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(adb, args, { encoding: 'utf8', timeout: timeoutMs, maxBuffer: 32 << 20 }, (error, stdout, stderr) => {
      if (error) reject(new Error(`adb ${args.join(' ')} failed: ${(stderr || stdout).trim() || error.message}`));
      else resolve(stdout);
    });
  });
}

export interface AdbDevice {
  serial: string;
  /** device, offline, unauthorized, no permissions, … */
  state: string;
  /** The rest of the `adb devices -l` line. */
  detail: string;
  model?: string;
  product?: string;
}

/** `adb devices -l`. */
export function parseDevices(text: string): AdbDevice[] {
  const devices: AdbDevice[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('List of devices') || line.startsWith('*')) continue;
    const m = /^(\S+)\s+(no permissions|\S+)(.*)$/.exec(line);
    if (!m) continue;
    const props = new Map([...m[3].matchAll(/(\w+):(\S+)/g)].map(p => [p[1], p[2]]));
    devices.push({ serial: m[1], state: m[2], detail: m[3].trim(), model: props.get('model'), product: props.get('product') });
  }
  return devices;
}

/** The attached device to use: `serial` when given, else the only one attached; refuses one that is not ready. */
export async function selectDevice(adb: string, serial?: string): Promise<AdbDevice> {
  const all = parseDevices(await runAdb(adb, ['devices', '-l']));
  const listed = all.map(d => `${d.serial} (${d.state})`).join(', ') || 'none';
  let device: AdbDevice | undefined;
  if (serial) {
    device = all.find(d => d.serial === serial);
    if (!device) throw new Error(`Android device ${serial} is not attached (adb devices lists: ${listed})`);
  } else if (all.length === 0) {
    throw new Error('No Android device is attached: connect the phone by USB with USB debugging on (Settings, Developer options), and check that `adb devices` lists it');
  } else if (all.length > 1) {
    throw new Error(`Several Android devices are attached (${listed}): choose one with --device android:<serial>`);
  } else {
    device = all[0];
  }
  if (device.state === 'unauthorized') {
    throw new Error(`Android device ${device.serial} has not authorised this computer: unlock the phone, accept the "Allow USB debugging?" prompt and run again`);
  }
  if (device.state === 'offline') {
    throw new Error(`Android device ${device.serial} is offline: unplug the cable and plug it in again, then check that \`adb devices\` lists it as "device"`);
  }
  if (device.state === 'no permissions') {
    throw new Error(`adb may not open Android device ${device.serial}: ${device.detail}`);
  }
  if (device.state !== 'device') throw new Error(`Android device ${device.serial} is in state "${device.state}", not ready for debugging`);
  return device;
}

/** The DevTools sockets in `cat /proc/net/unix`: abstract names (a leading @) containing `_devtools_remote`. */
export function parseDevtoolsSockets(text: string): string[] {
  const names = new Set<string>();
  for (const line of text.split('\n')) {
    const path = line.trim().split(/\s+/)[7];
    if (path?.startsWith('@') && path.includes('_devtools_remote')) names.add(path.slice(1));
  }
  return [...names];
}

/** `getprop`: `[key]: [value]` lines. */
export function parseProps(text: string): Record<string, string> {
  const props: Record<string, string> = {};
  for (const line of text.split('\n')) {
    const m = /^\[([^\]]+)\]: \[(.*)\]\s*$/.exec(line.trim());
    if (m) props[m[1]] = m[2];
  }
  return props;
}

export const THERMAL_STATUS = ['none', 'light', 'moderate', 'severe', 'critical', 'emergency', 'shutdown'] as const;
/** Android's temperature types (android.os.Temperature). */
const TEMPERATURE_TYPES = ['cpu', 'gpu', 'battery', 'skin', 'usb-port', 'power-amplifier', 'bcl-voltage', 'bcl-current', 'bcl-percentage', 'npu'];

export interface Temperature { name: string; type: string; celsius: number; status: number }
export interface ThermalState {
  /** Android's thermal status, 0 (none) to 6 (shutdown); null when the output names none. */
  status: number | null;
  statusName: string | null;
  /** The HAL's current temperatures, else the service's cached ones. */
  temperatures: Temperature[];
}

/** `dumpsys thermalservice` (Android 10 and later). */
export function parseThermal(text: string): ThermalState {
  const statusMatch = /Thermal Status:\s*(\d+)/.exec(text);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  const sections = new Map<string, Temperature[]>();
  let section = '';
  for (const line of text.split('\n')) {
    if (/^\S.*:\s*$/.test(line)) { section = line.trim(); continue; }
    const t = /Temperature\{mValue=(-?[\d.]+), mType=(-?\d+), mName=([^,]+), mStatus=(\d+)/.exec(line);
    if (!t) continue;
    const list = sections.get(section) ?? [];
    list.push({ name: t[3], type: TEMPERATURE_TYPES[Number(t[2])] ?? `type ${t[2]}`, celsius: Number(t[1]), status: Number(t[4]) });
    sections.set(section, list);
  }
  const temperatures = sections.get('Current temperatures from HAL:') ?? sections.get('Cached temperatures:') ?? [...sections.values()][0] ?? [];
  return { status, statusName: status === null ? null : THERMAL_STATUS[status] ?? `status ${status}`, temperatures };
}

export interface BatteryState {
  percent: number | null;
  /** BatteryManager status: unknown, charging, discharging, not charging, full. */
  status: string | null;
  /** The power sources plugged in: ac, usb, wireless, dock. */
  plugged: string[];
  celsius: number | null;
}

const BATTERY_STATUS = ['', 'unknown', 'charging', 'discharging', 'not charging', 'full'];

/** `dumpsys battery`. */
export function parseBattery(text: string): BatteryState {
  const field = (name: string): string | undefined => new RegExp(`^\\s*${name}:\\s*(.+?)\\s*$`, 'm').exec(text)?.[1];
  const level = Number(field('level')), scale = Number(field('scale') ?? 100);
  const status = field('status');
  const temperature = Number(field('temperature'));
  return {
    percent: Number.isFinite(level) && scale > 0 ? Math.round((level / scale) * 1000) / 10 : null,
    status: status === undefined ? null : BATTERY_STATUS[Number(status)] || `status ${status}`,
    plugged: ['AC', 'USB', 'Wireless', 'Dock'].filter(source => field(`${source} powered`) === 'true').map(source => source.toLowerCase()),
    // Tenths of a degree.
    celsius: Number.isFinite(temperature) ? temperature / 10 : null,
  };
}

export interface DeviceSnapshot {
  at: string;
  thermal: ThermalState;
  battery: BatteryState;
  /** What dumpsys printed, kept beside the parsed fields: no phone has checked these parsers yet. */
  raw: { thermal: string; battery: string };
}

/** Whether `dumpsys window policy` shows the keyguard; null when it names no keyguard state. */
export function parseLocked(text: string): boolean | null {
  const states = [...text.matchAll(/\b(?:mDreamingLockscreen|mShowingLockscreen|mKeyguardShowing|isKeyguardShowing)=(true|false)/g)].map(m => m[1] === 'true');
  return states.length === 0 ? null : states.some(Boolean);
}

export interface AndroidFacts {
  serial: string;
  manufacturer: string;
  model: string;
  /** Android's version and API level. */
  android: string;
  sdk: number | null;
  build: string;
  /** The system on chip, as the build names it. */
  soc: string;
  abi: string;
  /** An emulator: its GPU results are not evidence about any phone. */
  emulator: boolean;
  screen: { physical: string | null; density: number | null };
  chromeStarted: boolean;
  /** The screen's lock state as dumpsys showed it after the wake-up; null when unknown. */
  locked: boolean | null;
}

/** One attached Android device and what this process set up on it. */
export class AndroidDevice {
  readonly adb: string;
  readonly serial: string;
  readonly listed: AdbDevice;
  private undo: { what: string; run: () => Promise<unknown> }[] = [];
  private chromeStarted = false;
  private locked: boolean | null = null;

  private constructor(adb: string, listed: AdbDevice) {
    this.adb = adb;
    this.serial = listed.serial;
    this.listed = listed;
  }

  /** Finds adb, picks the device (`serial`, or the only one attached) and checks that it is ready. */
  static async open(options: { serial?: string; env?: NodeJS.ProcessEnv } = {}): Promise<AndroidDevice> {
    const adb = findAdb(options.env);
    return new AndroidDevice(adb, await selectDevice(adb, options.serial));
  }

  run(args: readonly string[], timeoutMs?: number): Promise<string> {
    return runAdb(this.adb, ['-s', this.serial, ...args], timeoutMs);
  }

  shell(command: string, timeoutMs?: number): Promise<string> {
    return this.run(['shell', command], timeoutMs);
  }

  /**
   * Wakes the screen and keeps it on while the phone is plugged in (restored on close); a run in a locked or dark
   * phone gets no animation frames. Refuses a phone that stays locked.
   */
  async keepAwake(): Promise<void> {
    const before = Number((await this.shell('settings get global stay_on_while_plugged_in')).trim());
    // Bit 2: on while powered over USB.
    if (Number.isInteger(before) && (before & 2) === 0) {
      await this.shell(`settings put global stay_on_while_plugged_in ${before | 2}`);
      this.undo.push({ what: 'screen setting stay_on_while_plugged_in', run: () => this.shell(`settings put global stay_on_while_plugged_in ${before}`) });
    }
    await this.shell('input keyevent KEYCODE_WAKEUP');
    // Dismisses a keyguard that needs no credential; a PIN, pattern or password stays.
    await this.shell('wm dismiss-keyguard').catch(() => '');
    await sleep(300);
    this.locked = parseLocked(await this.shell('dumpsys window policy').catch(() => ''));
    if (this.locked === true) throw new Error(`Android device ${this.serial} is locked: unlock the phone and leave it on its home screen or in Chrome, then run again`);
  }

  /** The DevTools socket names the device offers now. */
  async sockets(): Promise<string[]> {
    return parseDevtoolsSockets(await this.shell('cat /proc/net/unix'));
  }

  /** Starts Chrome when it offers no DevTools socket, and waits for the socket. */
  async ensureChrome(waitMs = 15000): Promise<void> {
    if ((await this.sockets()).includes(CHROME_SOCKET)) return;
    const installed = await this.shell(`pm path ${CHROME_PACKAGE}`).catch(() => '');
    if (!installed.includes('package:')) {
      throw new Error(`Chrome is not running on Android device ${this.serial} and ${CHROME_PACKAGE} is not installed: install Chrome, or open the Chrome channel to test before the run`);
    }
    await this.shell(`am start -n ${CHROME_ACTIVITY}`);
    this.chromeStarted = true;
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      await sleep(500);
      if ((await this.sockets()).includes(CHROME_SOCKET)) return;
    }
    throw new Error(`Chrome on Android device ${this.serial} opened no DevTools socket (${CHROME_SOCKET}) within ${waitMs / 1000} s of starting: check that USB debugging is still on`);
  }

  /** Forwards a free local port to Chrome's DevTools socket; removed on close. */
  async forwardDevtools(): Promise<number> {
    const out = (await this.run(['forward', 'tcp:0', `localabstract:${CHROME_SOCKET}`])).trim();
    const port = Number(out);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`adb forward gave no port (it printed "${out}")`);
    this.undo.push({ what: `forward tcp:${port}`, run: () => this.run(['forward', '--remove', `tcp:${port}`]) });
    return port;
  }

  /** Makes the phone's localhost:`port` this machine's localhost:`port`; removed on close. */
  async reverse(port: number): Promise<void> {
    await this.run(['reverse', '--no-rebind', `tcp:${port}`, `tcp:${port}`]);
    this.undo.push({ what: `reverse tcp:${port}`, run: () => this.run(['reverse', '--remove', `tcp:${port}`]) });
  }

  async snapshot(): Promise<DeviceSnapshot> {
    const [thermal, battery] = await Promise.all([this.shell('dumpsys thermalservice').catch(() => ''), this.shell('dumpsys battery').catch(() => '')]);
    return { at: new Date().toISOString(), thermal: parseThermal(thermal), battery: parseBattery(battery), raw: { thermal: thermal.slice(0, 12000), battery } };
  }

  async facts(): Promise<AndroidFacts> {
    const [props, size, density] = await Promise.all([
      this.shell('getprop').then(parseProps), this.shell('wm size').catch(() => ''), this.shell('wm density').catch(() => ''),
    ]);
    const sizes = [...size.matchAll(/(\w+) size: (\d+x\d+)/g)];
    const densities = [...density.matchAll(/(\w+) density: (\d+)/g)];
    const soc = [props['ro.soc.manufacturer'], props['ro.soc.model']].filter(Boolean).join(' ');
    return {
      serial: this.serial,
      manufacturer: props['ro.product.manufacturer'] ?? '',
      model: props['ro.product.model'] ?? this.listed.model ?? '',
      android: props['ro.build.version.release'] ?? '',
      sdk: props['ro.build.version.sdk'] ? Number(props['ro.build.version.sdk']) : null,
      build: props['ro.build.fingerprint'] ?? '',
      soc: soc || props['ro.board.platform'] || props['ro.hardware'] || '',
      abi: props['ro.product.cpu.abi'] ?? '',
      emulator: props['ro.kernel.qemu'] === '1' || props['ro.boot.qemu'] === '1' || /^(ranchu|goldfish)$/.test(props['ro.hardware'] ?? '') || this.serial.startsWith('emulator-'),
      // An override (wm size WxH) is what the screen shows; else the panel's own size.
      screen: {
        physical: (sizes.find(s => s[1] === 'Override') ?? sizes.find(s => s[1] === 'Physical'))?.[2] ?? null,
        density: Number((densities.find(s => s[1] === 'Override') ?? densities.find(s => s[1] === 'Physical'))?.[2] ?? NaN) || null,
      },
      chromeStarted: this.chromeStarted,
      locked: this.locked,
    };
  }

  /** Undoes everything this session set up, newest first; returns what could not be undone. Safe to call twice. */
  async close(): Promise<string[]> {
    const failed: string[] = [];
    for (let step = this.undo.pop(); step; step = this.undo.pop()) {
      try { await step.run(); } catch (error) { failed.push(`${step.what}: ${(error as Error).message}`); }
    }
    return failed;
  }
}

/** This device's DevTools forwards (`adb forward --list`) and its reverses (`adb reverse --list`), as listed. */
export async function listPorts(adb: string, serial: string): Promise<{ forwards: string[]; reverses: string[] }> {
  const [forwards, reverses] = await Promise.all([
    runAdb(adb, ['forward', '--list']).catch(() => ''),
    runAdb(adb, ['-s', serial, 'reverse', '--list']).catch(() => ''),
  ]);
  const lines = (text: string): string[] => text.split('\n').map(l => l.trim()).filter(Boolean);
  return {
    forwards: lines(forwards).filter(l => l.startsWith(`${serial} `) && l.endsWith(`localabstract:${CHROME_SOCKET}`)),
    reverses: lines(reverses).filter(l => /\stcp:(\d+)\s+tcp:\1$/.test(l)),
  };
}

/**
 * Removes the forwards and reverses of the kind a session sets up that are listed now but were not in `before`:
 * what a run left behind when it was killed before it could close. Returns the removed entries.
 */
export async function removeLeftoverPorts(adb: string, serial: string, before: { forwards: string[]; reverses: string[] }): Promise<string[]> {
  const now = await listPorts(adb, serial);
  const removed: string[] = [];
  for (const line of now.forwards.filter(l => !before.forwards.includes(l))) {
    const local = line.split(/\s+/)[1];
    if (await runAdb(adb, ['-s', serial, 'forward', '--remove', local]).then(() => true, () => false)) removed.push(`forward ${local}`);
  }
  for (const line of now.reverses.filter(l => !before.reverses.includes(l))) {
    const remote = line.split(/\s+/).at(-2)!;
    if (await runAdb(adb, ['-s', serial, 'reverse', '--remove', remote]).then(() => true, () => false)) removed.push(`reverse ${remote}`);
  }
  return removed;
}
