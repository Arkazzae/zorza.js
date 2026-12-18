// Stand-ins for the page in the tests of createLabels (labels.test.ts, labels-alloc-probe.ts).

/** A stand-in for an HTMLElement: the style members a label writes, and how often each was written. */
export class FakeElement {
  removed = 0;
  parent: FakeContainer | null = null;
  transforms = 0;
  visibilities = 0;
  #transform = '';
  #visibility = '';
  readonly style = (() => {
    const el = this;
    return {
      position: '', left: '', top: '',
      get transform() { return el.#transform; },
      set transform(v: string) { el.#transform = v; el.transforms++; },
      get visibility() { return el.#visibility; },
      set visibility(v: string) { el.#visibility = v; el.visibilities++; },
    };
  })();
  remove(): void {
    this.removed++;
    if (this.parent !== null) this.parent.children.delete(this);
    this.parent = null;
  }
}

export class FakeContainer {
  readonly children = new Set<FakeElement>();
  removed = 0;
  appendChild(e: FakeElement): FakeElement {
    e.parent?.children.delete(e);
    e.parent = this;
    this.children.add(e);
    return e;
  }
  remove(): void { this.removed++; }
}
