// Tells the memory inspector (memory-inspector.ts) which view of a view list allocates and draws from here on: the one
// thing about ownership the ledger's scopes and labels cannot say, as a list's views share one scope. Imported only by
// the view modules, which load with Engine.prepareViews, and by the inspector: no start holds it.

import type { GpuMemory } from './resources.ts';

/** `index` of the list whose scope is `mem` (-1: none of them), and the frame it draws. */
export type ViewWatch = (mem: GpuMemory, index: number, frame?: number) => void;

/** Set while the inspector is on. */
export let watchView: ViewWatch | undefined;

export function setViewWatch(next: ViewWatch | undefined): void {
  watchView = next;
}
