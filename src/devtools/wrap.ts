// Method wrapping shared by the devtools recorders and the shader inspector. Each tool takes its own wrapper out when
// it stops, in any order: the wrappers of one method are a chain, not copies of each other, so removing one never
// strands another, and the last to leave puts back exactly the property it found.

type Method = (this: unknown, ...args: unknown[]) => unknown;

interface Layer {
  fn: Method;
  below: Layer | null;
}

interface Chain {
  readonly own: PropertyDescriptor | undefined;
  /** What the method was before the first wrapper. */
  readonly base: Method;
  /** What stands in the property while the chain has a wrapper. */
  readonly installed: Method;
  top: Layer | null;
}

const chains = new WeakMap<object, Map<PropertyKey, Chain>>();

/**
 * Wraps `target[name]` in what `make` returns for the method below it. `next` keeps the caller's `this` and falls back
 * to `target`. Returns the call that removes this wrapper and no other.
 */
export function wrapMethod(target: object, name: PropertyKey, make: (next: Method) => Method): () => void {
  const holder = target as Record<PropertyKey, Method>;
  let methods = chains.get(target);
  if (methods === undefined) chains.set(target, methods = new Map());
  let chain = methods.get(name);
  if (chain === undefined) {
    const own = Object.getOwnPropertyDescriptor(target, name);
    // An inherited method is looked up at each call, so that a wrapper put on the prototype later still runs.
    const base: Method = own ? holder[name] : function (this: unknown, ...args: unknown[]) {
      return (Object.getPrototypeOf(target) as Record<PropertyKey, Method>)[name].apply(this, args);
    };
    const made: Chain = {
      own, base,
      installed: function (this: unknown, ...args: unknown[]) {
        return (made.top?.fn ?? made.base).apply(this ?? target, args);
      },
      top: null,
    };
    chain = made;
    methods.set(name, chain);
  }
  if (holder[name] !== chain.installed) {
    Object.defineProperty(target, name, { value: chain.installed, writable: true, configurable: true, enumerable: chain.own?.enumerable ?? false });
  }
  const at = chain, layer: Layer = { fn: at.base, below: at.top };
  layer.fn = make(function (this: unknown, ...args: unknown[]) {
    return (layer.below?.fn ?? at.base).apply(this ?? target, args);
  });
  at.top = layer;
  let removed = false;
  return () => {
    if (removed) return;
    removed = true;
    if (at.top === layer) at.top = layer.below;
    else {
      let above = at.top;
      while (above !== null && above.below !== layer) above = above.below;
      if (above !== null) above.below = layer.below;
    }
    // A wrapper that is not ours may stand on the chain: then it stays, and passes through.
    if (at.top !== null || holder[name] !== at.installed) return;
    methods.delete(name);
    if (at.own) Object.defineProperty(target, name, at.own);
    else delete holder[name];
  };
}
