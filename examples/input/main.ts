// Input module test page: keys and buttons, pointer trails with coalesced
// samples, gamepads, the sample mapping's actions, the look helper, touch
// controls, gestures and picking against a small scene drawn in perspective
// on a 2D canvas.
//
// URL parameters:
//   script=1     drive the page from a recorded input sequence (replay) and
//                report scripted checks in __zorza.stats; any failure sets __zorza.error
//   lock=click   request pointer lock on every click (default: press L)
//
// globalThis.__zorza = { ready, error, frame, stats } (ARCHITECTURE §7).

import { createInput, createTouchOverlay, readSafeArea, type Action, type KeyName, type MouseButtonName } from '../../src/input/index.ts';
// This page draws the device state itself, so it reads the raw ids.
import { PAD_AXIS_SLOTS, PAD_BUTTON_SLOTS, POINTER_MOUSE, POINTER_PEN, keyIndex } from '../../src/input/raw.ts';
import { BOX_HALF, BOX_HEIGHT, createDemo } from './demo.ts';
import { buildScript, evaluate, runHeadless, type Check, type ScriptResult } from './script.ts';

const params = new URLSearchParams(location.search);
const scripted = params.get('script') === '1';
const canvas = document.getElementById('view') as HTMLCanvasElement;
const stage = document.getElementById('stage') as HTMLDivElement;
const ctx = canvas.getContext('2d')!;

interface HarnessStats {
  mode: string;
  input: unknown;
  counts: Record<string, number>;
  look: { lockState: string; lockAvailable: boolean | null; lockErrorName: string; lockErrorMessage: string; yaw: number; pitch: number };
  actions: Record<string, number[]>;
  script: (Omit<ScriptResult, 'checks'> & { checks: { frame: number; name: string; pass: boolean | undefined; measured?: string }[] }) | null;
  live: { done: boolean; passed: number; failed: number; failures: string[] } | null;
  keysHeld: string[];
  pointers: { id: number; type: number; x: number; y: number; contact: number; owner: number }[];
  textFocused: boolean;
  focused: boolean;
  capture: string;
  binding: string;
}
const harness = { ready: false, error: null as string | null, frame: 0, stats: {} as HarnessStats };
(globalThis as unknown as { __zorza: typeof harness }).__zorza = harness;

const input = createInput({ element: canvas });
const demo = createDemo(input, { lockOnClick: params.get('lock') === 'click' });
const overlay = createTouchOverlay(demo.touch, input, stage);
void overlay;
const { map, look, a } = demo;

// L requests pointer lock inside the key's gesture (lockOnClick does it on clicks instead).
input.onGesture((kind, _type, key) => { if (kind === 'keydown' && key === 'KeyL' && !input.textFocused) look.requestLock(); });
// Full screen consumes the click's activation, so the lock waits for the next gesture.
document.getElementById('full')!.addEventListener('click', () => {
  if (input.requestFullscreen(stage as never)) look.lockOnNextGesture();
});
document.getElementById('rebind')!.addEventListener('click', e => {
  a.jump.capture(0, { policy: 'swap' });
  (e.currentTarget as HTMLButtonElement).blur();
  canvas.focus();
});
// The text field claims nothing explicitly: focus in a DOM control already blocks gameplay keys.
// This shows the explicit claim API too: while the chat field is hovered, gameplay keys are claimed.
const chat = document.getElementById('chat') as HTMLInputElement;
chat.addEventListener('pointerenter', () => input.claim('keyboard'));
chat.addEventListener('pointerleave', () => input.release('keyboard'));

// ------------------------------------------------------------------ layout and resize

let W = 0, H = 0, dpr = 1;
const insets = new Float32Array(4);
function resize(): void {
  const r = canvas.getBoundingClientRect();
  W = r.width; H = r.height; dpr = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
  // Notches and home indicators (zero inside most frames and on desktops).
  readSafeArea(document, insets);
  demo.touch.setSafeArea(insets[0], insets[1], insets[2], insets[3]);
}
resize();
window.addEventListener('resize', resize);

// ------------------------------------------------------------------ scripted mode

let script: ReturnType<typeof buildScript> | null = null;
let liveChecks: Check[] = [];
let liveDone = false;
/** The script is laid out for the canvas size, so it starts once layout has given the canvas one. */
function startScript(): void {
  try {
    script = buildScript(W, H);
    const result = runHeadless(script, W, H);
    harness.stats.script = { ...result, checks: result.checks.map(c => ({ frame: c.frame, name: c.name, pass: c.pass, ...(c.pass ? {} : { measured: c.measured }) })) };
    if (result.failed || !result.deterministic) {
      const bad = result.checks.filter(c => !c.pass).map(c => `${c.frame} ${c.name}${c.measured ? ` (${c.measured})` : ''}`);
      harness.error = `scripted checks failed: ${bad.join('; ') || 'replay was not deterministic'}`;
    }
    liveChecks = script.checks.map(c => ({ ...c }));
    input.replay(script.bytes, { onEnd: onScriptEnd });
  } catch (e) {
    harness.error = String((e as Error).stack ?? e);
  }
}
function onScriptEnd(): void {
  liveDone = true;
  const failed = liveChecks.filter(c => !c.pass);
  harness.stats.live = { done: true, passed: liveChecks.length - failed.length, failed: failed.length, failures: failed.map(c => `${c.frame} ${c.name} ${c.measured ?? ''}`) };
  if (failed.length && !harness.error) harness.error = `live replay checks failed: ${harness.stats.live.failures.join('; ')}`;
  // Keep replaying for the screenshot.
  if (script) input.replay(script.bytes, { loop: true });
}

// ------------------------------------------------------------------ drawing helpers

const vp = demo.camera.viewProj;
const proj = new Float32Array(3);
function project(x: number, y: number, z: number): boolean {
  const cx = vp[0] * x + vp[4] * y + vp[8] * z + vp[12];
  const cy = vp[1] * x + vp[5] * y + vp[9] * z + vp[13];
  const cw = vp[3] * x + vp[7] * y + vp[11] * z + vp[15];
  if (cw <= 0) return false;
  proj[0] = (cx / cw * 0.5 + 0.5) * W; proj[1] = (0.5 - cy / cw * 0.5) * H; proj[2] = cw;
  return true;
}

function panel(x: number, y: number, w: number, h: number, title: string): void {
  ctx.fillStyle = 'rgba(16,18,20,0.78)';
  ctx.fillRect(x, y, w, h);
  ctx.strokeStyle = '#2c3137';
  ctx.strokeRect(x + 0.5, y + 0.5, w - 1, h - 1);
  ctx.fillStyle = '#8a8f96';
  ctx.fillText(title, x + 8, y + 14);
}

const KEY_ROWS: [string, number][][] = [
  [['Escape', 1.2], ['F1', 1.15], ['F2', 1.15], ['F3', 1.15], ['F4', 1.15], ['F5', 1.15], ['F6', 1.15], ['F7', 1.15], ['F8', 1.15], ['F9', 1.15], ['F10', 1.15], ['F11', 1.15], ['F12', 1.15]],
  [['Backquote', 1], ['Digit1', 1], ['Digit2', 1], ['Digit3', 1], ['Digit4', 1], ['Digit5', 1], ['Digit6', 1], ['Digit7', 1], ['Digit8', 1], ['Digit9', 1], ['Digit0', 1], ['Minus', 1], ['Equal', 1], ['Backspace', 2]],
  [['Tab', 1.5], ['KeyQ', 1], ['KeyW', 1], ['KeyE', 1], ['KeyR', 1], ['KeyT', 1], ['KeyY', 1], ['KeyU', 1], ['KeyI', 1], ['KeyO', 1], ['KeyP', 1], ['BracketLeft', 1], ['BracketRight', 1], ['Backslash', 1.5]],
  [['CapsLock', 1.75], ['KeyA', 1], ['KeyS', 1], ['KeyD', 1], ['KeyF', 1], ['KeyG', 1], ['KeyH', 1], ['KeyJ', 1], ['KeyK', 1], ['KeyL', 1], ['Semicolon', 1], ['Quote', 1], ['Enter', 2.25]],
  [['ShiftLeft', 2.25], ['KeyZ', 1], ['KeyX', 1], ['KeyC', 1], ['KeyV', 1], ['KeyB', 1], ['KeyN', 1], ['KeyM', 1], ['Comma', 1], ['Period', 1], ['Slash', 1], ['ShiftRight', 2.75]],
  [['ControlLeft', 1.5], ['MetaLeft', 1.25], ['AltLeft', 1.25], ['Space', 6.25], ['AltRight', 1.25], ['MetaRight', 1.25], ['ArrowLeft', 1], ['ArrowUp', 1], ['ArrowDown', 1], ['ArrowRight', 1]],
];
const LABELS: Record<string, string> = {
  Escape: 'Esc', Backquote: '`', Minus: '-', Equal: '=', Backspace: '⌫', Tab: 'Tab', BracketLeft: '[', BracketRight: ']', Backslash: '\\',
  CapsLock: 'Caps', Semicolon: ';', Quote: "'", Enter: 'Enter', ShiftLeft: 'Shift', ShiftRight: 'Shift', Comma: ',', Period: '.', Slash: '/',
  ControlLeft: 'Ctrl', MetaLeft: 'Meta', AltLeft: 'Alt', Space: 'Space', AltRight: 'Alt', MetaRight: 'Meta',
  ArrowLeft: '←', ArrowUp: '↑', ArrowDown: '↓', ArrowRight: '→',
};
const keyLayout = KEY_ROWS.map(row => row.map(([code, w]) => ({ code: code as KeyName, k: keyIndex(code), w, label: LABELS[code] ?? code.replace(/^(Key|Digit)/, '') })));
const flash = new Float32Array(512);
const MOUSE_NAMES: readonly MouseButtonName[] = ['left', 'middle', 'right', 'back', 'forward'];
function bindingSpec(action: Action, slot: number): string {
  const b = action.bindings[slot];
  return b === undefined ? '' : typeof b === 'string' ? b : b.s;
}

// Pointer trails: last 96 samples per slot.
const TRAIL = 96;
const trail = new Float32Array(16 * TRAIL * 3);
const trailHead = new Int32Array(16), trailLen = new Int32Array(16), trailId = new Int32Array(16).fill(-1);

const actionNames = Object.keys(a) as (keyof typeof a)[];
const actionFlash = new Float32Array(actionNames.length);
let lastGesture = '', lastGestureAt = -1e9;

function drawScene(): void {
  // Ground grid.
  ctx.strokeStyle = '#22272d';
  ctx.lineWidth = 1;
  for (let i = -5; i <= 5; i++) {
    if (project(i * 0.5, 0, -2.5)) { const x0 = proj[0], y0 = proj[1]; if (project(i * 0.5, 0, 2.5)) { ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(proj[0], proj[1]); ctx.stroke(); } }
    if (project(-2.5, 0, i * 0.5)) { const x0 = proj[0], y0 = proj[1]; if (project(2.5, 0, i * 0.5)) { ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(proj[0], proj[1]); ctx.stroke(); } }
  }
  // Boxes: top face.
  const b = demo.boxes;
  for (let i = 0; i < 3; i++) {
    const x = b[i * 2], z = b[i * 2 + 1], hx = BOX_HALF, hz = BOX_HALF * 1.4;
    const id = 10 + i;
    const hot = demo.hover.id === id, held = demo.drag.state !== 'idle' && demo.drag.id === id;
    ctx.fillStyle = held ? '#d8b25a' : hot ? '#8fb3d9' : '#5f7d99';
    ctx.beginPath();
    if (project(x - hx, BOX_HEIGHT, z - hz)) ctx.moveTo(proj[0], proj[1]);
    if (project(x + hx, BOX_HEIGHT, z - hz)) ctx.lineTo(proj[0], proj[1]);
    if (project(x + hx, BOX_HEIGHT, z + hz)) ctx.lineTo(proj[0], proj[1]);
    if (project(x - hx, BOX_HEIGHT, z + hz)) ctx.lineTo(proj[0], proj[1]);
    ctx.closePath();
    ctx.fill();
  }
  // Spheres.
  const spheres = [[-0.6, 0.25, 1.2, 0.25, 20], [0.8, 0.25, 1.3, 0.25, 21]];
  for (const [x, y, z, r, id] of spheres) {
    if (!project(x, y, z)) continue;
    const cx = proj[0], cy = proj[1];
    if (!project(x + r, y, z)) continue;
    ctx.fillStyle = demo.hover.id === id ? '#e08a6a' : '#a85c45';
    ctx.beginPath(); ctx.arc(cx, cy, Math.abs(proj[0] - cx), 0, Math.PI * 2); ctx.fill();
  }
  // Drag plane point.
  if (demo.drag.state === 'dragging' && project(demo.drag.position[0], demo.drag.position[1], demo.drag.position[2])) {
    ctx.strokeStyle = '#d8b25a';
    ctx.beginPath(); ctx.arc(proj[0], proj[1], 6, 0, Math.PI * 2); ctx.stroke();
  }
}

function drawTrails(): void {
  const p = input.pointers, s = p.samples;
  for (let slot = 0; slot < 16; slot++) if (!p.used[slot] || p.id[slot] !== trailId[slot]) { trailLen[slot] = 0; trailId[slot] = p.used[slot] ? p.id[slot] : -1; }
  for (let i = 0; i < s.count; i++) {
    const slot = s.slot[i];
    const h = trailHead[slot];
    const o = (slot * TRAIL + h) * 3;
    trail[o] = s.x[i]; trail[o + 1] = s.y[i]; trail[o + 2] = i < s.count - 1 && s.slot[i + 1] === slot ? 1 : 0;
    trailHead[slot] = (h + 1) % TRAIL;
    if (trailLen[slot] < TRAIL) trailLen[slot]++;
  }
  for (let slot = 0; slot < 16; slot++) {
    const n = trailLen[slot];
    if (n < 1) continue;
    const touchColor = p.type[slot] === POINTER_MOUSE ? '#7fd1b9' : p.type[slot] === POINTER_PEN ? '#c49bf0' : '#f0c26b';
    ctx.strokeStyle = touchColor; ctx.fillStyle = touchColor; ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let k = 0; k < n; k++) {
      const idx = (trailHead[slot] - n + k + TRAIL) % TRAIL, o = (slot * TRAIL + idx) * 3;
      if (k === 0) ctx.moveTo(trail[o], trail[o + 1]); else ctx.lineTo(trail[o], trail[o + 1]);
    }
    ctx.stroke();
    for (let k = 0; k < n; k++) {
      const idx = (trailHead[slot] - n + k + TRAIL) % TRAIL, o = (slot * TRAIL + idx) * 3;
      if (trail[o + 2]) ctx.fillRect(trail[o] - 1.5, trail[o + 1] - 1.5, 3, 3);
    }
    if (p.used[slot]) {
      ctx.beginPath(); ctx.arc(p.x[slot], p.y[slot], p.contact[slot] ? 10 : 5, 0, Math.PI * 2); ctx.stroke();
    }
  }
}

function drawKeyboard(x0: number, y0: number): number {
  const u = 21;
  panel(x0, y0, 15 * u + 20, 6 * (u + 3) + 30, 'keyboard (bright = gameplay, dim = held by the page UI)');
  const kb = input.keyboard;
  let y = y0 + 22;
  for (const row of keyLayout) {
    let x = x0 + 8;
    for (const key of row) {
      const w = key.w * u - 3;
      if (key.k > 0 && kb.pressed(key.code)) flash[key.k] = 1;
      const held = key.k > 0 && kb.held(key.code), raw = key.k > 0 && kb.rawHeld(key.code);
      const f = key.k > 0 ? flash[key.k] : 0;
      ctx.fillStyle = held ? '#e8d27a' : raw ? '#6b6340' : f > 0 ? `rgba(232,210,122,${f * 0.6})` : '#262a30';
      ctx.fillRect(x, y, w, u);
      ctx.fillStyle = held ? '#101214' : '#aab0b8';
      ctx.fillText(key.label, x + 3, y + 14);
      if (key.k > 0) flash[key.k] *= 0.88;
      x += key.w * u;
    }
    y += u + 3;
  }
  return y + 8;
}

function bar(x: number, y: number, w: number, v: number, color: string): void {
  ctx.fillStyle = '#262a30'; ctx.fillRect(x, y, w, 8);
  ctx.fillStyle = color;
  const c = x + w / 2, len = Math.max(-1, Math.min(1, v)) * w / 2;
  ctx.fillRect(Math.min(c, c + len), y, Math.abs(len), 8);
}

function drawActions(x0: number, y0: number): number {
  const h = actionNames.length * 18 + 30;
  panel(x0, y0, 335, h, `actions (${demo.menu.enabled ? 'menu open: gameplay blocked' : 'gameplay'})`);
  let y = y0 + 26;
  actionNames.forEach((n, i) => {
    const h0 = a[n];
    if (h0.pressed) actionFlash[i] = 1;
    ctx.fillStyle = h0.held ? '#e8d27a' : `rgba(232,210,122,${0.25 + actionFlash[i] * 0.75})`;
    ctx.fillText(n, x0 + 8, y + 8);
    bar(x0 + 80, y, 90, h0.x, '#7fb0e0');
    bar(x0 + 176, y, 90, h0.y, '#7fe0b0');
    ctx.fillStyle = '#8a8f96';
    ctx.fillText(`${demo.counts[n + 'Pressed']}`, x0 + 274, y + 8);
    ctx.fillText(bindingSpec(h0, 0).slice(0, 8), x0 + 296, y + 8);
    actionFlash[i] *= 0.9;
    y += 18;
  });
  return y0 + h + 8;
}

function drawRight(): void {
  const x0 = W - 300;
  let y = 52;
  // Mouse.
  panel(x0, y, 288, 70, `mouse ${input.mouse.present ? `${input.mouse.x.toFixed(0)},${input.mouse.y.toFixed(0)}` : '-'}  wheel ${input.mouse.stepsY.toFixed(2)}`);
  for (let b = 0; b < MOUSE_NAMES.length; b++) {
    ctx.fillStyle = input.mouse.held(MOUSE_NAMES[b]) ? '#7fd1b9' : '#262a30';
    ctx.fillRect(x0 + 8 + b * 34, y + 24, 30, 18);
    ctx.fillStyle = '#aab0b8'; ctx.fillText(['L', 'M', 'R', 'B', 'F'][b], x0 + 19 + b * 34, y + 37);
  }
  ctx.fillStyle = '#8a8f96';
  ctx.fillText(`ndc ${input.mouse.ndcX.toFixed(2)} ${input.mouse.ndcY.toFixed(2)}  move ${input.mouse.moveX.toFixed(0)},${input.mouse.moveY.toFixed(0)}  pointers ${input.stats.activePointers}`, x0 + 8, y + 60);
  y += 78;
  // Look.
  panel(x0, y, 288, 92, `look: lock ${look.lockState}${look.lockAvailable === false ? ' (drag instead)' : ''}`);
  const cx = x0 + 48, cy = y + 54;
  ctx.strokeStyle = '#3a3f46'; ctx.beginPath(); ctx.arc(cx, cy, 30, 0, Math.PI * 2); ctx.stroke();
  ctx.strokeStyle = '#e8d27a'; ctx.beginPath(); ctx.moveTo(cx, cy); ctx.lineTo(cx - Math.sin(look.yaw) * 30, cy - Math.cos(look.yaw) * 30); ctx.stroke();
  bar(x0 + 96, y + 30, 180, look.pitch / 1.5, '#e8d27a');
  ctx.fillStyle = '#8a8f96';
  ctx.fillText(`yaw ${look.yaw.toFixed(3)}  pitch ${look.pitch.toFixed(3)}`, x0 + 96, y + 56);
  ctx.fillText(input.lockErrorName ? `last refusal: ${input.lockErrorName}` : params.get('lock') === 'click' ? 'click to lock, Esc to leave' : 'L to lock, right-drag to look', x0 + 96, y + 72);
  y += 100;
  // Gamepads.
  panel(x0, y, 288, 86, `gamepads: ${input.pads.count}`);
  const ps = input.pads.state;
  for (let i = 0, col = 0; i < 4; i++) {
    if (!ps.connected[i]) continue;
    const gx = x0 + 12 + col * 140, gy = y + 24;
    for (let st = 0; st < 2; st++) {
      const sx = gx + 20 + st * 46, sy = gy + 22;
      ctx.strokeStyle = '#3a3f46'; ctx.beginPath(); ctx.arc(sx, sy, 18, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = '#7fb0e0';
      ctx.beginPath(); ctx.arc(sx + ps.axes[i * PAD_AXIS_SLOTS + st * 2] * 18, sy + ps.axes[i * PAD_AXIS_SLOTS + st * 2 + 1] * 18, 4, 0, Math.PI * 2); ctx.fill();
    }
    for (let bb = 0; bb < 17 && bb < PAD_BUTTON_SLOTS; bb++) {
      ctx.fillStyle = ps.buttons[i * PAD_BUTTON_SLOTS + bb] > 0.05 ? `rgba(127,209,185,${0.3 + 0.7 * ps.buttons[i * PAD_BUTTON_SLOTS + bb]})` : '#262a30';
      ctx.fillRect(gx + (bb % 9) * 13, gy + 46 + Math.floor(bb / 9) * 9, 10, 7);
    }
    col++;
  }
  y += 94;
  // Gestures.
  const g = demo.gestures;
  if (g.tap) { lastGesture = 'tap'; lastGestureAt = input.time; }
  if (g.doubleTap) { lastGesture = 'double tap'; lastGestureAt = input.time; }
  if (g.longPress) { lastGesture = 'long press'; lastGestureAt = input.time; }
  if (g.dragStart) { lastGesture = 'drag'; lastGestureAt = input.time; }
  if (g.pinchStart) { lastGesture = 'pinch'; lastGestureAt = input.time; }
  panel(x0, y, 288, 54, `gestures: ${input.time - lastGestureAt < 1500 ? lastGesture : '-'}`);
  ctx.fillStyle = '#8a8f96';
  ctx.fillText(`scale ${g.scale.toFixed(2)}  rotation ${g.rotation.toFixed(2)}  drag ${g.dragTotalX.toFixed(0)},${g.dragTotalY.toFixed(0)}`, x0 + 8, y + 36);
  y += 62;
  // Stats.
  const s = input.stats;
  panel(x0, y, 288, 92, 'stats');
  ctx.fillStyle = '#8a8f96';
  ctx.fillText(`events ${s.events} (${s.eventsTotal})  coalesced ${s.coalesced} (${s.coalescedTotal})`, x0 + 8, y + 32);
  ctx.fillText(`dropped ${s.dropped}/${s.droppedSamples}  queue max ${s.queueHighWater}  cpu ${(s.cpuMean * 1000).toFixed(1)} µs`, x0 + 8, y + 48);
  ctx.fillText(`focus ${s.focused ? 'yes' : 'no (click the page)'}  text ${s.textFocused ? 'yes' : 'no'}  claims ${s.claims}`, x0 + 8, y + 64);
  const cap = map.captureState === 'listening' ? 'press a key for jump…' : `jump: ${bindingSpec(a.jump, 0)}`;
  ctx.fillText(scripted ? `script ${input.replaying ? `frame ${input.replayFrame}` : 'done'}  ${harness.stats.script ? `${harness.stats.script.passed}/${harness.stats.script.checks.length} ok` : ''}` : cap, x0 + 8, y + 80);
}

// ------------------------------------------------------------------ frame

function frame(now: number): void {
  requestAnimationFrame(frame);
  if (scripted && !script) {
    resize();
    if (W > 0 && H > 0) startScript();
    if (!script) return;
    harness.ready = true;
  }
  input.beginFrame(now);
  demo.update();
  if (scripted && !liveDone && input.replaying) {
    const f = input.replayFrame - 1;
    for (const c of liveChecks) if (c.frame === f) evaluate(c, demo);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#101214';
  ctx.fillRect(0, 0, W, H);
  ctx.font = '11px ui-monospace, Menlo, monospace';
  drawScene();
  drawTrails();
  const y = drawKeyboard(12, 12);
  drawActions(12, y);
  drawRight();
  harness.frame++;
  if ((harness.frame & 7) === 0) publish();
}

function publish(): void {
  const st = harness.stats;
  st.mode = scripted ? 'script' : 'live';
  st.input = input.stats;
  st.counts = demo.counts;
  st.look = { lockState: look.lockState, lockAvailable: look.lockAvailable, lockErrorName: input.lockErrorName, lockErrorMessage: input.lockErrorMessage, yaw: look.yaw, pitch: look.pitch };
  st.actions = {};
  for (const n of actionNames) st.actions[n] = [a[n].x, a[n].y, a[n].held ? 1 : 0];
  st.keysHeld = [];
  for (let k = 1; k < 256; k++) if (input.keyboard.state.down[k] === 1) st.keysHeld.push(String(k));
  st.pointers = [];
  const p = input.pointers;
  for (let s = 0; s < p.capacity; s++) if (p.used[s]) st.pointers.push({ id: p.id[s], type: p.type[s], x: p.x[s], y: p.y[s], contact: p.contact[s], owner: p.owner[s] });
  st.textFocused = input.textFocused;
  st.focused = input.focused;
  st.capture = map.captureState;
  st.binding = bindingSpec(a.jump, 0);
}

// For the browser harness: the objects, and where a world point appears on screen.
(globalThis as unknown as { __inputDemo: unknown }).__inputDemo = {
  input, demo, publish,
  screenOf(x: number, y: number, z: number): number[] | null { return project(x, y, z) ? [proj[0], proj[1]] : null; },
};
publish();
if (!scripted) harness.ready = true;
requestAnimationFrame(frame);
