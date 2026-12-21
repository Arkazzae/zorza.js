import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTrace, openOverlay } from '../../src/devtools/index.ts';
import { createStats } from '../../src/render/stats.ts';

class El {
  children: El[] = [];
  parent: El | null = null;
  textContent = '';
  width = 0;
  height = 0;
  type = '';
  readonly ownerDocument = { createElement: (): El => new El() };
  readonly listeners: Record<string, () => void> = {};
  setAttribute(): void {}
  getContext(): null { return null; }
  addEventListener(name: string, listener: () => void): void { this.listeners[name] = listener; }
  append(...els: El[]): void { for (const e of els) this.appendChild(e); }
  appendChild(e: El): void { e.parent = this; this.children.push(e); }
  remove(): void {
    if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this);
    this.parent = null;
  }
}

test('the overlay pauses on a spike, compares it with an ordinary row, and leaves nothing behind', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const body = new El(), trace = createTrace(), s = createStats();
  let now = 0;
  const frame = (cost: number) => { now += cost; s.frame++; trace.record(now, s); };
  frame(16);
  frame(16);
  const overlay = await openOverlay(trace, { parent: body as unknown as HTMLElement, budgetMs: 20, refreshMs: 100 });
  assert.equal(body.children.length, 1);
  const [button, summary, , detail] = body.children[0].children;
  assert.match(summary.textContent, /interval p50 16\.00/);
  assert.match(summary.textContent, /gpu {6}p50 missing/);
  frame(90);
  frame(16);
  t.mock.timers.tick(100);
  assert.deepEqual([trace.paused, overlay.selected, button.textContent], [true, 2, 'Resume']);
  assert.match(detail.textContent, /interval\s+90\.00\s+16\.00/);
  assert.match(detail.textContent, /gpu span\s+missing\s+missing/);
  frame(16);
  assert.equal(trace.length, 4);
  button.listeners.click();
  t.mock.timers.tick(100);
  assert.equal(trace.paused, false, 'the same spike does not stop it again');
  overlay.destroy();
  overlay.destroy();
  t.mock.timers.tick(1000);
  assert.deepEqual([body.children.length, trace.paused], [0, false]);
});
