// A small page for the tests of zorzajs/css3d (panels.test.ts, panels-alloc-probe.ts): elements with a tree, the style
// members a panel writes and how often, fixed client rectangles, and the two globals the module reads.

export class FakeElement {
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  /** What getBoundingClientRect answers. */
  rect = { left: 0, top: 0, width: 0, height: 0 };
  /** What the computed style says, for the borders, the paddings and `position`. */
  computed: Record<string, string> = {};
  transforms = 0;
  visibilities = 0;
  readonly style: Record<string, string>;

  constructor() {
    const el = this;
    const values: Record<string, string> = {};
    this.style = new Proxy(values, {
      set(target, key, value: string) {
        if (key === 'transform') el.transforms++;
        if (key === 'visibility') el.visibilities++;
        target[key as string] = value;
        return true;
      },
    });
  }

  appendChild(child: FakeElement): FakeElement {
    child.remove();
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  after(node: FakeElement): void {
    const p = this.parentNode!;
    node.remove();
    node.parentNode = p;
    p.children.splice(p.children.indexOf(this) + 1, 0, node);
  }

  remove(): void {
    const p = this.parentNode;
    if (p !== null) p.children.splice(p.children.indexOf(this), 1);
    this.parentNode = null;
  }

  getBoundingClientRect(): { left: number; top: number; width: number; height: number } { return this.rect; }
}

export class FakeResizeObserver {
  static readonly live = new Set<FakeResizeObserver>();
  readonly run: () => void;
  constructor(run: () => void) { this.run = run; }
  observe(): void { FakeResizeObserver.live.add(this); }
  disconnect(): void { FakeResizeObserver.live.delete(this); }
}

const globals = globalThis as unknown as Record<string, unknown>;

/** Puts the page's globals in place; returns what takes them out. */
export function installFakeDom(): () => void {
  const names = ['document', 'getComputedStyle', 'ResizeObserver'];
  const before = names.map((name) => [name, globals[name]] as const);
  globals.document = { createElement: () => new FakeElement() };
  globals.getComputedStyle = (e: FakeElement) => ({
    get position() { return e.computed.position ?? 'static'; },
    getPropertyValue: (name: string) => e.computed[name] ?? '',
  });
  globals.ResizeObserver = FakeResizeObserver;
  return () => { for (const [name, value] of before) globals[name] = value; };
}

/** A container of 800 × 400 CSS pixels, the canvas's size in these tests. */
export function container(width = 800, height = 400): FakeElement {
  const c = new FakeElement();
  c.rect = { left: 0, top: 0, width, height };
  return c;
}

/** The 16 numbers of a `matrix3d(…)`. */
export function matrixOf(e: FakeElement): number[] {
  const text = e.style.transform;
  if (!text?.startsWith('matrix3d(')) throw new Error(`no matrix3d: ${text}`);
  return text.slice(9, -1).split(',').map(Number);
}

/** Where the browser puts element pixel (u, v): the matrix applied, then divided by w. */
export function onScreen(e: FakeElement, u: number, v: number): [number, number] {
  const m = matrixOf(e);
  const w = m[3] * u + m[7] * v + m[15];
  return [(m[0] * u + m[4] * v + m[12]) / w, (m[1] * u + m[5] * v + m[13]) / w];
}
