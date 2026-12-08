import { ReactiveFramework } from "../util/reactiveFramework";
import { Signal } from "signal-polyfill";

let batchDepth = 0;
let flushing = false;
let scheduled = false;
let renotified = false;
// The proposal deliberately leaves effects and scheduling to consumers.
const watcher = new Signal.subtle.Watcher(() => {
  // A notification during a drain (an effect wrote a signal) means another pass.
  if (flushing) {
    renotified = true;
    return;
  }
  if (!scheduled) {
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      processPending();
    });
  }
});

function processPending() {
  if (batchDepth || flushing) return;
  flushing = true;
  try {
    // One getPending() scan per pass, as in the polyfill README effect.
    do {
      renotified = false;
      for (const signal of watcher.getPending()) signal.get();
      watcher.watch();
    } while (renotified);
  } finally {
    watcher.watch();
    flushing = false;
  }
}

export function effect(callback: () => void) {
  const computed = new Signal.Computed(() => {
    callback();
  });
  watcher.watch(computed);
  try {
    computed.get();
  } catch (error) {
    watcher.unwatch(computed);
    throw error;
  }
  return () => watcher.unwatch(computed);
}

export const tc39SignalsProposalStage0: ReactiveFramework = {
  name: "TC39 Signals Polyfill",
  signal: (initialValue) => {
    const s = new Signal.State(initialValue);
    return { write: (value) => s.set(value), read: () => s.get() };
  },
  computed: (fn) => {
    const c = new Signal.Computed(fn);
    return { read: () => c.get() };
  },
  effect,
  withBatch: (fn) => {
    batchDepth++;
    try {
      fn();
    } finally {
      if (--batchDepth === 0) processPending();
    }
  },
  withBuild: (fn) => fn(),
};
