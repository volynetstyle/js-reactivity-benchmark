import { TestConfig } from "./util/frameworkTypes";

export const perfTests: TestConfig[] = [
  // App-like scenarios: moderate graph sizes, selective leaf reads, and a mix
  // of mostly-static and partially-dynamic derivations. These are less
  // synthetic than the stress-style cases below and tend to track real UI data
  // flows more closely.
  {
    name: "dashboard selective reads",
    width: 64,
    totalLayers: 6,
    staticFraction: 0.95,
    nSources: 4,
    readFraction: 0.12,
    iterations: 120000,
    expected: {},
  },
  {
    name: "editor derived state",
    width: 24,
    totalLayers: 8,
    staticFraction: 0.8,
    nSources: 3,
    readFraction: 0.4,
    iterations: 90000,
    expected: {},
  },
  {
    name: "kanban board",
    width: 120,
    totalLayers: 7,
    staticFraction: 0.9,
    nSources: 5,
    readFraction: 0.18,
    iterations: 30000,
    expected: {},
  },
  {
    name: "entity detail page",
    width: 40,
    totalLayers: 10,
    staticFraction: 0.97,
    nSources: 4,
    readFraction: 0.6,
    iterations: 30000,
    expected: {},
  },
  {
    name: "layered full-drain cold",
    graphKind: "layered-dag",
    width: 512,
    sourcesCount: 256,
    totalLayers: 32,
    staticFraction: 1,
    nSources: 4,
    fanIn: 4,
    readFraction: 1,
    sinkReadMode: "per-update",
    iterations: 120,
    warmupIterations: 0,
    measureBuild: false,
    expected: {},
  },
  {
    name: "layered full-drain warm",
    graphKind: "layered-dag",
    width: 512,
    sourcesCount: 256,
    totalLayers: 32,
    staticFraction: 1,
    nSources: 4,
    fanIn: 4,
    readFraction: 1,
    sinkReadMode: "per-update",
    iterations: 120,
    warmupIterations: 320,
    measureBuild: false,
    expected: {},
  },
  {
    name: "layered burst flush warm",
    graphKind: "layered-dag",
    width: 512,
    sourcesCount: 256,
    totalLayers: 32,
    staticFraction: 1,
    nSources: 8,
    fanIn: 8,
    readFraction: 1,
    sinkReadMode: "per-batch",
    updatesPerIteration: 16,
    iterations: 96,
    warmupIterations: 256,
    measureBuild: false,
    expected: {},
  },
  {
    name: "stable diamond mesh warm",
    graphKind: "diamond-mesh",
    width: 512,
    sourcesCount: 256,
    totalLayers: 32,
    staticFraction: 1,
    nSources: 8,
    fanIn: 8,
    readFraction: 1,
    sinkReadMode: "per-update",
    iterations: 96,
    warmupIterations: 256,
    measureBuild: false,
    expected: {},
  },
  {
    name: "pure pull",
    mode: "pull",
    width: 32,
    totalLayers: 8,
    staticFraction: 1,
    nSources: 4,
    readFraction: 1,
    iterations: 10000,
    // Semantics v5: the graph is built and observed in setup (one warm
    // iteration, measureBuild false), so the timed region holds only commits
    // and the dirty sink pass that follows each of them.
    warmupIterations: 1,
    // Each commit writes one source and every sink is read after it, so the
    // 91 nodes downstream of that source are recomputed: 10,000 x 91, the same
    // for lazy and eager engines (measured on all 26 engines that complete the
    // row). The sum comes from the reference oracle in setup.
    expected: {
      count: 910000,
    },
  },
  {
    name: "pure push",
    mode: "push",
    width: 32,
    totalLayers: 8,
    staticFraction: 1,
    nSources: 4,
    readFraction: 1,
    iterations: 10000,
    expected: {
      sum: 5242355712,
      count: 910133,
    },
  },

  // Stress-style scenarios kept for continuity with older runs.
  {
    name: "simple component",
    width: 10, // can't change for decorator tests
    staticFraction: 1, // can't change for decorator tests
    nSources: 2, // can't change for decorator tests
    totalLayers: 5,
    readFraction: 0.2,
    iterations: 600000,
    expected: {
      sum: 19200092,
      count: 3180010,
    },
  },
  {
    name: "dynamic component",
    width: 10,
    totalLayers: 10,
    staticFraction: 3 / 4,
    nSources: 6,
    readFraction: 0.2,
    iterations: 15000,
    expected: {
      sum: 302310877104,
      count: 1140004,
    },
  },
  {
    name: "large web app",
    width: 1000,
    totalLayers: 12,
    staticFraction: 0.95,
    nSources: 4,
    readFraction: 1,
    iterations: 7000,
    expected: {
      sum: 29355933696000,
      count: 1473786,
    },
  },
  {
    name: "wide dense",
    width: 1000,
    totalLayers: 5,
    staticFraction: 1,
    nSources: 25,
    readFraction: 1,
    iterations: 3000,
    expected: {
      sum: 1171484375000,
      count: 735756,
    },
  },
  {
    name: "deep",
    width: 5,
    totalLayers: 500,
    staticFraction: 1,
    nSources: 3,
    readFraction: 1,
    iterations: 500,
    expected: {
      sum: 3.0239642676898464e241,
      count: 1246502,
    },
  },
  // Several frameworks hang on this test, so disabling it for now.
  // @see https://github.com/vuejs/core/issues/11928
  // {
  //   name: "very dynamic",
  //   width: 100,
  //   totalLayers: 15,
  //   staticFraction: 0.5,
  //   nSources: 6,
  //   readFraction: 1,
  //   iterations: 2000,
  //   expected: {
  //     sum: 15664996402790400,
  //     count: 1078671,
  //   },
  // },
];
