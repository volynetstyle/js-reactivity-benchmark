import { batch, Cell, cellx, effect, release } from "cellx";
import { ReactiveFramework } from "../util/reactiveFramework";

// Computed cells pull synchronously on read; change propagation to
// subscribers is deferred until `release()`, which the adapter calls at each
// commit (after a batch, or after a write outside one). cellx 3 creates
// value and computed cells with the same `cellx()` factory; no signal here
// holds a function value, which it would treat as a formula.
let depth = 0;

export const cellxFramework: ReactiveFramework = {
  name: "cellx",
  signal: (initial) => {
    const cell = cellx(initial);
    return {
      read: () => cell.get(),
      write: (value) => {
        cell.set(value);
        if (depth === 0) release();
      },
    };
  },
  computed: (fn) => {
    const cell: Cell = cellx(fn);
    return { read: () => cell.get() };
  },
  effect,
  withBatch: (fn) => {
    // Cellx's native batch releases on every call, including nested ones.
    if (depth > 0) {
      fn();
      return;
    }
    depth++;
    try {
      batch(fn);
    } finally {
      depth--;
      release();
    }
  },
  withBuild: (fn) => fn(),
};
