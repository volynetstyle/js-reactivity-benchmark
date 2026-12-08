import { registerBenchmark, runBenchmarks } from "../../src/util/benchmark";

const wait = (ms: number) => {
  const start = performance.now();
  while (performance.now() - start < ms) {
    /* synchronous workload */
  }
};

// Registered so that the seeded round-1 order is medium, slow, fast: the
// watchdog stops "slow" at a ceiling formed from "medium" alone, before the
// faster probe of "fast" lowers the scenario's final ceiling.
const durations: Record<string, number> = { fast: 2, slow: 10_000, medium: 40 };
for (const framework of ["fast", "slow", "medium"]) {
  let invocation = 0;
  registerBenchmark({
    framework,
    name: "ceiling order",
    gc: "throughput",
    setup: () => null,
    benchmark: () => {
      invocation++;
      // Cold call and two warm-ups are short; the supervised first sample
      // (invocation 4) has the framework's duration.
      wait(invocation < 4 ? 1 : durations[framework]);
      return 1;
    },
  });
}

runBenchmarks().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
