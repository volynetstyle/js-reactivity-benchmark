// Based on https://github.com/Riim/cellx/blob/master/perf/perf.html
import { registerBenchmark } from "./util/benchmark";
import { Computed, ReactiveFramework, Signal } from "./util/reactiveFramework";
import { fixtureScope } from "./util/fixtureScope";

type Values = readonly [number, number, number, number];
type BenchmarkResults = readonly [Values, Values];

interface CellxFixture {
  start: Record<"prop1" | "prop2" | "prop3" | "prop4", Signal<number>>;
  end: Record<"prop1" | "prop2" | "prop3" | "prop4", Computed<number>>;
  before: Values;
  /** Last value each effect observed, and the node it observes (validated untimed). */
  seen: number[];
  observed: Computed<number>[];
  dispose: () => void;
}

const expected: Record<number, BenchmarkResults> = {
  1000: [
    [-3, -6, -2, 2],
    [-2, -4, 2, 3],
  ],
  2500: [
    [-3, -6, -2, 2],
    [-2, -4, 2, 3],
  ],
  5000: [
    [2, 4, -1, -6],
    [-2, 1, -4, -4],
  ],
};

/** The layer counts of the original js-reactivity-benchmark suite. */
export const cellxLayers = [1000, 2500];

export function cellxbench(framework: ReactiveFramework): void {
  for (const layers of cellxLayers) {
    const expectedResult = expected[layers];

    registerBenchmark<CellxFixture, BenchmarkResults>({
      framework: framework.name,
      name: `cellx${layers}`,
      setup: () => {
        framework.resetBenchmark?.();
        return makeFixture(framework, layers);
      },
      benchmark({ start, end, before }) {
        framework.withBatch(() => {
          start.prop1.write(4);
          start.prop2.write(3);
          start.prop3.write(2);
          start.prop4.write(1);
        });

        const after = readValues(end);
        return [before, after];
      },
      validate([before, after], fixture) {
        // Effects are part of the workload: each must have delivered the
        // committed value of the node it observes.
        for (let i = 0; i < fixture.observed.length; i++)
          if (fixture.seen[i] !== fixture.observed[i].read())
            throw new Error(`cellx${layers}: effect ${i} is stale`);
        if (!arraysEqual(before, expectedResult[0])) {
          throw new Error(
            `Expected first layer ${expectedResult[0]}, found ${before}`
          );
        }
        if (!arraysEqual(after, expectedResult[1])) {
          throw new Error(
            `Expected last layer ${expectedResult[1]}, found ${after}`
          );
        }
      },
      teardown: (fixture) => fixture.dispose(),
      gc: "steady",
      blackhole: true,
    });
  }
}

export function makeFixture(
  framework: ReactiveFramework,
  layers: number
): CellxFixture {
  // Effects are owned by a fixture scope and disposed in teardown, so earlier
  // fixtures never keep live subscriptions into later samples.
  const seen: number[] = [];
  const observed: Computed<number>[] = [];
  const watch = (node: Computed<number>) => {
    const index = observed.push(node) - 1;
    framework.effect(() => {
      seen[index] = node.read();
    });
  };
  const scope = fixtureScope(framework, () => {
    const start = {
      prop1: framework.signal(1),
      prop2: framework.signal(2),
      prop3: framework.signal(3),
      prop4: framework.signal(4),
    };

    let layer: CellxFixture["end"] = start;

    for (let i = layers; i > 0; i--) {
      const previous = layer;
      const next = {
        prop1: framework.computed(() => previous.prop2.read()),
        prop2: framework.computed(
          () => previous.prop1.read() - previous.prop3.read()
        ),
        prop3: framework.computed(
          () => previous.prop2.read() + previous.prop4.read()
        ),
        prop4: framework.computed(() => previous.prop3.read()),
      };

      watch(next.prop1);
      watch(next.prop2);
      watch(next.prop3);
      watch(next.prop4);
      readValues(next);
      layer = next;
    }

    return { start, end: layer, before: readValues(layer) };
  });
  return { ...scope.value, seen, observed, dispose: scope.dispose };
}

function readValues(values: CellxFixture["end"]): Values {
  return [
    values.prop1.read(),
    values.prop2.read(),
    values.prop3.read(),
    values.prop4.read(),
  ];
}

function arraysEqual(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}
