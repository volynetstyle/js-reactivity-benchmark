import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { pairedComparison } from "./paired-statistics.mjs";

const DEFAULT_INPUT = path.resolve("bench-results", "latest.log");
const DEFAULT_OUTPUT = path.resolve("index.html");
const DEFAULT_SOURCE_LABEL = "Auto-generated from benchmark output";
/** Row noise components written by merge-shards (SD of ln(time)). */
const NOISE_TOKENS = {
  withinProcess: "sd_within",
  betweenProcess: "sd_process",
  betweenMachine: "sd_machine",
};

/**
 * Parse a benchmark log and score it. `minGroupScenarios` is the coverage
 * requirement of the balanced aggregate (default MIN_GROUP_SCENARIOS); tests of
 * unrelated scoring properties may lower it for compact fixtures.
 */
export function parseBenchOutput(
  text,
  { minGroupScenarios = MIN_GROUP_SCENARIOS } = {}
) {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const rows = [];
  const seenPairs = new Set();
  const meta = {};
  const packages = {};

  for (const line of lines) {
    if (line.startsWith("# package ")) {
      const [framework, versions = ""] = line
        .slice("# package ".length)
        .split(" | ");
      packages[framework.trim()] = versions.split(/\s+/).filter(Boolean);
      continue;
    }
    if (line.startsWith("# machine ")) {
      const [id, ...tokens] = line.slice("# machine ".length).split(/\s+/);
      (meta.machines ??= []).push({
        id,
        ...Object.fromEntries(tokens.map((token) => token.split("="))),
      });
      continue;
    }
    if (line.startsWith("#")) {
      for (const token of line.slice(1).trim().split(/\s+/)) {
        const separator = token.indexOf("=");
        if (separator > 0)
          meta[token.slice(0, separator)] = token.slice(separator + 1);
      }
      continue;
    }
    const parts = line.split(/\s*,\s*/);
    if (parts.length < 3) {
      continue;
    }

    const [framework, test, timeText] = parts;
    const expanded = parts.length >= 8;
    const p95Text = expanded ? parts[3] : "";
    const p99Text = expanded ? parts[4] : "";
    const cvText = expanded ? parts[5] : "";
    const group = expanded ? parts[6] : "baseline";
    const family = expanded ? parts[7] : "baseline";
    const metrics = expanded
      ? parts.slice(8).join(" ")
      : parts.slice(3).join(" ");
    if (framework === "framework" && test === "test" && timeText === "time") {
      continue;
    }

    // A row that could not be measured is a result, not a missing value.
    const failed = timeText === "FAILED";
    const capped =
      timeText.startsWith(">") || /CENSORED|SLOW\/CAPPED/.test(metrics);
    const time = failed
      ? Number.NaN
      : Number.parseFloat(
          capped
            ? (metrics.match(/ceiling=([\d.]+)ms/)?.[1] ??
                timeText.replace(/^>/, ""))
            : timeText
        );
    if (!framework || !test || (!failed && Number.isNaN(time))) {
      continue;
    }
    if (!failed && (!Number.isFinite(time) || time <= 0))
      throw new Error(`Invalid duration for ${framework} / ${test}`);
    const pair = JSON.stringify([framework, test]);
    if (seenPairs.has(pair))
      throw new Error(`Duplicate result for ${framework} / ${test}`);
    seenPairs.add(pair);
    if (failed) {
      const kind = metrics.match(/kind=(\S+)/)?.[1] ?? "failed";
      const reason = metrics.match(/reason=("(?:[^"\\]|\\.)*")/)?.[1];
      rows.push({
        framework,
        test,
        time,
        failed: true,
        failure: { kind, reason: reason ? JSON.parse(reason) : "" },
        group: group || "baseline",
        family: family || "baseline",
        suite: scenarioSuite(group),
      });
      continue;
    }
    const sampleMatch = metrics.match(/samples=(\d+)/);
    const samples = sampleMatch ? Number(sampleMatch[1]) : undefined;
    const tokens = metrics.split(/\s+/);
    const metric = (key) =>
      tokens
        .find((token) => token.startsWith(`${key}=`))
        ?.slice(key.length + 1);
    const interval = (key) => {
      const values = metric(key)?.split("..").map(Number);
      return values?.length === 2 && values.every(Number.isFinite)
        ? values
        : undefined;
    };
    const count = (key) => {
      const value = Number(metric(key));
      return Number.isInteger(value) && value > 0 ? value : undefined;
    };
    const intervalKind = ["median_ci95", "round_range", "machine_range"].find(
      (key) => interval(key)
    );
    const machineEstimates = metric("machine_estimates")
      ?.split(";")
      .map(Number);
    const processEstimates = metric("process_estimates")
      ?.split("/")
      .map((machine) => machine.split(";").map(Number));
    if (
      processEstimates?.some((values) =>
        values.some((value) => !Number.isFinite(value) || value <= 0)
      )
    )
      throw new Error(`Invalid process estimates for ${framework} / ${test}`);
    if (
      machineEstimates?.some((value) => !Number.isFinite(value) || !(value > 0))
    )
      throw new Error(`Invalid machine estimates for ${framework} / ${test}`);
    const machineIds = metric("machine_ids")?.split(";").map(Number);
    const partial = metric("partial") === "true";
    const censoredMachineRounds =
      metric("censor_machines")?.split(";").map(Number) ?? [];
    // Each censored machine's own ceiling, aligned with censor_machines.
    const censorCeilings = metric("censor_ceilings")?.split(";").map(Number);
    if (
      censorCeilings &&
      (censorCeilings.length !== censoredMachineRounds.length ||
        censorCeilings.some((value) => !Number.isFinite(value) || value <= 0))
    )
      throw new Error(`Invalid censor ceilings for ${framework} / ${test}`);
    if (
      machineIds &&
      (machineIds.some((id) => !Number.isInteger(id) || id < 1) ||
        new Set(machineIds).size !== machineIds.length ||
        machineIds.length !== machineEstimates?.length ||
        machineIds.length !== count("machines"))
    )
      throw new Error(`Invalid machine IDs for ${framework} / ${test}`);
    if (
      partial &&
      (!machineIds?.length ||
        !(count("machines_total") > count("machines")) ||
        censoredMachineRounds.length !==
          count("machines_total") - count("machines") ||
        censoredMachineRounds.some(
          (id) => !Number.isInteger(id) || id < 1 || machineIds.includes(id)
        ) ||
        new Set(censoredMachineRounds).size !== censoredMachineRounds.length)
    )
      throw new Error(`Invalid partial coverage for ${framework} / ${test}`);
    const noise = Object.fromEntries(
      Object.entries(NOISE_TOKENS)
        .map(([key, token]) => [key, Number(metric(token))])
        .filter(([, value]) => Number.isFinite(value))
    );
    if (
      samples !== undefined &&
      ((samples < 200 && Number.isFinite(Number.parseFloat(p95Text))) ||
        (samples < 1000 && Number.isFinite(Number.parseFloat(p99Text))))
    )
      throw new Error(
        `Insufficient samples for reported tails: ${framework} / ${test}`
      );

    rows.push({
      framework,
      test,
      time,
      p95: Number.parseFloat(p95Text),
      p99: Number.parseFloat(p99Text),
      cv: Number.parseFloat(cvText),
      group: group || "baseline",
      family: family || "baseline",
      suite: scenarioSuite(group),
      capped,
      partial,
      totalMachines: count("machines_total") ?? count("machines"),
      machineIds,
      censoredMachineRounds,
      censorCeilings,
      censorPhase: metric("censor_phase") ?? "cold",
      samples: capped ? 0 : samples,
      // Uncertainty of the primary score: a 95% order-statistic interval
      // for the median, or the range of round medians for multi-round runs.
      interval: !capped && intervalKind ? interval(intervalKind) : undefined,
      intervalKind: capped ? undefined : intervalKind,
      rounds: count("rounds"),
      machines: count("machines"),
      censorMachineRound: count("censor_machine"),
      machineEstimates,
      processEstimates,
      paired: metric("ratio_reference")
        ? {
            referenceFramework: decodeURIComponent(metric("ratio_reference")),
            machineRatios: metric("machine_ratios")?.split(";").map(Number),
            sdRatioProcess:
              metric("sd_ratio_process") === undefined
                ? undefined
                : Number(metric("sd_ratio_process")),
            sdRatioMachine:
              metric("sd_ratio_machine") === undefined
                ? undefined
                : Number(metric("sd_ratio_machine")),
          }
        : undefined,
      noise,
      p95Interval: interval("p95_ci95"),
      p99Interval: interval("p99_ci95"),
    });
  }

  if (rows.length === 0) {
    throw new Error("No benchmark rows were found in the provided output.");
  }

  const tests = [];
  const seenTests = new Set();
  const byFramework = new Map();

  for (const row of rows) {
    if (!seenTests.has(row.test)) {
      seenTests.add(row.test);
      tests.push(row.test);
    }

    if (!byFramework.has(row.framework)) {
      byFramework.set(row.framework, {
        name: row.framework,
        entries: [],
        totals: 0,
      });
    }

    const framework = byFramework.get(row.framework);
    framework.entries.push({
      test: row.test,
      time: row.time,
      p95: row.p95,
      p99: row.p99,
      cv: row.cv,
      group: row.group,
      family: row.family,
      suite: row.suite,
      capped: row.capped,
      partial: row.partial,
      totalMachines: row.totalMachines,
      machineIds: row.machineIds,
      censoredMachineRounds: row.censoredMachineRounds,
      censorCeilings: row.censorCeilings,
      censorPhase: row.censorPhase,
      samples: row.samples,
      interval: row.interval,
      intervalKind: row.intervalKind,
      rounds: row.rounds,
      machines: row.machines,
      machineEstimates: row.machineEstimates,
      processEstimates: row.processEstimates,
      paired: row.paired,
      censorMachineRound: row.censorMachineRound,
      noise: row.noise,
      p95Interval: row.p95Interval,
      p99Interval: row.p99Interval,
      failed: row.failed === true,
      failure: row.failure,
    });
    if (!row.failed) framework.totals += row.time;
  }

  const coreTests = tests.filter(
    (test) => rows.find((row) => row.test === test).suite === "core"
  );
  const stressTests = tests.filter(
    (test) => rows.find((row) => row.test === test).suite === "stress"
  );
  const capabilityTests = tests.filter(
    (test) => rows.find((row) => row.test === test).suite === "capability"
  );
  // Correctness determines core eligibility: a failed core row unranks.
  const complete = Array.from(byFramework.values()).filter(
    (framework) =>
      framework.entries.some((entry) => entry.suite === "core") &&
      framework.entries.every(
        (entry) => entry.suite !== "core" || !entry.failed
      )
  );
  const score = scorer(rows, tests, Number(meta.machine_rounds) || 0);
  // A censored engine never removes a scenario for the others: its ceiling is
  // a lower bound inside the machine round that censored it. A scenario leaves
  // the score only when evidence is missing (an engine without a value in some
  // machine round) or no engine was measured exactly in some round.
  const commonTests = coreTests.filter(
    (test) =>
      complete.length > 0 &&
      score.hasReference(test) &&
      complete.every((framework) => {
        const entry = framework.entries.find((entry) => entry.test === test);
        return entry !== undefined && score.valuesOf(entry) !== undefined;
      })
  );
  // Coverage requirement: a workload group enters the balanced aggregate only
  // with MIN_GROUP_SCENARIOS independent scored scenarios. Rows of a smaller
  // group stay published as diagnostics; the group is not given 1/G weight.
  const commonByGroup = new Map();
  for (const test of commonTests) {
    const group = rows.find((row) => row.test === test).group;
    commonByGroup.set(group, [...(commonByGroup.get(group) ?? []), test]);
  }
  const scoredGroups = [...commonByGroup.entries()]
    .filter(([, members]) => members.length >= minGroupScenarios)
    .map(([group]) => group);
  const scoredTests = commonTests.filter((test) =>
    scoredGroups.includes(rows.find((row) => row.test === test).group)
  );
  const diagnosticTests = commonTests.filter(
    (test) => !scoredTests.includes(test)
  );
  const groupTests = new Map();
  for (const group of new Set(rows.map((row) => row.group))) {
    const participants = Array.from(byFramework.values()).filter(
      (framework) =>
        framework.entries.some((entry) => entry.group === group) &&
        framework.entries.every(
          (entry) =>
            entry.group !== group ||
            (!entry.failed && !entry.capped && !entry.partial)
        )
    );
    groupTests.set(
      group,
      tests.filter((test) =>
        participants.every((framework) =>
          framework.entries.some(
            (entry) => entry.test === test && entry.group === group
          )
        )
      )
    );
  }

  const frameworks = Array.from(byFramework.values())
    .map((framework) => ({
      framework,
      overall:
        complete.includes(framework) && scoredTests.length > 0
          ? score(
              framework.entries.filter((entry) =>
                scoredTests.includes(entry.test)
              ),
              true
            )
          : undefined,
    }))
    .map(({ framework, overall }) => ({
      ...framework,
      average: framework.totals / framework.entries.length,
      unranked: !overall,
      unrankedReason: framework.entries.some(
        (entry) => entry.suite === "core" && entry.failed
      )
        ? `${framework.entries.filter((entry) => entry.suite === "core" && entry.failed).length} failed core scenarios`
        : "no shared scored core scenarios",
      // A score that contains a censored ceiling is only a lower bound: the
      // framework gets no exact rank among fully measured frameworks.
      lowerBound: overall?.lowerBound === true,
      failedTests: framework.entries.filter((entry) => entry.failed),
      censoredTests: framework.entries.filter((entry) => entry.capped),
      stressCoverage: suiteCoverage(framework.entries, stressTests),
      capabilityCoverage: suiteCoverage(framework.entries, capabilityTests),
      relativeScore: overall?.value ?? Number.NaN,
      // Secondary metric over the same scored rows, never ranked.
      flatScore: overall?.flatValue,
      // Range of the per-machine-round scores (machine rounds only).
      scoreRange: overall?.range,
      roundScores: overall?.perRound,
      p95Average: averageFinite(framework.entries.map((entry) => entry.p95)),
      p99Average: averageFinite(framework.entries.map((entry) => entry.p99)),
      cvAverage: averageFinite(framework.entries.map((entry) => entry.cv)),
      scoredTests: scoredTests.length,
      // No group score where the framework failed a row of that group.
      groupScores: computeGroupScores(
        framework.entries.filter(
          (entry) =>
            groupTests.get(entry.group)?.includes(entry.test) &&
            !framework.entries.some(
              (other) =>
                (other.failed || other.capped || other.partial) &&
                other.group === entry.group
            )
        ),
        score
      ),
      byTest: Object.fromEntries(
        framework.entries
          .filter((entry) => !entry.failed && !entry.capped)
          .map((entry) => [entry.test, entry.time])
      ),
      cappedByTest: Object.fromEntries(
        framework.entries.map((entry) => [entry.test, entry.capped])
      ),
    }))
    .sort(
      (left, right) =>
        standing(left) - standing(right) ||
        (left.unranked
          ? left.name.localeCompare(right.name)
          : left.relativeScore - right.relativeScore)
    );
  // Exact ranks among fully measured frameworks only. A lower-bound framework
  // gets the best place its bound allows (its true score can only be higher).
  const exact = frameworks.filter((framework) => standing(framework) === 0);
  exact.forEach((framework, index) => (framework.rank = index + 1));
  for (const framework of frameworks)
    if (framework.lowerBound && !framework.unranked)
      framework.bestPossibleRank =
        1 +
        exact.filter((other) => other.relativeScore < framework.relativeScore)
          .length;

  return {
    rows,
    tests,
    // Scenarios in the overall score (eligible groups only).
    commonTests: scoredTests,
    // Shared, fully evidenced scenarios of groups below the coverage
    // requirement: published per test, not in the overall score.
    diagnosticTests,
    scoredGroups,
    minGroupScenarios,
    coreTests,
    stressTests,
    capabilityTests,
    excludedCoreTests: coreTests.filter((test) => !commonTests.includes(test)),
    frameworks,
    meta,
    packages,
    machineRounds: score.machineRounds,
    noise: summarizeNoise(rows),
  };
}

/** Fixed before looking at results; failures never move a scenario's suite. */
function scenarioSuite(group) {
  return group === "large_graph"
    ? "stress"
    : group === "lifecycle"
      ? "capability"
      : "core";
}

function suiteCoverage(entries, tests) {
  const members = entries.filter((entry) => tests.includes(entry.test));
  return {
    total: tests.length,
    completed: members.filter(
      (entry) => !entry.failed && !entry.capped && !entry.partial
    ).length,
    partial: members.filter((entry) => entry.partial).length,
    censored: members.filter((entry) => entry.capped).length,
    failed: members.filter((entry) => entry.failed).length,
    unsupported: tests.length - members.length,
  };
}

function coverageLabel(coverage) {
  return `${coverage.completed}/${coverage.total} completed${[
    "partial",
    "censored",
    "failed",
    "unsupported",
  ]
    .filter((key) => coverage[key])
    .map((key) => ` · ${coverage[key]} ${key}`)
    .join("")}`;
}

/**
 * Independent scored scenarios a workload group needs before it enters the
 * family-balanced aggregate. A smaller group would give one or two rows a 1/G
 * share of every score; its rows are published as diagnostics instead.
 */
export const MIN_GROUP_SCENARIOS = 3;

/** 0: exact score; 1: lower-bound score (censored rows); 2: not ranked. */
function standing(framework) {
  return framework.unranked ? 2 : framework.lowerBound ? 1 : 0;
}

/**
 * Relative score of a set of entries: geometric mean of time / best time.
 *
 * With several machine rounds each round is a complete leaderboard measured on
 * its own VMs. Ratios are formed within one round (one VM per scenario), each
 * round is scored on its own, and the score is the median of the round scores
 * with their range. Dividing medians taken from different machines would mix
 * microarchitectures inside one ratio.
 *
 * A machine round that censored a row contributes that round's ceiling as a
 * lower bound of the row's time. The best time of a scenario comes from exact
 * measurements only, so a censored engine cannot move anybody else's ratio.
 * Every aggregate used here (geometric means, median of rounds) is monotone,
 * so a score that contains a ceiling is a lower bound of the true score.
 */
function scorer(rows, tests, metaMachineRounds = 0) {
  const machineRounds =
    metaMachineRounds > 1
      ? metaMachineRounds
      : Math.max(
          0,
          ...rows
            .filter((row) => !row.failed && !row.capped && !row.partial)
            .map((row) => row.machineEstimates?.length ?? 0)
        );
  const perRound = machineRounds > 1;
  const roundCount = perRound ? machineRounds : 1;

  /** One { value, lowerBound } per machine round, or undefined if incomplete. */
  const valuesOf = (entry) => {
    if (entry.failed) return undefined;
    if (!perRound)
      return entry.partial
        ? undefined
        : [{ value: entry.time, lowerBound: entry.capped === true }];
    const values = new Array(roundCount);
    // Without machine IDs, a complete per-round list is in machine-round order.
    const ids =
      entry.machineIds ??
      (!entry.partial && entry.machineEstimates?.length === roundCount
        ? entry.machineEstimates.map((_, i) => i + 1)
        : undefined);
    ids?.forEach((id, i) => {
      if (id >= 1 && id <= roundCount)
        values[id - 1] = { value: entry.machineEstimates[i], lowerBound: false };
    });
    entry.censoredMachineRounds?.forEach((id, i) => {
      const ceiling = entry.censorCeilings?.[i];
      if (ceiling !== undefined && id >= 1 && id <= roundCount)
        values[id - 1] = { value: ceiling, lowerBound: true };
    });
    for (let i = 0; i < roundCount; i++) if (!values[i]) return undefined;
    return values;
  };

  const bestByRound = Array.from({ length: roundCount }, () => new Map());
  for (const row of rows) {
    const values = valuesOf(row);
    if (!values) continue;
    values.forEach(({ value, lowerBound }, round) => {
      if (lowerBound) return;
      const best = bestByRound[round];
      best.set(row.test, Math.min(best.get(row.test) ?? Infinity, value));
    });
  }

  const aggregate = (entries, ratios, balanced) => {
    if (!balanced) return geometricMean(ratios);
    const groups = new Map();
    entries.forEach((entry, i) => {
      const values = groups.get(entry.group) ?? [];
      values.push(ratios[i]);
      groups.set(entry.group, values);
    });
    return geometricMean([...groups.values()].map(geometricMean));
  };

  const score = (entries, balanced = false) => {
    const values = entries.map(valuesOf);
    const usable = entries.filter((_, i) => values[i]);
    const usableValues = values.filter(Boolean);
    const ratios = bestByRound.map((best, round) =>
      usable.map(
        (entry, i) => usableValues[i][round].value / best.get(entry.test)
      )
    );
    const perRoundValues = ratios.map((round) =>
      aggregate(usable, round, balanced)
    );
    const lowerBound = usableValues.some((list) =>
      list.some((value) => value.lowerBound)
    );
    return {
      value: median(perRoundValues),
      flatValue: median(ratios.map(geometricMean)),
      lowerBound,
      ...(perRound
        ? {
            range: [Math.min(...perRoundValues), Math.max(...perRoundValues)],
            perRound: perRoundValues,
          }
        : {}),
    };
  };
  score.machineRounds = perRound ? machineRounds : 0;
  score.valuesOf = valuesOf;
  /** Some engine was measured exactly in every machine round. */
  score.hasReference = (test) =>
    bestByRound.every((best) => Number.isFinite(best.get(test)));
  return score;
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = (sorted.length - 1) / 2;
  return (sorted[Math.floor(middle)] + sorted[Math.ceil(middle)]) / 2;
}

/** Median of each row noise component, over rows that report it. */
function summarizeNoise(rows) {
  const summary = {};
  for (const key of Object.keys(NOISE_TOKENS)) {
    const values = rows
      .map((row) => row.noise?.[key])
      .filter((value) => Number.isFinite(value));
    if (values.length)
      summary[key] = { median: median(values), rows: values.length };
  }
  return summary;
}

/**
 * Probability that the range of n independent estimates covers their
 * population median: 1 - 2 * 0.5^n (75% for 3, 94% for 5).
 */
export function rangeCoverage(n) {
  return 1 - 2 * 0.5 ** n;
}

/** What a row's interval is, stated without overclaiming. */
export function describeInterval(entry) {
  if (!entry?.interval) return "no interval (fewer than 6 samples or capped)";
  const bounds = `${entry.interval[0].toFixed(6)}..${entry.interval[1].toFixed(6)} ms`;
  if (entry.partial)
    return `partial: range over ${entry.machines}/${entry.totalMachines} measured machines ${bounds}; no estimate for censored machines`;
  if (entry.intervalKind === "machine_range") {
    const n = entry.machines ?? entry.machineEstimates?.length;
    return `range over ${n ?? "several"} machines ${bounds}${n ? ` (covers the cross-machine median with ~${Math.round(rangeCoverage(n) * 100)}% probability)` : ""}`;
  }
  if (entry.intervalKind === "round_range") {
    const n = entry.rounds;
    return `range over ${n ?? "several"} fresh processes on one machine ${bounds}${n ? ` (~${Math.round(rangeCoverage(n) * 100)}% coverage)` : ""}`;
  }
  return `median 95% interval within one process ${bounds} (sample noise only)`;
}

/**
 * Two results are distinguishable only when their intervals are disjoint.
 * Rows without an interval (too few samples, capped) are never called ties,
 * but they also never make a win decisive.
 */
export function intervalsOverlap(left, right) {
  const paired = pairedComparison(left, right);
  if (paired?.range) return paired.range[0] <= 1 && paired.range[1] >= 1;
  if (left?.machineEstimates?.length > 1 || right?.machineEstimates?.length > 1)
    return false;
  if (!left?.interval || !right?.interval) return false;
  return (
    left.interval[0] <= right.interval[1] &&
    right.interval[0] <= left.interval[1]
  );
}

export function decisive(left, right) {
  if (
    !left ||
    left.failed ||
    left.capped ||
    left.partial ||
    right?.failed ||
    right?.capped ||
    right?.partial
  )
    return false;
  if (!right) return true;
  const paired = pairedComparison(left, right);
  if (paired?.range) return paired.range[1] < 1;
  if (left.machineEstimates?.length > 1 || right.machineEstimates?.length > 1)
    return false;
  if (!left?.interval || !right?.interval) return false;
  return left.interval[1] < right.interval[0];
}

function averageFinite(values) {
  const finite = values.filter((value) => Number.isFinite(value));
  return finite.length === 0
    ? Number.NaN
    : finite.reduce((sum, value) => sum + value, 0) / finite.length;
}

function geometricMean(values) {
  const finite = values.filter((value) => Number.isFinite(value) && value > 0);
  if (finite.length === 0) {
    return Number.POSITIVE_INFINITY;
  }
  return Math.exp(
    finite.reduce((sum, value) => sum + Math.log(value), 0) / finite.length
  );
}

function computeGroupScores(entries, score) {
  const groups = new Map();
  for (const entry of entries) {
    const group = entry.group || "baseline";
    if (!groups.has(group)) {
      groups.set(group, []);
    }
    groups.get(group).push(entry);
  }

  return Object.fromEntries(
    Array.from(groups.entries()).map(([group, members]) => [
      group,
      score(members).value,
    ])
  );
}

function formatTime(value) {
  return value.toFixed(2);
}

function formatDate(date = new Date()) {
  return new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    month: "long",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
  }).format(date);
}

function escapeHtml(value) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

/** The timed invocation that exceeded the budget (v4 logs: cold/steady). */
export function censorPhaseLabel(phase) {
  return (
    {
      pilot: "Pilot (first) invocation",
      warmup: "Warm-up invocation",
      probe: "Post-warmup probe",
      sample: "Measured invocation",
      steady: "Post-warmup invocation",
      cold: "Cold pilot",
    }[phase] ?? "Timed invocation"
  );
}

/**
 * Score cell text: incomplete frameworks are listed, never ranked; a score
 * that contains a censored ceiling is a lower bound ("≥").
 */
function scoreLabel(framework) {
  return framework.unranked
    ? `not ranked: ${framework.unrankedReason}`
    : `${framework.lowerBound ? "≥" : ""}${framework.relativeScore.toFixed(2)}x`;
}

/** Rank cell: exact rank, best place a lower bound allows, or none. */
function rankLabel(framework) {
  if (framework.unranked) return "–";
  if (framework.lowerBound) return `≥${framework.bestPossibleRank}`;
  return String(framework.rank);
}

/** Score range across machine rounds, e.g. "1.19–1.27x over 3 machine sets". */
function scoreRangeLabel(framework) {
  if (framework.unranked || !framework.scoreRange) return "";
  const [low, high] = framework.scoreRange;
  const bound = framework.lowerBound ? "≥" : "";
  return `${bound}${low.toFixed(2)}–${bound}${high.toFixed(2)}x over ${framework.roundScores.length} machine sets`;
}

/** Whether paired machine-set score ratios cross 1 against the preceding rank. */
function rankOverlapsPrevious(frameworks, index) {
  const current = frameworks[index];
  const previous = frameworks[index - 1];
  if (
    !previous?.scoreRange ||
    !current?.scoreRange ||
    current.unranked ||
    current.lowerBound ||
    previous.lowerBound
  )
    return false;
  if (previous.roundScores?.length === current.roundScores?.length)
    return current.roundScores.some(
      (value, i) => value <= previous.roundScores[i]
    );
  return current.scoreRange[0] <= previous.scoreRange[1];
}

/** Frameworks with an exact rank (fully measured scored rows). */
function rankedOnly(frameworks) {
  return frameworks.filter(
    (framework) => !framework.unranked && !framework.lowerBound
  );
}

function renderRows(frameworks) {
  return frameworks
    .map((framework, index) => {
      const winnerClass = framework.rank === 1 ? " winner" : "";
      const range = scoreRangeLabel(framework);
      const flat =
        !framework.unranked && Number.isFinite(framework.flatScore)
          ? `${framework.lowerBound ? "≥" : ""}${framework.flatScore.toFixed(2)}x`
          : "";
      return `<tr><td class="rank">${rankLabel(framework)}${rankOverlapsPrevious(frameworks, index) ? " ≈" : ""}</td><td class="framework${winnerClass}">${escapeHtml(framework.name)}</td><td class="time">${scoreLabel(framework)}${range ? `<span class="score-range">${escapeHtml(range.replace(/ over .*/, ""))}</span>` : ""}</td><td class="time flat-score">${flat}</td></tr>`;
    })
    .join("");
}

function renderBars(frameworks) {
  frameworks = frameworks.filter((framework) => !framework.unranked);
  const maxAverage = Math.max(
    ...frameworks.map((framework) => framework.relativeScore)
  );
  const colors = [
    "#0f766e",
    "#1d4ed8",
    "#7c3aed",
    "#c2410c",
    "#be123c",
    "#4f46e5",
    "#0f766e",
    "#1f2937",
  ];

  return frameworks
    .map((framework, index) => {
      const width =
        maxAverage === 0 ? 0 : (framework.relativeScore / maxAverage) * 100;
      const color = colors[index % colors.length];
      return `<div class="bar-row" style="--row-delay:${index * 60}ms"><div class="bar-label" title="${escapeHtml(framework.name)}">${escapeHtml(framework.name)}</div><div class="bar-track"><div class="bar-fill" style="--target-width:${width.toFixed(2)}%;--bar-color:${color}"></div></div><div class="bar-value">${framework.lowerBound ? "≥" : ""}${framework.relativeScore.toFixed(2)}x</div></div>`;
    })
    .join("");
}

function renderPerTestComparison(frameworks, tests, scoredTests = []) {
  return tests
    .map((test, testIndex) => {
      const ranked = frameworks
        .map((framework) => ({
          name: framework.name,
          time: framework.byTest[test],
          capped: framework.cappedByTest[test] === true,
          evidence: framework.entries.find((entry) => entry.test === test),
        }))
        .filter(
          (entry) => typeof entry.time === "number" && !entry.evidence.partial
        )
        .sort((left, right) => left.time - right.time);

      if (
        ranked.length === 0 &&
        !frameworks.some((framework) =>
          framework.entries.some((entry) => entry.test === test)
        )
      ) {
        return "";
      }

      const fastest = ranked[0]?.time;
      const slowest = ranked.at(-1)?.time;
      const leader = ranked[0]?.evidence;

      const rows = ranked
        .map((entry, index) => {
          const relative =
            fastest === 0 ? 0 : ((entry.time - fastest) / fastest) * 100;
          const width = slowest === 0 ? 0 : (entry.time / slowest) * 100;
          const evidence = entry.evidence;
          const tails = ["p95", "p99"]
            .filter((key) => Number.isFinite(evidence[key]))
            .map((key) => {
              const interval = evidence[`${key}Interval`];
              return `${key} ${evidence[key].toFixed(6)} ms${interval ? ` (95% interval ${interval[0].toFixed(6)}..${interval[1].toFixed(6)} ms)` : ""}`;
            });
          const noise = noiseLabel(evidence.noise);
          const paired = pairedComparison(evidence, leader);
          const title = escapeHtml(
            `samples=${evidence.samples ?? "unknown"}; ${describeInterval(evidence)}; ${paired?.range ? `paired ${paired.level} ratio range vs leader ${paired.range.map((value) => value.toFixed(4)).join("..")}x; ` : ""}${noise ? `${noise}; ` : ""}${tails.join("; ") || "insufficient samples for tail estimates"}`
          );
          const tie = index > 0 && intervalsOverlap(leader, evidence);
          const delta =
            index === 0 ? "best" : `+${relative.toFixed(1)}%${tie ? " ≈" : ""}`;

          return `<div class="comparison-row" title="${title}" style="--row-delay:${testIndex * 45 + index * 35}ms"><div class="comparison-rank">${index + 1}</div><div class="comparison-name${index === 0 ? " comparison-name-winner" : ""}">${escapeHtml(entry.name)}</div><div class="comparison-bar"><div class="comparison-bar-fill" style="--target-width:${width.toFixed(2)}%"></div></div><div class="comparison-time">${formatTime(entry.time)} ms${entry.capped ? " · capped" : ""}</div><div class="comparison-delta">${delta}</div></div>`;
        })
        .join("");
      const failures = frameworks
        .map((framework) => ({
          name: framework.name,
          entry: framework.entries.find(
            (entry) => entry.test === test && entry.failed
          ),
        }))
        .filter(({ entry }) => entry)
        .map(
          ({ name, entry }) =>
            `<div class="comparison-row" title="${escapeHtml(entry.failure.reason || entry.failure.kind)}"><div class="comparison-rank">–</div><div class="comparison-name">${escapeHtml(name)}</div><div class="comparison-bar"></div><div class="comparison-time">FAILED</div><div class="comparison-delta">${escapeHtml(entry.failure.kind)}</div></div>`
        )
        .join("");

      const censored = frameworks
        .flatMap((framework) =>
          framework.entries
            .filter((entry) => entry.test === test && entry.capped)
            .map(
              (entry) =>
                `<div class="comparison-row" title="${censorPhaseLabel(entry.censorPhase)} exceeded the invocation budget${entry.censorMachineRound ? ` on machine round ${entry.censorMachineRound}` : ""}; steady median unknown; ${scoredTests.includes(test) ? "scored at its machine round's ceiling as a lower bound" : "diagnostic scenario: not scored, ranking unaffected"}"><div class="comparison-rank">–</div><div class="comparison-name">${escapeHtml(framework.name)}</div><div class="comparison-bar"></div><div class="comparison-time">&gt;${formatTime(entry.time)} ms</div><div class="comparison-delta">CENSORED</div></div>`
            )
        )
        .join("");

      const partial = frameworks
        .flatMap((framework) =>
          framework.entries
            .filter((entry) => entry.test === test && entry.partial)
            .map(
              (entry) =>
                `<div class="comparison-row" title="${entry.machines}/${entry.totalMachines} machines measured; censored machine rounds: ${entry.censoredMachineRounds.join(", ")}; measured machines are exact, censored machines are scored at their ceiling as a lower bound"><div class="comparison-rank">–</div><div class="comparison-name">${escapeHtml(framework.name)}</div><div class="comparison-bar"></div><div class="comparison-time">${formatTime(entry.time)} ms</div><div class="comparison-delta">${entry.machines}/${entry.totalMachines} measured · PARTIAL</div></div>`
            )
        )
        .join("");
      return `<article class="comparison-card" style="--card-delay:${testIndex * 55}ms"><h3>${escapeHtml(test)}</h3><div class="comparison-list">${rows}${partial}${censored}${failures}</div></article>`;
    })
    .join("");
}

const NOISE_LEVELS = [
  ["withinProcess", "within one process"],
  ["betweenProcess", "between fresh processes"],
  ["betweenMachine", "between machines"],
];

/** SD of ln(time) as an approximate relative spread. */
function formatSpread(sd) {
  return `±${(sd * 100).toFixed(1)}%`;
}

function noiseLabel(noise) {
  if (!noise) return "";
  return NOISE_LEVELS.filter(([key]) => Number.isFinite(noise[key]))
    .map(([key, label]) => `spread ${label} ${formatSpread(noise[key])}`)
    .join(", ");
}

/** Where the uncertainty of this run comes from, in the reader's terms. */
function renderNoiseBudget(parsed) {
  const { noise = {} } = parsed;
  const levels = NOISE_LEVELS.filter(([key]) => noise[key]);
  const ratioCells = [
    ["sdRatioProcess", "paired ratios between processes"],
    ["sdRatioMachine", "paired ratios between machines"],
  ]
    .flatMap(([key, label]) => {
      const values = parsed.rows
        .filter((row) => row.framework !== row.paired?.referenceFramework)
        .map((row) => row.paired?.[key])
        .filter(Number.isFinite);
      return values.length
        ? [
            `<tr><td>${label}</td><td class="time">${formatSpread(median(values))}</td><td class="time">${values.length}</td></tr>`,
          ]
        : [];
    })
    .join("");
  if (!levels.length && !ratioCells) return "";
  const cells = levels
    .map(
      ([key, label]) =>
        `<tr><td>${escapeHtml(label)}</td><td class="time">${formatSpread(noise[key].median)}</td><td class="time">${noise[key].rows}</td></tr>`
    )
    .join("");
  const within = noise.withinProcess?.median;
  const widest = levels
    .map(([key]) => noise[key].median)
    .reduce((max, value) => Math.max(max, value), 0);
  const ratio = within ? widest / within : undefined;
  return `
    <section class="card detail-only">
      <h2>Where The Noise Is</h2>
      <table>
        <thead><tr><th>Spread of a row's median</th><th class="time">Typical (median row)</th><th class="time">Rows</th></tr></thead>
        <tbody>${cells}${ratioCells}</tbody>
      </table>
      <p class="note">Each level is the standard deviation of ln(time), shown as an approximate relative spread, and includes the noise of the levels listed above it. The machine level compares per-machine estimates that are already medians over fresh processes, so it can be smaller than the process level. A within-process 95% interval only covers sample noise${ratio && ratio > 1.2 ? `; in this run a fresh process or another machine typically moves a row ${ratio.toFixed(1)}x as much` : ""}. Only the machine-level range reflects all three.</p>
      ${ratioCells ? '<p class="note">Paired spreads are SD of ln(time/reference time), using the same fully measured reference framework for each scenario. Processes pair by round within one VM; machines pair by machine round. Self-comparisons are excluded. These spreads are descriptive and help evaluate future sampling budgets.</p>' : ""}
    </section>
  `;
}

function countWins(frameworks, tests) {
  const wins = new Map(frameworks.map((framework) => [framework.name, 0]));

  for (const test of tests) {
    const ranked = frameworks
      .map((framework) => ({
        name: framework.name,
        time: framework.byTest[test],
        evidence: framework.entries.find((entry) => entry.test === test),
      }))
      .filter((entry) => typeof entry.time === "number")
      .sort((left, right) => left.time - right.time);

    // A win counts only when the leader's median interval lies entirely
    // below the runner-up's; a statistical tie is nobody's win.
    if (
      ranked.length > 0 &&
      ranked
        .slice(1)
        .every((entry) => decisive(ranked[0].evidence, entry.evidence)) &&
      !frameworks.some((framework) =>
        framework.entries.some(
          (entry) =>
            entry.test === test &&
            (entry.capped || entry.failed || entry.partial)
        )
      )
    ) {
      wins.set(ranked[0].name, (wins.get(ranked[0].name) ?? 0) + 1);
    }
  }

  return wins;
}

function renderSpotlight(frameworks, tests) {
  const [winner, runnerUp] = rankedOnly(frameworks);
  if (!winner)
    return '<section class="hero-shell"><h1>JS Reactivity Benchmark</h1><p>No ranked results: no shared fully measured core scenarios among eligible frameworks.</p></section>';
  const wins = countWins(frameworks, tests);
  const lead =
    runnerUp && winner.relativeScore > 0
      ? ((runnerUp.relativeScore - winner.relativeScore) /
          winner.relativeScore) *
        100
      : 0;

  return `
    <section class="hero-shell">
      <div class="hero-copy">
        <span class="eyebrow">Benchmark Overview</span>
        <h1>JS Reactivity Benchmark</h1>
        <p class="subtitle">Reactive graph benchmarks reported as topology profiles. Lower relative score means lower median times across the included scenarios.</p>
        <div class="hero-notes">
          <div class="hero-chip">Leader: ${escapeHtml(winner.name)}</div>
          <div class="hero-chip">Core scenarios scored: ${tests.length}</div>
          <div class="hero-chip">Frameworks: ${frameworks.length}</div>
        </div>
      </div>
      <aside class="spotlight-card">
        <p class="spotlight-label">Best Geomean Profile</p>
        <h2>${escapeHtml(winner.name)}</h2>
        <div class="spotlight-metric">${winner.relativeScore.toFixed(2)}x<span> relative</span></div>
        <p class="spotlight-copy">${wins.get(winner.name) ?? 0} decisive test wins${runnerUp ? ` and ${lead.toFixed(1)}% ahead of ${escapeHtml(runnerUp.name)}` : ""}.${winner.scoreRange ? ` Score ${escapeHtml(scoreRangeLabel(winner))}${rankOverlapsPrevious(rankedOnly(frameworks), 1) ? `; overlaps ${escapeHtml(runnerUp.name)}'s range, so the lead is not established` : ""}.` : ""}</p>
      </aside>
    </section>
  `;
}

function renderStatCards(frameworks, tests, generatedAt, sourceLabel) {
  const ranked = rankedOnly(frameworks);
  const [winner, runnerUp] = ranked;
  if (!winner) return "";
  const slowest = ranked.at(-1);
  const spread =
    slowest && winner.relativeScore > 0
      ? slowest.relativeScore / winner.relativeScore
      : 1;
  const wins = countWins(frameworks, tests);

  return `
    <section class="stats-grid">
      <article class="stat-card">
        <span class="stat-label">Best Profile</span>
        <strong>${winner.relativeScore.toFixed(2)}x</strong>
        <p>${escapeHtml(winner.name)} has the lowest geometric mean vs per-test best.</p>
      </article>
      <article class="stat-card">
        <span class="stat-label">Closest Rival</span>
        <strong>${runnerUp ? escapeHtml(runnerUp.name) : "N/A"}</strong>
        <p>${runnerUp ? `${(((runnerUp.relativeScore - winner.relativeScore) / winner.relativeScore) * 100).toFixed(1)}% behind the leader by relative profile.` : "Only one framework in this run."}</p>
      </article>
      <article class="stat-card">
        <span class="stat-label">Most Wins</span>
        <strong>${escapeHtml(
          Array.from(wins.entries()).sort((a, b) => b[1] - a[1])[0]?.[0] ??
            winner.name
        )}</strong>
        <p>${Array.from(wins.values()).sort((a, b) => b - a)[0] ?? 0} decisive first places: paired ratio ranges lie below 1 when repeated estimates are available.</p>
      </article>
      <article class="stat-card">
        <span class="stat-label">Tail Snapshot</span>
        <strong>${tests.length} core scenarios</strong>
        <p>Updated ${escapeHtml(formatDate(generatedAt))}. Leader p95 avg: ${Number.isFinite(winner.p95Average) ? formatTime(winner.p95Average) + " ms" : "n/a"}. Spread: ${spread.toFixed(2)}x.</p>
      </article>
    </section>
  `;
}

function renderLeaderboardCards(frameworks, tests) {
  const wins = countWins(frameworks, tests);
  const fastestAverage = frameworks[0]?.relativeScore ?? 0;

  return frameworks
    .map((framework, index) => {
      const relative = framework.unranked
        ? "incomplete"
        : framework.rank === 1 || fastestAverage === 0
          ? "baseline"
          : `${framework.lowerBound ? "≥" : ""}+${(((framework.relativeScore - fastestAverage) / fastestAverage) * 100).toFixed(1)}%`;

      return `
        <article class="leader-card${framework.rank === 1 ? " leader-card-top" : ""}" style="--card-delay:${index * 45}ms">
          <div class="leader-head">
            <span class="leader-rank">${framework.unranked ? "–" : `#${rankLabel(framework)}`}</span>
            <span class="leader-delta">${relative}</span>
          </div>
          <h3>${escapeHtml(framework.name)}</h3>
          <div class="leader-time">${
            framework.unranked
              ? `not ranked <span>${escapeHtml(framework.unrankedReason)}</span>`
              : framework.lowerBound
                ? `${scoreLabel(framework)} <span>lower bound: ${framework.censoredTests.length} censored rows scored at their ceiling; no exact rank</span>`
                : `${framework.relativeScore.toFixed(2)}x <span>family balanced</span>`
          }</div>
          <div class="leader-meta">
            ${scoreRangeLabel(framework) ? `<span>${escapeHtml(scoreRangeLabel(framework))}${rankOverlapsPrevious(frameworks, index) ? ", overlaps #" + index : ""}</span>` : ""}
            <span>${wins.get(framework.name) ?? 0} decisive wins</span>
            <span>${framework.entries.filter((entry) => entry.capped).length} censored</span>
            <span>Stress coverage: ${coverageLabel(framework.stressCoverage)}</span>
            <span>Lifecycle capability: ${coverageLabel(framework.capabilityCoverage)}</span>
            ${Number.isFinite(framework.flatScore) ? `<span>Flat geometric mean (secondary, not ranked): ${framework.lowerBound ? "≥" : ""}${framework.flatScore.toFixed(2)}x</span>` : ""}
            ${framework.failedTests.length ? `<span>${framework.failedTests.length} failed</span>` : ""}
          </div>
        </article>
      `;
    })
    .join("");
}

function renderGroupProfile(frameworks) {
  const groups = Array.from(
    new Set(
      frameworks.flatMap((framework) => Object.keys(framework.groupScores))
    )
  ).sort();

  if (groups.length === 0) {
    return "";
  }

  const header = groups
    .map((group) => `<th class="time">${escapeHtml(group)}</th>`)
    .join("");
  const rows = frameworks
    .map((framework) => {
      const cells = groups
        .map((group) => {
          const score = framework.groupScores[group];
          return `<td class="time">${Number.isFinite(score) ? score.toFixed(2) + "x" : "n/a"}</td>`;
        })
        .join("");
      return `<tr><td class="framework">${escapeHtml(framework.name)}</td>${cells}</tr>`;
    })
    .join("");

  return `
    <article class="card detail-only">
      <h2>Workload Profile</h2>
      <table>
        <thead>
          <tr>
            <th>Framework</th>
            ${header}
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
      <p class="note">Each cell is a geometric mean slowdown vs the best result within that workload group.</p>
    </article>
  `;
}

function renderTestFilter(tests) {
  const options = tests
    .map(
      (test) =>
        `<option value="${escapeHtml(test)}">${escapeHtml(test)}</option>`
    )
    .join("");

  return `
    <section class="controls-shell">
      <div class="view-toggle" role="group" aria-label="Density mode">
        <button class="view-button is-active" type="button" data-density="detailed">Detailed</button>
        <button class="view-button" type="button" data-density="compact">Compact</button>
      </div>
      <label class="filter-box">
        <span class="filter-label">Filter tests</span>
        <input id="testFilterInput" class="filter-input" type="search" placeholder="Search by test name" autocomplete="off" />
      </label>
      <label class="filter-box filter-select-box">
        <span class="filter-label">Jump to test</span>
        <select id="testFilterSelect" class="filter-select">
          <option value="">All tests</option>
          ${options}
        </select>
      </label>
      <button id="clearTestFilter" class="clear-filter-button" type="button">Reset</button>
    </section>
  `;
}

/** How the row score and its interval were formed in this run. */
function uncertaintyText(parsed) {
  const kinds = new Set(
    parsed.rows.map((row) => row.intervalKind).filter(Boolean)
  );
  const machines = Number(parsed.meta.machine_rounds) || 0;
  const rounds = Number(parsed.meta.rounds) || 1;
  const design = `Each scenario was measured with all frameworks on one VM${machines > 1 ? `, on ${machines} independent VM sets` : ""}${rounds > 1 ? `, in ${rounds} fresh processes per VM` : ""}.`;
  const interval = kinds.has("machine_range")
    ? `The row score is the median of the per-machine estimates and its interval is their range; with ${machines} machines a range covers the cross-machine median with only ~${Math.round(rangeCoverage(machines) * 100)}% probability, so it is not a 95% interval.`
    : kinds.has("round_range")
      ? `The row score is the median of the per-process medians and its interval is their range on one machine; it says nothing about other CPUs.`
      : `The row interval is a 95% order-statistic interval for the median within one process: it covers sample noise only, not a new process, another VM or another CPU model.`;
  const score = parsed.machineRounds
    ? ` The family-balanced leaderboard score is computed separately for each of the ${parsed.machineRounds} machine sets (ratios within one VM) and the median is shown with the range; a ≈ next to a rank means the paired score ratios cross 1.`
    : machines > 1
      ? ""
      : " The leaderboard score has no interval of its own: it was measured on one VM per scenario, and different scenarios ran on different CPU models.";
  return `${design} ${interval}${score} Each workload group with at least ${parsed.minGroupScenarios} scored scenarios has equal weight in the overall score; rows of smaller groups are diagnostics, and the flat geometric mean over the scored rows is shown as a secondary, unranked metric. With repeated estimates, ≈ and decisive wins use paired ratios on the same machine (or matched process rounds on one machine), rather than overlapping absolute time ranges. These descriptive ranges are not 95% confidence intervals. Single-process comparisons use median intervals. Censored rows record an invocation budget exceedance (cold for creation, post-warmup for steady workloads in protocol v3), not a median. In the score a censored machine round contributes its ceiling as a lower bound of the row's time; the framework's score is then a lower bound (≥) and it gets no exact rank. The censor ceiling of a scenario is decided after every participant's probe in that machine round. Partial rows keep their measured machines exact. Censoring never removes a scenario from other participants' scores; a core scenario is excluded for everybody only when evidence is missing or no engine was measured exactly. All intervals describe repeat measurements of this run, not the speed of a runtime on other hardware.`;
}

function renderBenchmarkInterpretation(parsed) {
  const { frameworks, commonTests: tests } = parsed;
  const [winner, runnerUp] = rankedOnly(frameworks);
  if (!winner) return "";
  const incomplete = frameworks.filter((framework) => framework.unranked);
  const wins = countWins(frameworks, tests);
  const winnerWinCount = wins.get(winner.name) ?? 0;
  const runnerUpWinCount = runnerUp ? (wins.get(runnerUp.name) ?? 0) : 0;
  const averageLead =
    runnerUp && winner.relativeScore > 0
      ? ((runnerUp.relativeScore - winner.relativeScore) /
          winner.relativeScore) *
        100
      : 0;

  return `
    <section class="card interpretation-card">
      <h2>How To Read This</h2>
      <div class="interpretation-copy">
        <p>${escapeHtml(winner.name)} has the strongest relative profile in this run${runnerUp ? `, ${averageLead.toFixed(1)}% ahead of ${escapeHtml(runnerUp.name)} by geometric mean` : ""}. It takes ${winnerWinCount} of ${tests.length} scenarios decisively${runnerUp ? `, while ${escapeHtml(runnerUp.name)} takes ${runnerUpWinCount}` : ""}.</p>
        <p>${escapeHtml(uncertaintyText(parsed))} Hover a row for its interval and noise.</p>
        <p>Interpret wins through the scenario taxonomy: creation, update, pull/push propagation, object publication, large graphs, lifecycle pressure, and memory behavior can favor different runtimes.</p>
        ${frameworks.some((framework) => framework.lowerBound && !framework.unranked) ? `<p>Lower bounds, no exact rank: ${frameworks.filter((framework) => framework.lowerBound && !framework.unranked).map((framework) => `${escapeHtml(framework.name)} (${escapeHtml(scoreLabel(framework))}, best possible place ${framework.bestPossibleRank}; ${framework.censoredTests.length} censored)`).join("; ")}. A censored row's time is only known to exceed its ceiling, so these scores can only be higher.</p>` : ""}
        ${incomplete.length ? `<p>Not ranked: ${incomplete.map((framework) => `${escapeHtml(framework.name)} (${framework.failedTests.length} failed; ${framework.censoredTests.length} censored)`).join("; ")}. Scoring incomplete measurements over only their completed scenarios would rank them on an easier workload set. Completed rows still appear in per-test cards.</p>` : ""}
      </div>
    </section>
  `;
}

function renderEnvironment({ meta = {}, packages = {} }) {
  const keys = [
    "semantics",
    "measurement",
    "gc_policy",
    "profile",
    "rounds",
    "machine_rounds",
    "warmup",
    "max_samples",
    "min_time_ms",
    "node",
    "v8",
    "platform",
    "cpu",
    "cores",
    "gc",
    "isolation",
    "order",
    "node_env",
  ].filter((key) => meta[key] !== undefined);
  const settings = keys
    .map(
      (key) =>
        `<tr><td>${escapeHtml(key)}</td><td>${escapeHtml(meta[key].replaceAll("_", " "))}</td></tr>`
    )
    .join("");
  const versions = Object.entries(packages)
    .map(
      ([framework, list]) =>
        `<tr><td class="framework">${escapeHtml(framework)}</td><td>${list.map(escapeHtml).join("<br>")}</td></tr>`
    )
    .join("");
  const machines = (meta.machines ?? [])
    .map(
      (machine) =>
        `<tr><td>${escapeHtml(machine.id)}</td><td>${escapeHtml((machine.cpu ?? "unknown").replaceAll("_", " "))}</td><td class="time">${escapeHtml(machine.cores ?? "")}</td><td class="time">${escapeHtml(machine.scenarios ?? "")}</td></tr>`
    )
    .join("");
  if (!settings && !versions && !machines) return "";
  const warning =
    meta.semantics && meta.semantics !== "v5"
      ? `<p class="note">This log uses semantics ${escapeHtml(meta.semantics)}; do not compare it with v5 runs.</p>`
      : meta.measurement !== "v3"
        ? '<p class="note">This log predates measurement protocol v3. Its original cold-pilot censoring is retained; fresh measurements are required to apply post-warmup censoring.</p>'
        : "";
  return `
    <section class="card detail-only">
      <h2>Run Environment</h2>
      ${warning}
      <table><tbody>${settings}</tbody></table>
      ${machines ? `<h2>Machines</h2><table><thead><tr><th>Round/shard</th><th>CPU</th><th class="time">Cores</th><th class="time">Scenarios</th></tr></thead><tbody>${machines}</tbody></table><p class="note">CI shards split scenarios, never frameworks: every framework of a scenario ran on the same machine. With several machine rounds the row score is the median of per-machine estimates, the interval is their range, and the leaderboard is scored per machine round before taking the median.</p>` : ""}
      ${versions ? `<h2>Measured Versions</h2><table><thead><tr><th>Framework</th><th>Bundled packages</th></tr></thead><tbody>${versions}</tbody></table>` : ""}
      <p class="note">Libraries are bundled with process.env.NODE_ENV = "production" and run one framework/scenario pair per fresh process.</p>
    </section>
  `;
}

export function renderResultsPage(parsed, options = {}) {
  const { frameworks, tests } = parsed;
  const generatedAt = options.generatedAt ?? new Date();
  const sourceLabel = options.sourceLabel ?? DEFAULT_SOURCE_LABEL;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>JS Reactivity Benchmark</title>
<style>
  :root {
    --bg: #07120f;
    --bg-deep: #020707;
    --surface: rgba(37, 39, 46, 0.82);
    --surface-strong: rgba(43, 45, 53, 0.94);
    --surface-glass: rgba(58, 62, 72, 0.3);
    --line: rgba(126, 255, 205, 0.18);
    --line-strong: rgba(126, 255, 205, 0.3);
    --text: #f2f4f8;
    --muted: #a2a8b5;
    --accent: #7affc8;
    --accent-2: #f7b955;
    --accent-3: #4bd6ff;
    --danger: #ff7a67;
    --shadow: 0 22px 60px rgba(0, 0, 0, 0.38);
    --radius-xl: 28px;
    --radius-lg: 22px;
    --radius-md: 16px;
  }
  *, *::before, *::after { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: Bahnschrift, "Arial Narrow", "Segoe UI", sans-serif;
    background:
      radial-gradient(circle at 18% 0%, rgba(122, 255, 200, 0.08), transparent 24%),
      radial-gradient(circle at 85% 0%, rgba(75, 214, 255, 0.07), transparent 18%),
      linear-gradient(180deg, #181a20 0%, #121419 38%, #090b10 100%);
    color: var(--text);
    min-height: 100vh;
    position: relative;
  }
  body::before,
  body::after {
    content: "";
    position: fixed;
    inset: 0;
    pointer-events: none;
    z-index: 0;
  }
  body::before {
    background:
      linear-gradient(90deg, transparent 0, rgba(126, 255, 205, 0.015) 50%, transparent 100%),
      repeating-linear-gradient(
        180deg,
        rgba(255, 255, 255, 0.02) 0,
        rgba(255, 255, 255, 0.02) 1px,
        transparent 1px,
        transparent 6px
      );
    opacity: 0.35;
  }
  body::after {
    background:
      linear-gradient(120deg, transparent 0 46%, rgba(126, 255, 205, 0.02) 50%, transparent 54% 100%);
    animation: sweep 14s linear infinite;
    will-change: transform;
  }
  main {
    position: relative;
    z-index: 1;
    max-width: 1320px;
    margin: 0 auto;
    padding: 28px 20px 72px;
  }
  .hero-shell {
    display: grid;
    grid-template-columns: minmax(0, 1.35fr) minmax(320px, 420px);
    gap: 20px;
    align-items: stretch;
    margin-bottom: 18px;
  }
  .hero-copy,
  .spotlight-card,
  .card,
  .stat-card,
  .leader-card {
    border: 1px solid var(--line);
    background:
      linear-gradient(180deg, rgba(255, 255, 255, 0.04), transparent 40%),
      var(--surface);
    backdrop-filter: blur(16px);
    box-shadow: var(--shadow);
  }
  .hero-copy {
    border-radius: 32px;
    padding: 28px 30px;
    position: relative;
    overflow: hidden;
  }
  .hero-copy::before,
  .spotlight-card::before,
  .card::before,
  .stat-card::before,
  .leader-card::before {
    content: "";
    position: absolute;
    inset: 10px;
    border: 1px solid rgba(126, 255, 205, 0.08);
    border-radius: inherit;
    pointer-events: none;
  }
  .hero-copy::after {
    content: "";
    position: absolute;
    inset: auto -6% -20% auto;
    width: 260px;
    aspect-ratio: 1;
    border-radius: 50%;
    background: radial-gradient(circle, rgba(122, 255, 200, 0.08), transparent 65%);
    pointer-events: none;
  }
  .eyebrow {
    display: inline-flex;
    margin-bottom: 12px;
    padding: 8px 12px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.05);
    border: 1px solid rgba(255, 255, 255, 0.08);
    color: #d7dbe3;
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.12em;
  }
  h1 {
    margin: 0;
    max-width: 12ch;
    font-size: clamp(34px, 6vw, 60px);
    line-height: 0.98;
    letter-spacing: -0.04em;
  }
  .subtitle {
    margin: 12px 0 0;
    max-width: 56ch;
    font-size: 15px;
    line-height: 1.5;
    color: var(--muted);
  }
  .hero-notes {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    margin-top: 18px;
  }
  .hero-chip {
    padding: 8px 12px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.04);
    border: 1px solid rgba(255, 255, 255, 0.06);
    font-size: 13px;
    color: var(--text);
  }
  .spotlight-card {
    position: relative;
    border-radius: 32px;
    padding: 26px;
    background:
      linear-gradient(180deg, rgba(255, 255, 255, 0.04), rgba(255, 255, 255, 0)),
      var(--surface-strong);
    display: flex;
    flex-direction: column;
    justify-content: flex-end;
    animation: fade-up 700ms ease both;
  }
  .spotlight-label,
  .note,
  .meta,
  .stat-label,
  .leader-delta,
  .comparison-rank,
  .comparison-time,
  .comparison-delta,
  th {
    color: var(--muted);
  }
  .spotlight-card h2 {
    margin: 8px 0 10px;
    font-size: 30px;
  }
  .spotlight-metric {
    font-size: clamp(32px, 6vw, 54px);
    font-weight: 700;
    line-height: 0.95;
    letter-spacing: -0.05em;
    color: var(--accent);
  }
  .spotlight-metric span {
    font-size: 18px;
    font-weight: 500;
    color: var(--muted);
  }
  .spotlight-copy {
    margin: 14px 0 0;
    font-size: 15px;
    line-height: 1.5;
    color: var(--muted);
  }
  .stats-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: 14px;
    margin: 0 0 18px;
  }
  .controls-shell {
    position: sticky;
    top: 12px;
    z-index: 20;
    display: grid;
    grid-template-columns: auto minmax(220px, 1fr) minmax(200px, 240px) auto;
    gap: 12px;
    align-items: end;
    margin: 0 0 18px;
    padding: 12px;
    border-radius: 20px;
    border: 1px solid rgba(255, 255, 255, 0.08);
    background: rgba(35, 37, 44, 0.96);
    box-shadow: var(--shadow);
    transform: translateZ(0);
  }
  .view-toggle {
    display: inline-grid;
    grid-auto-flow: column;
    gap: 8px;
    padding: 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.05);
  }
  .view-button,
  .clear-filter-button,
  .filter-input,
  .filter-select {
    border: 1px solid rgba(255, 255, 255, 0.08);
    font: inherit;
  }
  .view-button,
  .clear-filter-button {
    cursor: pointer;
    transition: transform 180ms ease, background-color 180ms ease, color 180ms ease, border-color 180ms ease;
  }
  .view-button {
    padding: 9px 13px;
    border-radius: 999px;
    background: transparent;
    color: var(--muted);
  }
  .view-button.is-active {
    background: rgba(255, 255, 255, 0.08);
    border-color: rgba(255, 255, 255, 0.1);
    color: var(--text);
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.03);
  }
  .filter-box {
    display: grid;
    gap: 6px;
  }
  .filter-label {
    font-size: 11px;
    text-transform: uppercase;
    letter-spacing: 0.12em;
    color: var(--muted);
  }
  .filter-input,
  .filter-select {
    min-height: 42px;
    width: 100%;
    border-radius: 12px;
    background: rgba(20, 22, 28, 0.92);
    padding: 0 14px;
    color: var(--text);
  }
  .filter-input::placeholder {
    color: rgba(162, 168, 181, 0.7);
  }
  .clear-filter-button {
    min-height: 42px;
    padding: 0 16px;
    border-radius: 12px;
    background: rgba(255, 255, 255, 0.05);
    color: var(--text);
  }
  .clear-filter-button:hover,
  .view-button:hover {
    transform: translateY(-1px);
  }
  .stat-card {
    border-radius: var(--radius-lg);
    padding: 18px;
    animation: fade-up 560ms ease both;
  }
  .stat-card strong {
    display: block;
    margin-top: 12px;
    font-size: clamp(24px, 3vw, 34px);
    letter-spacing: -0.04em;
  }
  .stat-card p {
    margin: 10px 0 0;
    font-size: 14px;
    line-height: 1.5;
    color: var(--muted);
  }
  .stat-label {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.1em;
  }
  .dashboard-grid {
    display: grid;
    grid-template-columns: minmax(0, 1.1fr) minmax(320px, 420px);
    gap: 20px;
    align-items: start;
  }
  .leaderboard-stack {
    display: grid;
    min-width: 0;
    gap: 16px;
  }
  .leader-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 12px;
  }
  .detail-only {
    display: block;
  }
  .leader-card {
    padding: 18px;
    border-radius: 20px;
    animation: fade-up 620ms ease both;
    animation-delay: var(--card-delay, 0ms);
  }
  .leader-card-top {
    background:
      linear-gradient(145deg, rgba(15, 118, 110, 0.14), rgba(255, 255, 255, 0.7)),
      var(--surface-strong);
  }
  .leader-head,
  .leader-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .leader-rank {
    display: inline-flex;
    padding: 7px 10px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.05);
    font-size: 12px;
  }
  .leader-card h3 {
    margin: 16px 0 10px;
    font-size: 19px;
  }
  .leader-time {
    font-size: 28px;
    font-weight: 700;
    letter-spacing: -0.04em;
    color: var(--accent);
  }
  .leader-time span {
    font-size: 14px;
    font-weight: 500;
    color: var(--muted);
  }
  .leader-meta {
    margin-top: 14px;
    flex-wrap: wrap;
    justify-content: flex-start;
    font-size: 13px;
    color: var(--muted);
  }
  .card {
    border-radius: var(--radius-xl);
    min-width: 0;
    overflow-x: auto;
    padding: 24px;
    animation: fade-up 560ms ease both;
  }
  h2 {
    margin: 0 0 16px;
    font-size: 18px;
    letter-spacing: -0.01em;
  }
  table {
    width: 100%;
    border-collapse: collapse;
    font-size: 14px;
  }
  th, td {
    padding: 12px 0;
    border-bottom: 1px solid var(--line);
  }
  th {
    text-align: left;
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.08em;
  }
  .rank {
    width: 36px;
  }
  .framework {
    font-weight: 600;
  }
  .framework.winner {
    color: var(--accent);
  }
  .time {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .score-range {
    display: block;
    font-size: 11px;
    font-weight: 400;
    opacity: 0.7;
  }
  .bar-row {
    display: grid;
    grid-template-columns: minmax(110px, 180px) minmax(0, 1fr) 64px;
    gap: 10px;
    align-items: center;
    margin-bottom: 10px;
    animation: fade-up 520ms ease both;
    animation-delay: var(--row-delay, 0ms);
  }
  .bar-label, .bar-value {
    font-size: 13px;
  }
  .bar-label {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .bar-track {
    height: 16px;
    border-radius: 999px;
    overflow: hidden;
    background: rgba(255, 255, 255, 0.06);
    border: 1px solid rgba(255, 255, 255, 0.06);
  }
  .bar-fill {
    height: 100%;
    border-radius: 999px;
    width: 0;
    background:
      linear-gradient(90deg, color-mix(in srgb, var(--bar-color) 76%, black), color-mix(in srgb, var(--bar-color) 88%, white));
    box-shadow: 0 0 18px color-mix(in srgb, var(--bar-color) 40%, transparent);
    animation: grow-bar 900ms cubic-bezier(.2,.8,.2,1) forwards;
    animation-delay: calc(var(--row-delay, 0ms) + 120ms);
  }
  .bar-value {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .remarks {
    margin-top: 20px;
  }
  .interpretation-card {
    margin-top: 20px;
    padding: 28px 30px;
  }
  .interpretation-copy {
    max-width: 74ch;
    padding: 8px 4px 2px;
  }
  .interpretation-copy p {
    margin: 0 0 14px;
    font-size: 15px;
    line-height: 1.65;
    color: var(--muted);
  }
  .interpretation-copy p:last-child {
    margin-bottom: 0;
  }
  .comparison-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(320px, 1fr));
    gap: 14px;
  }
  .comparison-card {
    position: relative;
    padding: 16px;
    border-radius: 18px;
    background:
      linear-gradient(180deg, rgba(255, 255, 255, 0.035), rgba(255, 255, 255, 0)),
      rgba(31, 33, 40, 0.8);
    border: 1px solid rgba(255, 255, 255, 0.08);
    animation: fade-up 620ms ease both;
    animation-delay: var(--card-delay, 0ms);
  }
  .comparison-card h3 {
    margin: 0 0 12px;
    font-size: 15px;
    line-height: 1.35;
  }
  .comparison-card.is-hidden {
    display: none;
  }
  .comparison-list {
    display: grid;
    gap: 8px;
  }
  .comparison-row {
    display: grid;
    grid-template-columns: 24px minmax(90px, 150px) minmax(0, 1fr) 82px 64px;
    gap: 8px;
    align-items: center;
    animation: fade-up 520ms ease both;
    animation-delay: var(--row-delay, 0ms);
  }
  .comparison-rank, .comparison-time, .comparison-delta {
    font-size: 12px;
  }
  .comparison-name {
    font-size: 13px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .comparison-name-winner {
    color: var(--accent);
    font-weight: 650;
  }
  .comparison-bar {
    height: 10px;
    border-radius: 999px;
    overflow: hidden;
    background: rgba(255, 255, 255, 0.06);
  }
  .comparison-bar-fill {
    height: 100%;
    width: 0;
    border-radius: 999px;
    background: linear-gradient(90deg, var(--danger), var(--accent-2), var(--accent));
    box-shadow: 0 0 18px rgba(247, 185, 85, 0.18);
    animation: grow-bar 820ms cubic-bezier(.2,.8,.2,1) forwards;
    animation-delay: calc(var(--row-delay, 0ms) + 140ms);
  }
  .comparison-time {
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .comparison-delta {
    text-align: right;
  }
  body[data-density="compact"] .stats-grid,
  body[data-density="compact"] .detail-only {
    display: none;
  }
  body[data-density="compact"] .hero-shell {
    grid-template-columns: minmax(0, 1fr);
  }
  body[data-density="compact"] .hero-copy {
    padding: 24px;
  }
  body[data-density="compact"] .dashboard-grid {
    grid-template-columns: minmax(0, 1fr);
  }
  body[data-density="compact"] .card,
  body[data-density="compact"] .leader-card,
  body[data-density="compact"] .comparison-card {
    padding: 16px;
  }
  body[data-density="compact"] .comparison-grid {
    grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  }
  body[data-density="compact"] .comparison-card h3 {
    font-size: 14px;
    margin-bottom: 8px;
  }
  body[data-density="compact"] .comparison-list {
    gap: 6px;
  }
  body[data-density="compact"] .comparison-row {
    grid-template-columns: 18px minmax(70px, 120px) minmax(0, 1fr) 64px;
  }
  body[data-density="compact"] .comparison-rank,
  body[data-density="compact"] .comparison-time,
  body[data-density="compact"] .comparison-name {
    font-size: 11px;
  }
  body[data-density="compact"] .comparison-delta {
    display: none;
  }
  @keyframes fade-up {
    from {
      opacity: 0;
      transform: translateY(14px);
    }
    to {
      opacity: 1;
      transform: translateY(0);
    }
  }
  @keyframes grow-bar {
    from {
      width: 0;
    }
    to {
      width: var(--target-width);
    }
  }
  @keyframes sweep {
    from {
      transform: translateX(-18%);
    }
    to {
      transform: translateX(18%);
    }
  }
  @media (max-width: 1080px) {
    .hero-shell,
    .dashboard-grid,
    .stats-grid {
      grid-template-columns: 1fr;
    }
    .controls-shell {
      grid-template-columns: 1fr 1fr;
      align-items: stretch;
    }
  }
  @media (max-width: 720px) {
    main {
      padding: 14px 12px 56px;
    }
    .controls-shell {
      top: 8px;
      grid-template-columns: minmax(0, 1fr) auto;
      gap: 10px;
      padding: 10px;
      border-radius: 18px;
      align-items: center;
    }
    .filter-box {
      min-width: 0;
    }
    .filter-select-box,
    .clear-filter-button {
      display: none;
    }
    .view-toggle {
      order: 2;
      justify-self: end;
    }
    .view-button {
      padding-inline: 11px;
      font-size: 12px;
    }
    .filter-label {
      display: none;
    }
    .filter-input {
      min-height: 40px;
    }
    .hero-copy,
    .spotlight-card,
    .card {
      padding: 18px;
      border-radius: 22px;
    }
    .interpretation-card {
      padding: 20px;
    }
    .interpretation-copy {
      padding: 6px 2px 0;
    }
    .hero-shell {
      gap: 12px;
    }
    .hero-copy {
      padding-bottom: 16px;
    }
    .eyebrow {
      margin-bottom: 8px;
      font-size: 11px;
    }
    h1 {
      font-size: 28px;
      max-width: none;
    }
    .subtitle {
      margin-top: 8px;
      font-size: 14px;
      line-height: 1.4;
    }
    .hero-notes {
      gap: 8px;
      margin-top: 14px;
    }
    .hero-chip {
      font-size: 12px;
      padding: 7px 10px;
    }
    .spotlight-card {
      padding-top: 18px;
    }
    .spotlight-card h2 {
      font-size: 24px;
    }
    .spotlight-copy {
      font-size: 14px;
    }
    .stat-card,
    .leader-card {
      border-radius: 20px;
    }
    .leader-grid,
    .comparison-grid {
      grid-template-columns: 1fr;
    }
    .comparison-row {
      grid-template-columns: 22px minmax(76px, 110px) minmax(0, 1fr) 70px;
    }
    .comparison-time {
      font-size: 11px;
    }
    .comparison-delta {
      display: none;
    }
    .bar-row {
      grid-template-columns: 1fr;
      gap: 8px;
    }
    .bar-value {
      text-align: left;
    }
  }
</style>
</head>
<body data-density="detailed">
<main>
  ${renderSpotlight(frameworks, parsed.commonTests)}
  ${renderStatCards(frameworks, parsed.commonTests, generatedAt, sourceLabel)}
  <p class="meta">${tests.length} scenarios total · ${parsed.commonTests.length} in core performance score (${parsed.scoredGroups.length} workload groups) · ${parsed.diagnosticTests.length} core diagnostic scenarios (group below ${parsed.minGroupScenarios} scenarios) · ${parsed.stressTests.length} stress / scalability scenarios · ${parsed.capabilityTests.length} lifecycle capability scenarios · ${parsed.excludedCoreTests.length} core scenarios excluded for all participants (missing evidence or no exact measurement).</p>
  ${parsed.diagnosticTests.length ? `<details class="card"><summary>Core diagnostic scenarios (published, not in the overall score)</summary><p class="note">A workload group enters the family-balanced score only with at least ${parsed.minGroupScenarios} independent scored scenarios; until then its rows are shown per test and do not get a 1/G share of every score.</p><ul>${parsed.diagnosticTests.map((test) => `<li>${escapeHtml(test)} (${escapeHtml(parsed.rows.find((row) => row.test === test).group)})</li>`).join("")}</ul></details>` : ""}
  ${parsed.excludedCoreTests.length ? `<details class="card"><summary>Core scenarios excluded from every score</summary><ul>${parsed.excludedCoreTests.map((test) => `<li>${escapeHtml(test)}</li>`).join("")}</ul></details>` : ""}
  ${renderTestFilter(tests)}

  <section class="dashboard-grid">
    <div class="leaderboard-stack">
      <article class="card">
        <h2>Core Leaderboard</h2>
        <table>
          <thead>
            <tr>
              <th class="rank">#</th>
              <th>Framework</th>
              <th class="time">Rel.</th>
              <th class="time" title="Flat geometric mean over the same scored rows: a secondary metric, never ranked">Flat</th>
            </tr>
          </thead>
          <tbody>${renderRows(frameworks)}</tbody>
        </table>
      <p class="note">Family-balanced geometric mean across ${parsed.commonTests.length} shared core scenarios: average within each workload group, then give the ${parsed.scoredGroups.length} groups with at least ${parsed.minGroupScenarios} scored scenarios equal weight${parsed.machineRounds ? `; median of ${parsed.machineRounds} machine-set scores, with their range. ≈ marks paired score ratios crossing 1` : ""}. Flat is the plain geometric mean over the same rows, shown to expose how much the result depends on the grouping; it is not ranked. Core correctness failures prevent ranking. A censored row is scored at its machine round's ceiling: the framework's score is then a lower bound (≥), it gets no exact rank, and ≥k is the best place that bound allows. Censoring never removes a scenario from other participants' scores. Stress and lifecycle results describe coverage separately.</p>
      </article>
      <section class="leader-grid">
        ${renderLeaderboardCards(frameworks, parsed.commonTests)}
      </section>
      ${renderGroupProfile(frameworks)}
    </div>

    <article class="card">
      <h2>Visual Comparison</h2>
      ${renderBars(frameworks)}
      <p class="meta">Each bar scores the same ${frameworks[0].scoredTests} shared scenarios against their per-test winners. Workloads missing from some adapters are compared separately within their group. Lower is better.</p>
    </article>
  </section>

  <section class="card remarks">
    <h2>Core Performance Scenarios</h2>
    <p class="meta">Every card ranks frameworks for a single scenario, so outliers and specialists stay visible.</p>
    <div class="comparison-grid">${renderPerTestComparison(frameworks, parsed.coreTests, parsed.commonTests)}</div>
  </section>
  ${parsed.stressTests.length ? `<section class="card remarks"><h2>Stress / Scalability Suite</h2><p class="meta">Large graph scenarios show scaling limits. Failures, censoring and partial machine coverage remain visible and do not change core eligibility or score.</p><div class="comparison-grid">${renderPerTestComparison(frameworks, parsed.stressTests)}</div></section>` : ""}
  ${parsed.capabilityTests.length ? `<section class="card remarks"><h2>Lifecycle Capability Scenarios</h2><p class="meta">Native lifecycle support is reported separately from core performance.</p><div class="comparison-grid">${renderPerTestComparison(frameworks, parsed.capabilityTests)}</div></section>` : ""}

  ${renderBenchmarkInterpretation(parsed)}
  ${renderNoiseBudget(parsed)}
  ${renderEnvironment(parsed)}
</main>
<script>
  (() => {
    const body = document.body;
    const buttons = Array.from(document.querySelectorAll("[data-density]"));
    const input = document.getElementById("testFilterInput");
    const select = document.getElementById("testFilterSelect");
    const clear = document.getElementById("clearTestFilter");
    const cards = Array.from(document.querySelectorAll(".comparison-card"));

    function setDensity(mode) {
      body.dataset.density = mode;
      buttons.forEach((button) => {
        button.classList.toggle("is-active", button.dataset.density === mode);
      });
    }

    function applyFilter(value) {
      const query = value.trim().toLowerCase();

      cards.forEach((card) => {
        const title = card.querySelector("h3")?.textContent?.toLowerCase() ?? "";
        const visible = query === "" || title.includes(query);
        card.classList.toggle("is-hidden", !visible);
      });
    }

    buttons.forEach((button) => {
      button.addEventListener("click", () => setDensity(button.dataset.density || "detailed"));
    });

    input?.addEventListener("input", () => {
      applyFilter(input.value);
      if (select) {
        select.value = "";
      }
    });

    select?.addEventListener("change", () => {
      const selected = select.value;
      if (input) {
        input.value = selected;
      }
      applyFilter(selected);
    });

    clear?.addEventListener("click", () => {
      if (input) {
        input.value = "";
      }
      if (select) {
        select.value = "";
      }
      applyFilter("");
    });
  })();
</script>
</body>
</html>`;
}

export async function updateResultsPage({
  inputPath = DEFAULT_INPUT,
  outputPath = DEFAULT_OUTPUT,
  generatedAt = new Date(),
  sourceLabel = DEFAULT_SOURCE_LABEL,
} = {}) {
  const input = await readFile(inputPath, "utf8");
  const parsed = parseBenchOutput(input);
  const html = renderResultsPage(parsed, { generatedAt, sourceLabel });

  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, html, "utf8");

  return { parsed, outputPath };
}

const isDirectRun =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectRun) {
  const inputPath = process.argv[2]
    ? path.resolve(process.argv[2])
    : DEFAULT_INPUT;
  const outputPath = process.argv[3]
    ? path.resolve(process.argv[3])
    : DEFAULT_OUTPUT;

  updateResultsPage({ inputPath, outputPath })
    .then(({ parsed }) => {
      console.log(
        `Generated ${path.relative(process.cwd(), outputPath)} from ${parsed.rows.length} benchmark rows.`
      );
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
