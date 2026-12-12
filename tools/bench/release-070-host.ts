import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { arch, cpus, hostname, platform } from 'node:os';
import { basename, join } from 'node:path';
import { CHROME_FLAGS, CHROME_HEADLESS } from '../chrome.ts';
import { drmCards, RELEASE_PROFILE_ENV } from './machine.ts';
export { RELEASE_PROFILE_ENV } from './machine.ts';

const H3_CPU = 'AMD Ryzen 9 9900X 12-Core Processor';

export interface H3ReleaseHost {
  profile: 'h3';
  hostname: string;
  platform: 'linux';
  cpu: string;
  arch: 'x64';
  cards: { index: number; pci: string }[];
  device: string;
}

export interface BrowserAdapter {
  vendor?: string;
  architecture?: string;
  fallback: boolean;
}

export function h3BrowserConfigured(flags: readonly string[], headless: boolean): boolean {
  const angle = flags.filter(flag => flag.startsWith('--use-angle='));
  const vulkan = flags.some(flag => flag.startsWith('--enable-features=') && flag.slice(18).split(',').includes('Vulkan'));
  return !headless && angle.length === 1 && angle[0] === '--use-angle=vulkan' && vulkan
    && flags.includes('--enable-unsafe-webgpu') && !flags.some(flag => /^--headless|swiftshader|disable-vulkan|disable-gpu(?:$|=)/i.test(flag));
}

export function isH3ReleaseHost(host: H3ReleaseHost | undefined): host is H3ReleaseHost {
  return host?.profile === 'h3' && host.platform === 'linux' && host.arch === 'x64' && host.cpu === H3_CPU
    && typeof host.hostname === 'string' && host.hostname.trim().length > 0 && Array.isArray(host.cards) && host.cards.length === 2
    && host.cards.every(card => Number.isSafeInteger(card.index) && card.index >= 0 && /^[\da-f]{4}:[\da-f]{2}:[\da-f]{2}\.[0-7]$/.test(card.pci))
    && new Set(host.cards.map(card => card.index)).size === 2 && new Set(host.cards.map(card => card.pci)).size === 2
    && host.cards.some(card => `pci-${card.pci.replace(/[:.]/g, '_')}!` === host.device);
}

/** Accept historical M5 reports with no profile. Linux release evidence requires the explicit host record. */
export function releaseHostMatches(platform: unknown, cpu: unknown, host?: H3ReleaseHost): boolean {
  return host === undefined ? platform === 'darwin' && cpu === 'Apple M5'
    : isH3ReleaseHost(host) && platform === host.platform && cpu === host.cpu;
}

export function readH3ReleaseHost(): H3ReleaseHost | undefined {
  if (process.env[RELEASE_PROFILE_ENV] !== 'h3') return undefined;
  if (platform() !== 'linux' || arch() !== 'x64' || cpus()[0]?.model !== H3_CPU) {
    throw new Error('The h3 profile requires Linux x64 with AMD Ryzen 9 9900X.');
  }
  if (!h3BrowserConfigured(CHROME_FLAGS, CHROME_HEADLESS)) {
    throw new Error('The h3 profile requires windowed Chrome with Vulkan ANGLE and WebGPU enabled.');
  }
  const drm = '/sys/class/drm';
  const cards = drmCards(readdirSync(drm)).flatMap(index => {
    const path = join(drm, `card${index}`, 'device');
    if (!existsSync(join(path, 'vendor')) || !existsSync(join(path, 'device'))) return [];
    if (readFileSync(join(path, 'vendor'), 'utf8').trim() !== '0x1002' ||
      readFileSync(join(path, 'device'), 'utf8').trim() !== '0x7551') return [];
    // An inaccessible amdgpu load counter makes this host ineligible.
    readFileSync(join(path, 'gpu_busy_percent'), 'utf8');
    return [{ index, pci: basename(realpathSync(path)) }];
  });
  const result: H3ReleaseHost = {
    profile: 'h3', hostname: hostname(), platform: 'linux', cpu: H3_CPU, arch: 'x64', cards,
    device: process.env.DRI_PRIME ?? '',
  };
  if (!isH3ReleaseHost(result)) {
    throw new Error('The h3 profile requires both R9700 DRM cards and DRI_PRIME=pci-<domain>_<bus>_<slot>_<function>! for one of them.');
  }
  return result;
}

export function h3HardwareMatches(backend: string, adapter: BrowserAdapter | null | undefined, glRenderer?: string | null): boolean {
  if (adapter?.fallback !== false || adapter.vendor?.toLowerCase() !== 'amd' ||
    !/^(?:rdna-4|gfx1201)$/i.test(adapter.architecture ?? '')) return false;
  return backend !== 'webgl2' || Boolean(glRenderer && /Vulkan/i.test(glRenderer) && /RADV/i.test(glRenderer)
    && /R9700|GFX1201|0x0*7551/i.test(glRenderer) && !/swiftshader|llvmpipe|software/i.test(glRenderer));
}
