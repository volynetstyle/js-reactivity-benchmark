import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

const { log } = vi.hoisted(() => ({ log: vi.fn() }));
vi.mock("../../src/util/perfLogging", () => ({
  logPerfResult: log,
  perfReportHeaders: () => ({ framework: "framework", test: "test" }),
}));

/** Deterministic clock: each workload advances it by its own duration. */
let clock = 0;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  clock = 0;
  vi.spyOn(performance, "now").mockImplementation(() => clock);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  vi.stubEnv("BENCH_IN_PROCESS", "1");
  vi.stubEnv("BENCH_CASE", "");
  vi.stubEnv("BENCH_FILTER", "");
  vi.stubEnv("BENCH_PROFILE", "quick");
  vi.stubEnv("BENCH_SAMPLES", "3");
  vi.stubEnv("BENCH_ROUNDS", "");
  vi.stubEnv("BENCH_SAMPLES_FILE", "");
  vi.stubEnv("BENCH_ASSERT_NO_CONSOLE", "");
  vi.stubEnv("BENCH_ALLOW_FAILURES", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function samplesFile() {
  const file = path.join(
    mkdtempSync(path.join(tmpdir(), "bench-")),
    "samples.json"
  );
  vi.stubEnv("BENCH_SAMPLES_FILE", file);
  return () => JSON.parse(readFileSync(file, "utf8"));
}

const rowFor = (test: string) =>
  log.mock.calls.map(([row]) => row).find((row) => row.test === test);

test("validates every invocation outside timing and before the next fixture reset", async () => {
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  let serial = 0;
  let measured = false;
  const events: string[] = [];
  registerBenchmark({
    framework: "probe",
    name: "valid",
    blackhole: true,
    gc: false,
    setup: () => {
      events.push("setup");
      return ++serial;
    },
    benchmark: (fixture) => {
      measured = true;
      clock += fixture;
      measured = false;
      return fixture;
    },
    validate: (result) => {
      expect(measured).toBe(false);
      events.push(`validate ${result}`);
    },
  });
  await runBenchmarks();
  // Pilot, two warmup invocations, three measured samples.
  expect(events).toEqual(
    [1, 2, 3, 4, 5, 6].flatMap((n) => ["setup", `validate ${n}`])
  );
  const row = rowFor("valid");
  expect(row.metrics).toContain(
    "samples=3 rounds=1 profile=quick warmup=2 pilot=excluded"
  );
  expect(row.time).toBe("5.000000");
});

test("samples keep chronological order and every observation", async () => {
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  const read = samplesFile();
  const durations = [50, 9, 8, 7, 1, 30];
  let call = 0;
  registerBenchmark({
    framework: "probe",
    name: "ordered",
    gc: false,
    setup: () => null,
    benchmark: () => (clock += durations[call++]),
    validate: () => {},
  });
  await runBenchmarks();
  const [record] = read().rows;
  expect(record.rounds[0]).toMatchObject({
    pilotMs: 50,
    warmupMs: [9, 8],
    samplesMs: [7, 1, 30],
  });
  expect(record.estimateMs).toBe(7);
  expect(read().semantics).toBe("v5");
});

test("quick profile samples until both the count and the time budget are met", async () => {
  vi.stubEnv("BENCH_SAMPLES", "");
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  const read = samplesFile();
  for (const [name, duration] of [
    ["heavy", 100],
    ["medium", 10],
    ["tiny", 1],
  ] as const)
    registerBenchmark({
      framework: "probe",
      name,
      samples: 3,
      gc: false,
      setup: () => null,
      benchmark: () => (clock += duration),
      validate: () => {},
    });
  await runBenchmarks();
  const counts = Object.fromEntries(
    read().rows.map((row: any) => [row.name, row.rounds[0].samplesMs.length])
  );
  // 250 ms budget: 3 x 100 ms, 25 x 10 ms, and the 100-sample ceiling.
  expect(counts).toEqual({ heavy: 3, medium: 25, tiny: 100 });
  expect(rowFor("medium").metrics).toMatch(/median_ci95=10\.0+\.\.10\.0+/);
});

test("the slow-row cap does not depend on registration or run order", async () => {
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  // Slowest first: an order-dependent cap would compare it with nothing.
  for (const [framework, duration] of [
    ["slowest", 10_000],
    ["slow", 5_000],
    ["fast", 2_000],
  ] as const)
    registerBenchmark({
      framework,
      name: "scenario",
      gc: false,
      setup: () => null,
      benchmark: () => (clock += duration),
      validate: () => {},
    });
  await runBenchmarks();
  const rows = Object.fromEntries(
    log.mock.calls
      .map(([row]) => row)
      .filter((row) => row.test === "scenario")
      .map((row) => [row.framework, row])
  );
  // Ceiling = max(1500, 3 x fastest pilot 2000) = 6000 ms.
  expect(rows.slowest.metrics).toContain(
    "CENSORED samples=0 ceiling=6000.000000ms"
  );
  expect(rows.slowest.time).toBe(">6000.000000");
  expect(rows.slow.metrics).toContain("samples=3");
  expect(rows.fast.metrics).toContain("samples=3");
});

/**
 * Registers frameworks of one scenario whose n-th invocation (1-based) has
 * the given duration and result: invocation 1 is the pilot, 2-3 the default
 * warm-ups, 4 the steady probe.
 */
async function registerPhased(
  name: string,
  frameworks: Record<
    string,
    (invocation: number) => { ms: number; value?: number; throws?: boolean }
  >,
  gc: "steady" | "cold" = "steady"
) {
  const { registerBenchmark } = await import("../../src/util/benchmark");
  for (const [framework, plan] of Object.entries(frameworks)) {
    let invocation = 0;
    registerBenchmark({
      framework,
      name,
      gc,
      setup: () => null,
      benchmark: () => {
        const step = plan(++invocation);
        clock += step.ms;
        if (step.throws) throw new Error(`${framework} threw`);
        return step.value ?? 1;
      },
      validate: (value) => {
        if (value !== 1) throw new Error(`wrong result ${value}`);
      },
    });
  }
}

test("v5: exceeding the budget in any pre-decision phase censors at the final ceiling", async () => {
  const read = samplesFile();
  await registerPhased("phase budget", {
    fast: () => ({ ms: 2 }),
    "pilot-slow": (n) => ({ ms: n === 1 ? 10_000 : 2 }),
    "warmup-slow": (n) => ({ ms: n === 2 ? 5000 : 2 }),
    "probe-slow": (n) => ({ ms: n >= 4 ? 5000 : 2 }),
    // Slow everywhere, its own probe included: still calibration material,
    // but never faster than "fast", so the ceiling stays 3 x 2 -> 1500 ms.
    "uniform-slow": () => ({ ms: 5000 }),
  });
  const { runBenchmarks } = await import("../../src/util/benchmark");
  await runBenchmarks();
  const rows = Object.fromEntries(
    read().rows.map((row: any) => [row.framework, row])
  );
  expect(rows.fast).toMatchObject({ capped: false, estimateMs: 2 });
  for (const [framework, phase] of [
    ["pilot-slow", "pilot"],
    ["warmup-slow", "warmup"],
    ["probe-slow", "probe"],
    ["uniform-slow", "pilot"],
  ])
    expect(rows[framework], framework).toMatchObject({
      capped: true,
      censored: true,
      censorPhase: phase,
      ceilingMs: 1500,
      validation: "passed",
    });
  // The completed pre-decision calls are kept; nothing was sampled.
  expect(rows["pilot-slow"].rounds[0]).toMatchObject({
    pilotMs: 10_000,
    warmupMs: [2, 2],
    censorMs: 2,
    samplesMs: [],
  });
  expect(rows["warmup-slow"].rounds[0]).toMatchObject({
    pilotMs: 2,
    warmupMs: [5000, 2],
    samplesMs: [],
  });
  expect(read().semantics).toBe("v5");
});

test("v5: a slow pilot does not lower the ceiling with its own fast probe", async () => {
  const read = samplesFile();
  // "jit" has the fastest steady probe (1 ms) but a 10 s cold call: by the
  // calibration rule its probe does not set the scenario ceiling, so the
  // ceiling is the same whether or not supervision stopped it first.
  await registerPhased("calibration", {
    jit: (n) => ({ ms: n === 1 ? 10_000 : 1 }),
    steady: () => ({ ms: 1000 }),
    slower: () => ({ ms: 2500 }),
  });
  const { runBenchmarks } = await import("../../src/util/benchmark");
  await runBenchmarks();
  const rows = Object.fromEntries(
    read().rows.map((row: any) => [row.framework, row])
  );
  // Ceiling = max(1500, 3 x 1000) = 3000 ms, from "steady" only.
  expect(rows.jit).toMatchObject({
    capped: true,
    censorPhase: "pilot",
    ceilingMs: 3000,
  });
  expect(rows.slower).toMatchObject({ capped: false, estimateMs: 2500 });
});

test("v5: a deferred row is rerun under the final ceiling in every phase", async () => {
  const read = samplesFile();
  await registerPhased("rerun budget", {
    anchor: () => ({ ms: 1000 }),
    // First attempt: 2000 ms everywhere (deferred, within the 3000 ms
    // ceiling). The rerun's pilot (invocation 5) takes 4000 ms.
    drifting: (n) => ({ ms: n === 5 ? 4000 : 2000 }),
  });
  const { runBenchmarks } = await import("../../src/util/benchmark");
  await runBenchmarks();
  const drifting = read().rows.find((row: any) => row.framework === "drifting");
  expect(drifting).toMatchObject({
    capped: true,
    censorPhase: "pilot",
    ceilingMs: 3000,
    rounds: [{ pilotMs: 4000, warmupMs: [], samplesMs: [] }],
  });
});

test("v5: a wrong value or an exception in pilot or warm-up is a failure, not censoring", async () => {
  vi.stubEnv("BENCH_ALLOW_FAILURES", "1");
  const read = samplesFile();
  await registerPhased("semantic failures", {
    fast: () => ({ ms: 2 }),
    // Slow and wrong: the result is validated before the budget is judged.
    "pilot-wrong": (n) => ({ ms: n === 1 ? 10_000 : 2, value: n === 1 ? 0 : 1 }),
    "warmup-wrong": (n) => ({ ms: n === 2 ? 5000 : 2, value: n === 2 ? 0 : 1 }),
    "pilot-throw": (n) => ({ ms: 2, throws: n === 1 }),
    "warmup-throw": (n) => ({ ms: n === 3 ? 5000 : 2, throws: n === 3 }),
  });
  const { runBenchmarks } = await import("../../src/util/benchmark");
  await runBenchmarks();
  const rows = Object.fromEntries(
    read().rows.map((row: any) => [row.framework, row])
  );
  for (const framework of ["pilot-wrong", "warmup-wrong"])
    expect(rows[framework], framework).toMatchObject({
      status: "failed",
      failure: { kind: "incorrect" },
    });
  for (const framework of ["pilot-throw", "warmup-throw"])
    expect(rows[framework], framework).toMatchObject({
      status: "failed",
      failure: { kind: "error" },
    });
  for (const row of Object.values(rows) as any[])
    expect(row.censored, row.framework).not.toBe(true);
});

test("creation censors the cold pilot before warm-up", async () => {
  const read = samplesFile();
  await registerPhased(
    "creation probe",
    {
      slow: () => ({ ms: 5000 }),
      fast: () => ({ ms: 1 }),
    },
    "cold"
  );
  const { runBenchmarks } = await import("../../src/util/benchmark");
  await runBenchmarks();
  expect(
    read().rows.find((row: any) => row.framework === "slow")
  ).toMatchObject({
    capped: true,
    censorPhase: "pilot",
    rounds: [{ pilotMs: 5000, censorMs: 5000, warmupMs: [], samplesMs: [] }],
  });
});

test("rounds report the median of round medians and their range", async () => {
  vi.stubEnv("BENCH_ROUNDS", "3");
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  let round = 0;
  registerBenchmark({
    framework: "probe",
    name: "rounds",
    gc: false,
    // Six invocations per round; each round runs at its own speed.
    setup: () => null,
    benchmark: () => (clock += [4, 2, 9][Math.floor(round++ / 6)]),
    validate: () => {},
  });
  await runBenchmarks();
  const row = rowFor("rounds");
  expect(row.time).toBe("4.000000");
  expect(row.metrics).toContain("samples=9 rounds=3");
  expect(row.metrics).toContain("round_range=2.000000..9.000000");
});

test("execution order is seeded, scenario-major, reversed, then half rotated", async () => {
  const { executionOrder } = await import("../../src/util/benchmark");
  const cases = ["x", "y"].flatMap((name) =>
    ["a", "b", "c"].map((framework) => ({ name, framework }))
  );
  const order = (round: number) =>
    executionOrder(cases, round).map((c) => `${c.name}${c.framework}`);
  expect(order(1)).toEqual(order(1));
  for (const name of ["x", "y"]) {
    const members = (round: number) =>
      order(round).filter((id) => id.startsWith(name));
    expect(members(1).slice().sort()).toEqual([
      `${name}a`,
      `${name}b`,
      `${name}c`,
    ]);
    expect(members(2)).toEqual([...members(1)].reverse());
    expect(members(3)).toEqual([
      ...members(1).slice(1),
      ...members(1).slice(0, 1),
    ]);
  }
  expect(
    order(1)
      .slice(0, 3)
      .every((id) => id.startsWith("x"))
  ).toBe(true);
});

test.each(["cold", "steady", "throughput"] as const)(
  "%s GC runs outside timing and after setup",
  async (gc) => {
    const { registerBenchmark, runBenchmarks } =
      await import("../../src/util/benchmark");
    const events: string[] = [];
    vi.stubGlobal("gc", () => {
      events.push("gc");
      clock += 100;
    });
    try {
      registerBenchmark({
        framework: "probe",
        name: "gc",
        gc,
        reuseFixture: true,
        setup: () => {
          events.push("setup");
          return null;
        },
        prepareSample: () => {
          events.push("reset");
        },
        benchmark: () => {
          events.push("run");
          clock += 1;
        },
      });
      await runBenchmarks();
      expect(events[0]).toBe("setup");
      expect(events.filter((event) => event === "gc")).toHaveLength(
        gc === "cold" ? 6 : gc === "steady" ? 1 : 0
      );
      expect(rowFor("gc").time).toBe("1.000000");
      if (gc !== "throughput")
        expect(events.slice(0, 3)).toEqual(["setup", "gc", "run"]);
    } finally {
      vi.unstubAllGlobals();
    }
  }
);

test("creation defaults to cold GC and other workloads to steady", async () => {
  const { gcMode } = await import("../../src/util/benchmark");
  expect(gcMode({ name: "createComputations1to1" })).toBe("cold");
  expect(gcMode({ name: "diamond" })).toBe("steady");
  expect(gcMode({ name: "custom", group: "creation" })).toBe("cold");
  expect(gcMode({ name: "custom", gc: "inner" })).toBe("cold");
  expect(gcMode({ name: "custom", gc: "once" })).toBe("steady");
  expect(gcMode({ name: "custom", gc: false })).toBe("throughput");
});

test("an incorrect intermediate sample fails the row before it is reported", async () => {
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  let runs = 0;
  registerBenchmark({
    framework: "probe",
    name: "invalid",
    gc: false,
    setup: () => null,
    benchmark: () => (++runs === 3 ? -1 : 1),
    validate: (result) => {
      if (result !== 1) throw new Error("bad intermediate value");
    },
  });
  await expect(runBenchmarks()).rejects.toThrow("bad intermediate value");
  // Header, then a FAILED row: no time is reported for an incorrect result.
  expect(log).toHaveBeenCalledTimes(2);
  expect(rowFor("invalid")).toMatchObject({ time: "FAILED" });
  expect(rowFor("invalid").metrics).toContain("FAILED kind=incorrect");
});

test("publication runs record failures as results and keep measuring", async () => {
  vi.stubEnv("BENCH_ALLOW_FAILURES", "1");
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  const read = samplesFile();
  registerBenchmark({
    framework: "broken",
    name: "scenario",
    gc: false,
    setup: () => null,
    benchmark: () => {
      throw new RangeError("Maximum call stack size exceeded");
    },
  });
  registerBenchmark({
    framework: "working",
    name: "scenario",
    gc: false,
    setup: () => null,
    benchmark: () => (clock += 1),
    validate: () => {},
  });
  await runBenchmarks();
  const rows = read().rows;
  expect(rows.find((row: any) => row.framework === "broken")).toMatchObject({
    status: "failed",
    failure: { kind: "stack-overflow" },
  });
  expect(rows.find((row: any) => row.framework === "working").estimateMs).toBe(
    1
  );
});

test("worker crashes are classified from their diagnostics", async () => {
  const { classifyFailure } = await import("../../src/util/benchmark");
  expect(
    classifyFailure(
      "FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory"
    )
  ).toBe("out-of-memory");
  expect(classifyFailure("RangeError: Array buffer allocation failed")).toBe(
    "out-of-memory"
  );
  expect(classifyFailure("RangeError: Maximum call stack size exceeded")).toBe(
    "stack-overflow"
  );
  expect(classifyFailure("Segmentation fault")).toBe("crashed");
});

test("an unmatched selection fails instead of producing an empty successful run", async () => {
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  vi.stubEnv("BENCH_FILTER", "missing scenario");
  registerBenchmark({
    framework: "probe",
    name: "other",
    setup: () => null,
    benchmark: () => 1,
  });
  await expect(runBenchmarks()).rejects.toThrow("No benchmark cases matched");
});

test("warm fixtures are restored outside timing and disposed once", async () => {
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  let measured = false;
  const setup = vi.fn(() => ({ value: 0 }));
  const teardown = vi.fn();
  const prepareSample = vi.fn((fixture) => {
    expect(measured).toBe(false);
    fixture.value = 0;
  });
  registerBenchmark({
    framework: "probe",
    name: "warm",
    setup,
    prepareSample,
    teardown,
    reuseFixture: true,
    benchmark: (fixture) => {
      measured = true;
      clock += 1;
      measured = false;
      return ++fixture.value;
    },
    validate: (value) => expect(value).toBe(1),
  });
  await runBenchmarks();
  expect(setup).toHaveBeenCalledTimes(1);
  expect(prepareSample).toHaveBeenCalledTimes(5);
  expect(teardown).toHaveBeenCalledTimes(1);
});

test("CI console guard rejects output from a measured callback", async () => {
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  vi.stubEnv("BENCH_ASSERT_NO_CONSOLE", "1");
  vi.mocked(console.log).mockRestore();
  registerBenchmark({
    framework: "probe",
    name: "logging",
    setup: () => null,
    benchmark: () => {
      console.warn("unwanted hot-path output");
      return 1;
    },
    validate: () => {},
  });
  await expect(runBenchmarks()).rejects.toThrow(
    "console.warn called inside measured workload"
  );
});

test("teardown failures restore the console guard before reporting", async () => {
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  vi.stubEnv("BENCH_ASSERT_NO_CONSOLE", "1");
  const originalWarn = console.warn;
  registerBenchmark({
    framework: "probe",
    name: "broken teardown",
    reuseFixture: true,
    gc: false,
    setup: () => null,
    benchmark: () => (clock += 1),
    teardown: () => {
      throw new Error("teardown failed");
    },
  });
  await expect(runBenchmarks()).rejects.toThrow("teardown failed");
  expect(console.warn).toBe(originalWarn);
});

test("a shard runs whole scenarios for every framework and records itself", async () => {
  vi.stubEnv("BENCH_SHARD", "2/2");
  vi.stubEnv(
    "BENCH_SHARD_WEIGHTS",
    path.join(tmpdir(), "no-such-weights.json")
  );
  vi.stubEnv("BENCH_MACHINE_ROUND", "3");
  const { registerBenchmark, runBenchmarks } =
    await import("../../src/util/benchmark");
  const read = samplesFile();
  for (const name of ["a", "b", "c"])
    for (const framework of ["x", "y"])
      registerBenchmark({
        framework,
        name,
        gc: false,
        setup: () => null,
        benchmark: () => (clock += 1),
        validate: () => {},
      });
  await runBenchmarks();
  const saved = read();
  // Equal weights: LPT puts a and c on shard 1, b on shard 2.
  expect(saved.shard).toEqual({ index: 2, count: 2, scenarios: ["b"] });
  expect(saved.machineRound).toBe(3);
  expect(saved.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
  expect(saved.rows.map((row: any) => row.id).sort()).toEqual([
    "x :: b",
    "y :: b",
  ]);
});
