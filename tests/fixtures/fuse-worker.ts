import { registerBenchmark, runBenchmarks } from "../../src/util/benchmark";

const wait = (ms: number) => {
  const start = performance.now();
  while (performance.now() - start < ms) {
    /* synchronous workload */
  }
};

// Each framework is alone in its scenario: no probe calibrates it, so no soft
// ceiling supervises it and only the emergency row watchdog can stop it.
for (const [framework, name] of [
  ["pilot-hang", "fuse pilot"],
  ["setup-hang", "fuse setup"],
]) {
  registerBenchmark({
    framework,
    name,
    gc: "throughput",
    setup: () => {
      if (framework === "setup-hang") wait(60_000);
      return null;
    },
    benchmark: () => {
      wait(60_000);
      return 1;
    },
  });
}

runBenchmarks().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
