import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  drmCards, foreignGamescope, linuxDirtyReasons, linuxIdleGpu, parseCpuPressure, parseDrmBusy, parseNvidiaReading, pressureBetween, QUIET_LIMITS,
  workingSmClocks, type GpuSample, type LinuxTelemetry,
} from '../../tools/bench/machine.ts';
import { timingHealthReasons } from '../../tools/bench/browser-gate-health.ts';

test('NVIDIA clock readings preserve per-device zero utilization and unavailable data', () => {
  assert.deepEqual(parseNvidiaReading('0, 2490, 0'), { index: 0, smMHz: 2490, busyPercent: 0 });
  assert.deepEqual(parseNvidiaReading('1, [Not Supported], N/A'), { index: 1, smMHz: null, busyPercent: null });
  assert.deepEqual(parseNvidiaReading('1, 0, 101'), { index: 1, smMHz: null, busyPercent: null });
  assert.equal(parseNvidiaReading('NVIDIA-SMI has failed'), null);
});

test('CPU PSI records the delta of the cumulative some-stall time', () => {
  const before = parseCpuPressure('full avg10=0.00 avg60=0.00 avg300=0.00 total=0\nsome avg10=6.00 avg60=2.10 avg300=1.50 total=1070000');
  const after = parseCpuPressure('some avg10=7.00 avg60=2.10 avg300=1.50 total=1270000\n');
  assert.equal(before, 1070000);
  assert.equal(after, 1270000);
  assert.equal(parseCpuPressure('full avg10=0.00 total=0\n'), null);
  assert.equal(pressureBetween({ atMs: 200, totalUs: before }, { atMs: 2200, totalUs: after })?.stallPercent, 10);
  assert.equal(pressureBetween({ atMs: 200, totalUs: 300 }, { atMs: 2200, totalUs: 0 }), null);
});

test('only live Gamescope processes outside this benchmark count as concurrent', () => {
  const table = ['1 0 Ss systemd', '11 1 Sl node', '12 11 S sh', '13 12 Sl gamescope',
    '14 13 S Xwayland', '20 1 Ss node', '21 20 Sl gamescope', '22 20 Z gamescope', '23 20 S other'].join('\n');
  assert.deepEqual(foreignGamescope(table, 11), [21]);
  assert.deepEqual(foreignGamescope(table, 20), [13]);
});

test('a loaded GPU window below 90 percent of its own working clock dirties the launch', () => {
  const samples: GpuSample[] = [];
  const sample = (phase: GpuSample['phase'], smMHz: number, busyPercent: number, index = 0): void => {
    samples.push({ phase, smMHz, busyPercent, index, atMs: samples.length * 100 });
  };
  sample('idle', 240, 2);
  sample('idle', 240, 4);
  sample('idle', 300, 11, 1);
  sample('reference', 2500, 95);
  sample('reference', 300, 0);
  sample('reference', 1000, 97, 1);
  sample('cpu', 2250, 94);
  sample('cpu', 240, 0);
  sample('cpu', 1000, 96, 1);
  sample('gpu', 2200, 95);
  sample('gpu', 2250, 85);
  sample('gpu', 2260, 67);
  sample('heap', 550, 20);
  sample('load', 2240, 65);
  const telemetry: LinuxTelemetry = {
    cpuPressure: null, gpu: { intervalMs: 100, samples, error: null }, gamescope: { foreignPids: [21], error: null },
  };
  assert.equal(linuxIdleGpu(samples), 11);
  assert.deepEqual(workingSmClocks(samples), { 0: 2500, 1: 1000 });
  assert.deepEqual(linuxDirtyReasons(telemetry), [
    'concurrent Gamescope (PID 21)',
    'GPU 0 SM clock 89.60 % of working clock during load (2240 MHz vs 2500 MHz)',
  ]);
});

test('a quiet clock reference detects throttling across a full run with no loaded local reference', () => {
  const telemetry: LinuxTelemetry = {
    cpuPressure: null,
    gpu: { intervalMs: 100, samples: [{ index: 0, atMs: 500, phase: 'load', busyPercent: 88, smMHz: 1800 }], error: null },
    gamescope: { foreignPids: [], error: null },
  };
  assert.deepEqual(linuxDirtyReasons(telemetry), []);
  assert.deepEqual(linuxDirtyReasons({ ...telemetry, referenceSmMHz: { 0: 2400 } }), [
    'GPU 0 SM clock 75.00 % of working clock during load (1800 MHz vs 2400 MHz)',
  ]);
});

test('amdgpu load comes from each card\'s gpu_busy_percent, not from connectors or other entries', () => {
  assert.equal(parseDrmBusy('3\n'), 3);
  assert.equal(parseDrmBusy('100'), 100);
  assert.equal(parseDrmBusy('101'), null);
  assert.equal(parseDrmBusy(''), null);
  assert.equal(parseDrmBusy('N/A'), null);
  assert.deepEqual(drmCards(['card1', 'card0-DP-1', 'renderD128', 'card0', 'card1-HDMI-A-1', 'version', 'card10']), [0, 1, 10]);
});

test('load without clocks (amdgpu) gives the idle GPU, the busiest card, and no clock reasons', () => {
  const samples: GpuSample[] = [];
  const sample = (phase: GpuSample['phase'], busyPercent: number, index: number): void => {
    samples.push({ phase, smMHz: null, busyPercent, index, atMs: samples.length * 100 });
  };
  sample('idle', 3, 0); sample('idle', 3, 1); sample('idle', 4, 0); sample('idle', 18, 1); sample('idle', 20, 1);
  sample('reference', 99, 0); sample('gpu', 97, 0); sample('gpu', 40, 0); sample('load', 70, 0);
  const telemetry: LinuxTelemetry = { cpuPressure: null, gpu: { intervalMs: 100, samples, error: null }, gamescope: { foreignPids: [], error: null } };
  // Another process on the second card counts: a launch is clean only when every GPU was idle.
  assert.equal(linuxIdleGpu(samples), 18);
  assert.deepEqual(workingSmClocks(samples), {});
  assert.deepEqual(linuxDirtyReasons(telemetry), []);
});

test('strict launches and quiet waits share one definition of a quiet machine', () => {
  assert.deepEqual({ ...QUIET_LIMITS }, { foreignCores: 1, idleGpu: 10 });
  assert.ok(Object.isFrozen(QUIET_LIMITS));
  const health = (cores: number, idleGpuPercent: number) => ({
    machine: { platform: 'darwin' as const, idleGpuPercent, limits: null, foreignCpu: { cores, top: [] } }, power: null,
  });
  // The A/A pairs judge the remaining noise: 0.62 cores, an idle WindowServer and IDE on the M5, is a quiet machine.
  assert.deepEqual(timingHealthReasons(health(0.62, 10), 'darwin'), []);
  assert.deepEqual(timingHealthReasons(health(1, 10), 'darwin'), []);
  assert.deepEqual(timingHealthReasons(health(1.01, 11), 'darwin'), ['foreign CPU 1.01 cores', 'idle GPU 11% busy']);
  const top = [{ command: 'WindowServer', cores: 0.51 }, { command: 'Code Helper (Renderer)', cores: 0.4 },
    { command: 'mds_stores', cores: 0.16 }, { command: 'Finder', cores: 0.05 }];
  assert.deepEqual(timingHealthReasons({ ...health(1.12, 0), machine: { ...health(1.12, 0).machine, foreignCpu: { cores: 1.12, top } } }, 'darwin'),
    ['foreign CPU 1.12 cores (WindowServer 0.51, Code Helper (Renderer) 0.4, mds_stores 0.16)']);
});
