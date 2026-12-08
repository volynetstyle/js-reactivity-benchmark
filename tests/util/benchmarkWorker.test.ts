import { buildSync } from "esbuild";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test("v5: pilot, warm-up and probe share the soft ceiling; setup and correctness remain separate", async () => {
  vi.resetModules();
  for (const [key, value] of Object.entries({
    BENCH_IN_PROCESS: "",
    BENCH_CASE: "",
    BENCH_FILTER: "",
    BENCH_SHARD: "",
    BENCH_PROFILE: "quick",
    BENCH_SAMPLES: "2",
    BENCH_ROUNDS: "1",
    BENCH_MIN_CEILING_MS: "50",
    BENCH_MAX_SLOWDOWN: "3",
    BENCH_ROW_TIMEOUT_MS: "2000",
    BENCH_ALLOW_FAILURES: "1",
  }))
    vi.stubEnv(key, value);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const dir = mkdtempSync(path.join(tmpdir(), "supervised-pilot-"));
  const worker = path.join(dir, "worker.cjs");
  const samples = path.join(dir, "samples.json");
  buildSync({
    entryPoints: ["tests/fixtures/ceiling-worker.ts"],
    outfile: worker,
    bundle: true,
    platform: "node",
    format: "cjs",
  });
  vi.stubEnv("BENCH_SAMPLES_FILE", samples);
  const { registerBenchmark, registerFrameworkWorker, runBenchmarks } =
    await import("../../src/util/benchmark");
  for (const framework of [
    "slow",
    "slow-setup",
    "cold-slow",
    "cold-hang",
    "alien-signals",
    "invalid",
  ]) {
    registerFrameworkWorker(framework, worker);
    registerBenchmark({
      framework,
      name: "ceiling probe",
      setup: () => null,
      benchmark: () => 1,
    });
  }
  await runBenchmarks();
  const { rows } = JSON.parse(readFileSync(samples, "utf8"));
  const slow = rows.find((row: any) => row.framework === "slow");
  expect(slow).toMatchObject({
    capped: true,
    censored: true,
    validation: "not-completed",
    rounds: [],
  });
  expect(slow.estimateMs).toBeUndefined();
  expect(slow.statistics).toBeUndefined();
  expect(slow.censorPhase).toBe("probe");
  // A slow or hanging cold call exceeds the same budget: censored, not failed,
  // and stopped by the soft ceiling long before the row watchdog.
  for (const framework of ["cold-slow", "cold-hang"])
    expect(
      rows.find((row: any) => row.framework === framework),
      framework
    ).toMatchObject({
      capped: true,
      censored: true,
      censorPhase: "pilot",
      ceilingMs: 50,
      validation: "not-completed",
    });
  const setup = rows.find((row: any) => row.framework === "slow-setup");
  expect(setup.capped).toBe(false);
  expect(setup.statistics.count).toBe(2);
  expect(
    rows.find((row: any) => row.framework === "invalid").failure.kind
  ).toBe("incorrect");
}, 15_000);

test("a watchdog kill records the scenario's final ceiling, not the provisional one", async () => {
  vi.resetModules();
  for (const [key, value] of Object.entries({
    BENCH_IN_PROCESS: "",
    BENCH_CASE: "",
    BENCH_FILTER: "",
    BENCH_SHARD: "",
    BENCH_PROFILE: "quick",
    BENCH_SAMPLES: "2",
    BENCH_ROUNDS: "1",
    BENCH_MIN_CEILING_MS: "50",
    BENCH_MAX_SLOWDOWN: "3",
    BENCH_ROW_TIMEOUT_MS: "5000",
    BENCH_ALLOW_FAILURES: "1",
  }))
    vi.stubEnv(key, value);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const dir = mkdtempSync(path.join(tmpdir(), "ceiling-order-"));
  const worker = path.join(dir, "worker.cjs");
  const samples = path.join(dir, "samples.json");
  buildSync({
    entryPoints: ["tests/fixtures/ceiling-order-worker.ts"],
    outfile: worker,
    bundle: true,
    platform: "node",
    format: "cjs",
  });
  vi.stubEnv("BENCH_SAMPLES_FILE", samples);
  const {
    executionOrder,
    registerBenchmark,
    registerFrameworkWorker,
    runBenchmarks,
  } = await import("../../src/util/benchmark");
  const cases = ["fast", "slow", "medium"].map((framework) => ({
    framework,
    name: "ceiling order",
    setup: () => null,
    benchmark: () => 1,
  }));
  // The scenario this test needs: "slow" is supervised by medium's probe only.
  expect(executionOrder(cases, 1).map((entry) => entry.framework)).toEqual([
    "medium",
    "slow",
    "fast",
  ]);
  for (const entry of cases) {
    registerFrameworkWorker(entry.framework, worker);
    registerBenchmark(entry);
  }
  await runBenchmarks();
  const { rows } = JSON.parse(readFileSync(samples, "utf8"));
  const slow = rows.find((row: any) => row.framework === "slow");
  // Provisional ceiling from medium (about 40 ms x 3 = 120 ms); final ceiling
  // after fast's probe is the 50 ms floor, the threshold every row is judged by.
  expect(slow).toMatchObject({ capped: true, censored: true, ceilingMs: 50 });
  for (const name of ["fast", "medium"])
    expect(rows.find((row: any) => row.framework === name).capped).toBe(false);
}, 30_000);

async function runFixture(fixture: string, env: Record<string, string>) {
  vi.resetModules();
  for (const [key, value] of Object.entries({
    BENCH_IN_PROCESS: "",
    BENCH_CASE: "",
    BENCH_FILTER: "",
    BENCH_SHARD: "",
    BENCH_PROFILE: "quick",
    BENCH_SAMPLES: "2",
    BENCH_ROUNDS: "1",
    BENCH_MAX_SLOWDOWN: "3",
    BENCH_ALLOW_FAILURES: "1",
    ...env,
  }))
    vi.stubEnv(key, value);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  const dir = mkdtempSync(path.join(tmpdir(), "fuse-"));
  const worker = path.join(dir, "worker.cjs");
  const samples = path.join(dir, "samples.json");
  buildSync({
    entryPoints: [fixture],
    outfile: worker,
    bundle: true,
    platform: "node",
    format: "cjs",
  });
  vi.stubEnv("BENCH_SAMPLES_FILE", samples);
  const { registerBenchmark, registerFrameworkWorker, runBenchmarks } =
    await import("../../src/util/benchmark");
  for (const [framework, name] of [
    ["pilot-hang", "fuse pilot"],
    ["setup-hang", "fuse setup"],
  ]) {
    registerFrameworkWorker(framework, worker);
    registerBenchmark({
      framework,
      name,
      setup: () => null,
      benchmark: () => 1,
    });
  }
  await runBenchmarks();
  const { rows } = JSON.parse(readFileSync(samples, "utf8"));
  return (framework: string) =>
    rows.find((row: any) => row.framework === framework);
}

test("v5: the emergency watchdog inside a timed call is censoring; outside one it is a timeout", async () => {
  const row = await runFixture("tests/fixtures/fuse-worker.ts", {
    BENCH_MIN_CEILING_MS: "50",
    BENCH_ROW_TIMEOUT_MS: "1000",
  });
  // Unsupervised (nothing calibrates the scenario): the watchdog stopped the
  // pilot after about 1 s, beyond the 50 ms scenario ceiling.
  expect(row("pilot-hang")).toMatchObject({
    capped: true,
    censored: true,
    censorPhase: "pilot",
    ceilingMs: 50,
    validation: "not-completed",
  });
  expect(row("setup-hang")).toMatchObject({
    status: "failed",
    failure: { kind: "timeout" },
  });
  expect(row("setup-hang").failure.message).toContain(
    "outside a timed invocation"
  );
}, 30_000);

test("v5: an emergency stop below the scenario ceiling proves no budget overrun", async () => {
  const row = await runFixture("tests/fixtures/fuse-worker.ts", {
    BENCH_MIN_CEILING_MS: "60000",
    BENCH_ROW_TIMEOUT_MS: "1000",
  });
  expect(row("pilot-hang")).toMatchObject({
    status: "failed",
    failure: { kind: "timeout" },
  });
  expect(row("pilot-hang").failure.message).toContain(
    "below the scenario ceiling 60000 ms"
  );
}, 30_000);
