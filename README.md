# JS Reactivity Benchmark

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![CI](https://github.com/volynetstyle/js-reactivity-benchmark/actions/workflows/main.yml/badge.svg)](https://github.com/volynetstyle/js-reactivity-benchmark/actions/workflows/main.yml)

[Results](index.html) ? [Benchmark semantics](SEMANTICS.md) ? [Contributing](CONTRIBUTING.md) ? [License](LICENSE)

Local benchmark harness for comparing JavaScript reactivity libraries as behavior profiles across several scenario types:

- classic propagation graphs
- computation creation and update tests
- larger static and dynamic dependency graphs

The project bundles the runner with `esbuild`, runs benchmarks under `node --expose-gc`, saves the raw log, and generates an HTML results page. Each framework/scenario pair runs in a fresh child process. The report ranks by a family-balanced relative geometric mean and shows per-test medians and censored status.

The current workload contract is **semantics v5** (see [v5 changes](SEMANTICS.md#v5-changes)):
v4's validated values, effect delivery, native lifecycle workloads, production
library builds, exact dependency versions, interleaved run order and
chronological sampling, plus a `pure pull` row that really pulls dirty values,
a propagating molBench, checked cellx effect delivery, an event-loop turn
between fixtures, Angular's production mode, lower-bound scoring of censored
rows and a coverage requirement for score groups. v5 scores and ranks are not
numerically comparable with v4; v4 runs stay archived unchanged as their own
series ([`bench-results/history/SERIES.md`](bench-results/history/SERIES.md)).
The measurement protocol is now **v3**: family-specific GC, censoring in the
measured workload phase, paired comparisons and family-balanced core scoring. Compare runs with the same
workload semantics, measurement version and profile; earlier logs need a fresh run. See
[the research and decisions](docs/benchmark-methodology.md).

Measurement is centralized in [`src/util/benchmark.ts`](src/util/benchmark.ts). Each framework/scenario pair runs in a fresh worker process that loads only the selected library, bundled with `NODE_ENV=production`. Creation uses `cold` GC before every invocation. Other workloads use `steady`: one GC after the first fixture setup, then natural GC during warmup and sampling. Cases can select `throughput` to disable forced GC entirely. Preparation, validation, cleanup, and reporting stay outside timing; one event-loop turn (`setImmediate`) runs after each teardown and before the next setup, so libraries that release nodes from a microtask or finalizer do not keep earlier fixtures alive. No automatic batching or sample trimming is used. Creation fixtures stay fresh; explicitly warm static graphs restore an exact checkpoint between samples.

Every case starts with a cold pilot, excluded from the score. Completed invocations are validated. For `cold` workloads (creation by default), the pilot is the censor probe; for `steady` and `throughput`, the probe is the first invocation after warmup and, if measured, the first chronological sample. Exceeding the time budget is never a semantic failure: pilot, warm-ups and probe are all held to the same ceiling, and exceeding it in any of them censors the row (a wrong result is still `incorrect`, an exception `error`, whatever the call cost). The adaptive ceiling is `max(1500 ms, 3x a completed reference invocation in the same phase for that scenario)`. Available anchor implementations (`alien-signals`, `reflex-quant`, `reflex`) calibrate the first round first; the remaining order follows a seeded permutation, its reverse, then a half rotation. A parent soft timer can interrupt any pilot, warm-up or probe call, excluding import, setup, IPC and forced GC time. Without a reference, a row with a completed call above the floor is deferred until all available probes are known. A probe calibrates the scenario only if the row's own pilot and warm-ups fit the ceiling that probe would set, so stopping a row early never changes the ceiling. A watchdog kill happens at a ceiling formed from the probes seen so far, which can only be looser than the final one; the recorded ceiling of every censored row is the scenario's final ceiling, decided after every participant's probe in that machine round. Censored rows show `>threshold ms CENSORED samples=0`, have no exact median, and identify `censor_phase=pilot|warmup|probe` (`sample` only from the emergency watchdog; v4 logs used `cold|steady`). `BENCH_ROW_TIMEOUT_MS` (180 s) stays the emergency fuse: a stop inside a timed call past the scenario ceiling is censoring, a stop outside one (setup, teardown) is a `timeout` failure. The threshold bounds that invocation, not an unknown median. Override it with `BENCH_MIN_CEILING_MS` and `BENCH_MAX_SLOWDOWN`. In-process diagnostics cannot interrupt synchronous JavaScript and judge completed calls only.

The report separates **Core Leaderboard**, **Stress / Scalability Suite** (the 13 `large_graph` scenarios), and **Lifecycle Capability Scenarios**. This classification uses declared workload groups, never observed speed or failures. Core correctness failures prevent ranking; performance censoring does not disqualify a library and never removes a scenario from the other participants' scores. A censored machine round contributes its ceiling as a lower bound of that row's time: the framework's score becomes a lower bound (`≥`), it gets no exact rank among fully measured frameworks, and the page shows the best place that bound allows (`≥k`). A core scenario is excluded for everyone only when evidence is missing (an engine with no value in some machine round, or no exact measurement at all), with the excluded names and counts shown. Stress and lifecycle failures remain visible alongside completed, partial, censored and unsupported coverage.

When some machines measure a row and others censor it, the merge retains the successful measurements as **partial**, for example `2/3 machines measured`. Its median and range describe only the measured machines; in the score, measured machines are exact and censored machines contribute their own ceiling as a lower bound. All original machine records and their censor thresholds remain in the samples JSON. A failure on any machine still makes that scenario failed. Protocol v2 files can be re-rendered with the new score separation, but require a fresh run to apply post-warmup censoring.

## Quick Start

Use the Node.js version in [`.nvmrc`](.nvmrc) (the one CI publishes with) and pnpm 12.21.0.
Keep `.nvmrc` pinned to an exact `major.minor.patch` release so every CI shard
uses the same Node/V8 runtime, regardless of the runner's cached versions.
Compatibility and performance are separate questions: CI checks that the suite
installs, builds and runs on Node.js 22, 24 and 26 (plus the pinned release),
while published numbers come only from the exact release in `.nvmrc`
(`scripts/check-runtime.mjs` refuses anything else).
Install with pnpm and the lockfile: the workspace configuration also supplies
missing package metadata; see [Dependency versions](#dependency-versions).

```bash
pnpm install
pnpm bench
```

To run only one framework locally, set `BENCH_FRAMEWORK`:

```bash
BENCH_FRAMEWORK=reflex pnpm bench
```

You can also pass a comma-separated list such as `BENCH_FRAMEWORK="reflex,alien-signals"`.

Use `BENCH_FILTER` to select scenario names by substring, for example
`BENCH_FILTER=Computations` or `BENCH_FILTER="dynamic/simple component"`.
Comma-separated filters select their union.
An unmatched selection fails. Use `pnpm build` followed by `pnpm run` for a
focused check; `pnpm bench` replaces the results page with the selected subset.

On Windows PowerShell:

```powershell
$env:BENCH_FRAMEWORK = "reflex,alien-signals"
pnpm bench
Remove-Item Env:BENCH_FRAMEWORK
```

The default `BENCH_PROFILE=quick` runs two validated warmup invocations, then
samples until both the case minimum (10; 6 for expensive graph/fan cases) and
250 ms of measured time are reached, with at most 100 samples
(`BENCH_MIN_TIME_MS`, `BENCH_MAX_SAMPLES`). `BENCH_PROFILE=tails` collects
exactly 1000 untrimmed samples per uncapped row after 20 warmup invocations.
`BENCH_SAMPLES` sets an exact count. p95 is reported at 200 samples and p99 at
1000, with 95% order-statistic intervals. These are workload-duration
distributions. Censored probes are retained for audit and cannot establish tails.

`BENCH_ROUNDS=3` repeats every row in three fresh processes and reports the
median of the round medians with their range. Publication runs use it: it shows
between-process variance that samples inside one process cannot.

For a focused tail run in PowerShell:

```powershell
$env:BENCH_PROFILE = "tails"
$env:BENCH_FRAMEWORK = "lite-signal"
$env:BENCH_FILTER = "molBench"
pnpm.cmd build
pnpm.cmd run run
```

CI executes `pnpm test`, `pnpm build`, and `pnpm bench:smoke` on Node.js 22,
24, 26 and the pinned release. The smoke
checks isolated rows across all 30 adapters, with two samples per row, plus
production build mode, recorded package versions, and a real two-shard run
merged into one page; it is a correctness check, not a performance
publication. A static check and a runtime guard (`BENCH_ASSERT_NO_CONSOLE=1`)
reject console calls on the hot path.

### Parallel CI measurement

The Benchmarks workflow measures in parallel on separate runner VMs, then
merges the results. GitHub assigns different CPU models to different jobs, so
shards split **scenarios, never frameworks**: every framework of a scenario
runs on the same VM and each per-scenario comparison stays within one CPU
(the same-instance principle of Laaber et al. 2019 and duet benchmarking).

- `BENCH_SHARD=i/n` selects the i-th of n scenario shards. Scenarios are
  balanced by the measured cost in the committed samples file (longest first),
  deterministically, so every job computes the same partition.
- `machine_rounds` (workflow input) measures every shard again on other VMs.
  The merged row score is then the median across machines, and the interval is
  their range, which exposes the hardware lottery instead of hiding it.
- Automatic runs on `main` use `rounds=3` and `machine_rounds=3`: every row is
  measured as scenario × framework × fresh process × machine, so the merged
  output separates within-process, between-process and between-machine noise
  (`sd_within`, `sd_process`, `sd_machine`) and the page shows where the noise
  is. With 8 shards that is 24 VMs of roughly half an hour each.
- [`scripts/merge-shards.mjs`](scripts/merge-shards.mjs) refuses to merge
  shards that differ in commit, lockfile, bundle hash, Node/V8, package
  versions, or sampling policy, or that cover scenarios incompletely or twice.
  The page lists every machine and the scenarios it measured.

For a fixed host, dispatch with `runner_labels=["self-hosted","reactivity-benchmark"]`
and optionally `cpu_affinity=2` (Linux `taskset`; children inherit affinity).
Provision a dedicated idle runner with a fixed CPU governor before using those
labels. Repetitions on that host are repeated runs on the same hardware, not
independent physical machines. Hosted runners remain the automatic default.
Sample and process-round budgets stay unchanged until fresh paired-ratio data
justify a scenario-wide budget chosen before measurement.

Run a shard locally with, for example, `BENCH_SHARD=2/8 pnpm run run`, and merge
shard outputs (`<name>.log` + `<name>.samples.json` pairs) with
`node scripts/merge-shards.mjs <dir>`.

### Failures are results

A row that produces a wrong value, throws, crashes, runs out of memory,
overflows the stack, or hits `BENCH_ROW_TIMEOUT_MS` outside a timed call is
recorded as a `FAILED` row with its classified reason, and the run continues. Such a
framework is shown, but a failed core scenario prevents core ranking: scoring it only over the
scenarios it completed would rank it on an easier workload set. Stress and lifecycle
failures affect their respective coverage, not the core score. The run still
exits non-zero unless `BENCH_ALLOW_FAILURES=1`, which only the publication
workflow sets; tests and the smoke stay strict. For a complete local run that
includes libraries with known failures, use
`BENCH_ALLOW_FAILURES=1 pnpm bench`.

After the run, these files are updated:

- `bench-results/latest.log` - raw runner output
- `bench-results/latest.samples.json` - all timing samples, pilots, statistics, and validation status
- `index.html` - generated summary page with rankings and per-test comparisons

If you already have a log and only want to rebuild the results page:

```bash
pnpm results:page
```

## Scripts

- `pnpm test` - run the Vitest suite from `tests/`
- `pnpm typecheck` - check all production TypeScript under `src/`
- `pnpm build` - build the production runner and isolated workers into `dist/`
- `pnpm start` - execute the production runner with `node --expose-gc`
- `pnpm run` - execute the built runner with `node --expose-gc`
- `pnpm bench` - build, run benchmarks, save `bench-results/latest.log`, and refresh `index.html`
- `pnpm results:page` - rebuild `index.html` from an existing log
- `pnpm bench:smoke` - verify the built workers, their correctness gates, and a sharded run
- `pnpm verify:production` - run all frameworks using only `dist/`, outside the repository
- `pnpm check` - run type checking, tests, build, smoke and standalone production verification
- `node scripts/merge-shards.mjs <dir>` - merge CI shard outputs into one log, samples file and page
- `node scripts/check-runtime.mjs [samples.json]` - check that this process (or a samples file) uses exactly the Node.js release in `.nvmrc`

See [production setup](docs/production.md) for standalone distribution, Docker,
runtime configuration and reproducible installation.

## What Gets Measured

The current default run includes several benchmark groups. They are classified by workload family instead of being treated as one flat race:

- `creation` - allocation, initial evaluation, and dependency tracking
- `update` - changed source writes followed by reads of every computed consumer
- `pull` - dirty reads, aggregation, and chain pulls (one row, `dynamic/pure pull`, so a diagnostic group until it has three scenarios)
- `push` - fan-out propagation and effect delivery
- `publication` - object publication behind an equality or identity cut-off (`mutable-object/*`, `molBench`)
- `large_graph` - scaling behavior on larger DAGs
- `baseline` - historical propagation scenarios such as `diamond`, `mux`, and `triangle`, plus the `cellx1000`/`cellx2500` layer workloads of the original suite

The `dynamicBench` set now also includes several more app-like presets such as
`dashboard selective reads`, `editor derived state`, `kanban board`, and
`entity detail page`. These use the same rectangular graph generator, but with
more moderate widths/depths and partial leaf reads to better resemble common UI
workloads.

The larger graph benchmark parameters are defined in [src/workloads.ts](src/workloads.ts).

The semantics and interpretation rules are documented in [SEMANTICS.md](SEMANTICS.md). Read that file before treating results as comparable across libraries.

## Reported Metrics

The primary `time` is the median of measured samples (the median of round
medians with `BENCH_ROUNDS`), always excluding the pilot. Censored rows have no primary time estimate.
Each row carries `median_ci95`, a distribution-free 95% interval for the median
(6+ samples), `round_range` for multi-round runs, or `machine_range` for merged
machine rounds. Only `median_ci95` is a 95% interval, and it covers sample noise
inside one process only; the range of `n` independent estimates covers their
median with probability `1 - 2 × 0.5^n` (75% for three). Merged rows also carry
`machine_estimates` (in machine-round order), `process_estimates` and the noise components
`sd_within`, `sd_process` and `sd_machine` (SD of ln(time)). Expanded output includes
p95/p99 when supported, CV, group, family, and counters. The log header records
the semantics version, sampling policy, runtime, machine, GC, isolation, run
order, build mode, and diagnostic mode; a `# package` line per framework records
the exact library versions bundled into its worker.

Every observed duration is preserved, in chronological order, with the pilot and
warmup stored separately. `pnpm run run` saves
`bench-results/last-run.samples.json`; `BENCH_SAMPLES_FILE` chooses another path.

The HTML leaderboard uses:

```txt
r(L, test) = median_time(L, test) / best_median_time(test)
family_score(L, group) = geometric_mean(r(L, shared_tests_in_group))
score(L) = geometric_mean(family_score(L, groups with >= 3 shared tests))
flat_score(L) = geometric_mean(r(L, the same scored tests))   # secondary, unranked
```

With machine rounds, each round is a complete leaderboard measured on its own
VMs: `r` is formed within one round (one VM per scenario), each round is scored
separately, and the page shows the median score with its range across rounds.
Dividing medians taken from different machines would mix CPU models inside one
ratio. A `≈` next to a rank means the paired machine-set score ratios cross 1.

Lower is better. Each semantic workload group with at least three independent
scored scenarios has equal weight, and scenarios within a group have equal
weight. A smaller group is a coverage gap, not a 1/G share of every score: its
rows are published per test as diagnostics until the group has three scenarios.
Diagnostic rows do not contribute to the numeric score; performance censoring on
a diagnostic row does not affect ranking eligibility; a semantic failure still
may.
The flat geometric mean over the same scored rows is shown next to the score as
a secondary metric, without a rank of its own, to expose how much the result
depends on the grouping. The best time of a scenario comes from exact
measurements only; a censored row enters at its ceiling as a lower bound, which
makes that framework's score a lower bound (`≥`) without an exact rank. Only
core correctness failures prevent ranking. Overall scores use the same core
scenario intersection for every eligible framework.
Lifecycle is compared within its supported group; unsupported ownership is
absent, never a fabricated zero. Per-test comparisons use the range of paired
time ratios across machines, or matched process rounds on one machine. A range
crossing 1 gets `≈`; a win requires ratios below 1 against every measured
competitor and no failed, censored or partial competitor. With a single process, median
intervals are the fallback. A three-machine ratio range is descriptive, not a
95% confidence interval. `sd_ratio_process` and `sd_ratio_machine` expose the
SD of log ratios to a fixed fully measured reference per scenario.

## Dependency versions

Dependencies are pinned exactly. The restored adapters were checked against npm
dist-tags on 2026-10-23. Kairo uses `0.8.0-alpha.2` (`alpha`) because the
`latest` 0.6 RC fails dynamic graph correctness; its row is explicitly labeled. Second generations are measured next to the stable lines through
npm aliases: `solid-js-2`, `solid-signals-2` (2.0.0-rc.20) and
`vue-reactivity-3.6` (3.6.0-rc.14). The stable `@solidjs/signals` row stays on
0.13.13, because that package's `latest` tag points at a stale 2.0 release
candidate. Update a library deliberately, run the
full suite, and publish a fresh run; the page lists the measured versions.

Graph topology uses a vendored copy of the `random@5.4.1` generator
([`src/util/seededRandom.ts`](src/util/seededRandom.ts)). The expected sums
depend on its exact sequence, and `random@5.5` changed that sequence.

## Framework Adapters

The default run contains 30 library/version rows (the entries of
[`src/frameworkCatalog.json`](src/frameworkCatalog.json); a test keeps this
count and the adapter tables in step with it). Library links point to the
upstream projects; credits name their authors or authoring teams, with
contributors acknowledged collectively. They describe the libraries, not the
authors of these benchmark adapters.

| Library / measured line                                                                | Author / team                                                                          | Adapter                                                 |
| -------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| [Reflex](https://github.com/volynetstyle/Reflex)                                       | [Andrii Volynets](https://github.com/volynetstyle) and contributors                    | [reflex.ts](src/frameworks/reflex.ts)                   |
| [Reflex Quant](https://github.com/volynetstyle/reflex-quant)                           | [Andrii Volynets](https://github.com/volynetstyle) and contributors                    | [reflexQuant.ts](src/frameworks/reflexQuant.ts)         |
| [Alien Signals](https://github.com/stackblitz/alien-signals)                           | [Johnson Chu](https://github.com/johnsoncodehk) and contributors                       | [alienSignals.ts](src/frameworks/alienSignals.ts)       |
| [Reactive Engine](https://github.com/garage-13/reactive-engine)                        | [Den Pol](https://pravosleva.pro) and contributors                                     | [reactiveEngine.ts](src/frameworks/reactiveEngine.ts)   |
| [Lite Signal](https://gitlab.com/zakkster/lite-signal)                                 | [Zahary Shinikchiev](https://github.com/PeshoVurtoleta) (`zakkster`) and contributors  | [liteSignal.ts](src/frameworks/liteSignal.ts)           |
| [@solidjs/signals 0.13](https://github.com/solidjs/signals)                            | [Ryan Carniato](https://github.com/ryansolid) and contributors                         | [solid-signals.ts](src/frameworks/solid-signals.ts)     |
| [Preact Signals Core](https://github.com/preactjs/signals)                             | [Preact team](https://github.com/preactjs) and contributors                            | [preactSignals.ts](src/frameworks/preactSignals.ts)     |
| [Reactively](https://github.com/milomg/reactively)                                     | [Milo M](https://github.com/milomg) and contributors                                   | [reactively.ts](src/frameworks/reactively.ts)           |
| [S.js](https://github.com/adamhaile/S)                                                 | [Adam Haile](https://github.com/adamhaile) and contributors                            | [s.ts](src/frameworks/s.ts)                             |
| [Tansu](https://github.com/AmadeusITGroup/tansu)                                       | [Amadeus IT Group](https://github.com/AmadeusITGroup) and contributors                 | [tansu.ts](src/frameworks/tansu.ts)                     |
| [$mol_wire](https://github.com/hyoo-ru/mam_mol/tree/master/wire)                       | [nin-jin](https://github.com/nin-jin), HYOO team and contributors                      | [molWire.ts](src/frameworks/molWire.ts)                 |
| [Oby](https://github.com/vobyjs/oby)                                                   | [Fabio Spampinato](https://github.com/fabiospampinato) and contributors                | [oby.ts](src/frameworks/oby.ts)                         |
| [Signia](https://github.com/tldraw/signia)                                             | [tldraw](https://github.com/tldraw) and contributors                                   | [signia.ts](src/frameworks/signia.ts)                   |
| [SolidJS 1.9](https://github.com/solidjs/solid)                                        | [Ryan Carniato](https://github.com/ryansolid) and contributors                         | [solid.ts](src/frameworks/solid.ts)                     |
| [uSignal](https://github.com/WebReflection/usignal)                                    | [Andrea Giammarchi](https://github.com/WebReflection) and contributors                 | [uSignal.ts](src/frameworks/uSignal.ts)                 |
| [Vue Reactivity 3.5](https://github.com/vuejs/core/tree/main/packages/reactivity)      | [Evan You](https://github.com/yyx990803) and Vue contributors                          | [vueReactivity.ts](src/frameworks/vueReactivity.ts)     |
| [@solidjs/signals 2.0 RC](https://github.com/solidjs/solid/tree/main/packages/signals) | [Ryan Carniato](https://github.com/ryansolid) and contributors                         | [solidSignals2.ts](src/frameworks/solidSignals2.ts)     |
| [SolidJS 2.0 RC](https://github.com/solidjs/solid)                                     | [Ryan Carniato](https://github.com/ryansolid) and contributors                         | [solidJs2.ts](src/frameworks/solidJs2.ts)               |
| [Vue Reactivity 3.6 RC](https://github.com/vuejs/core/tree/main/packages/reactivity)   | [Evan You](https://github.com/yyx990803) and Vue contributors                          | [vueReactivity36.ts](src/frameworks/vueReactivity36.ts) |
| [Dalien Signals](https://github.com/justjake/dalien-signals)                           | [Jake Teton-Landis](https://github.com/justjake); based on Johnson Chu's Alien Signals | [dalien.ts](src/frameworks/dalien.ts)                   |
| [Anod](https://github.com/visj/anod)                                                   | [Vilhelm Sjölund](https://github.com/visj) and contributors                            | [anod.ts](src/frameworks/anod.ts)                       |
| [Reatom 1001](https://github.com/reatom/reatom)                                        | [artalar](https://github.com/artalar) and contributors                                 | [reatom.ts](src/frameworks/reatom.ts)                   |
| [Maverick Signals](https://github.com/maverick-js/signals)                             | [Rahim Alwer](https://github.com/mihar-22) and contributors                            | [maverick.ts](src/frameworks/maverick.ts)               |
| [Cellx](https://github.com/Riim/cellx)                                                 | [Dmitry Vibe](https://github.com/Riim) and contributors                                | [cellx.ts](src/frameworks/cellx.ts)                     |
| [ReScript Signals](https://github.com/brnrdog/rescript-signals)                        | [Bernardo Gurgel](https://github.com/brnrdog) and contributors                         | [rescriptSignals.ts](src/frameworks/rescriptSignals.ts) |
| [Angular Signals](https://github.com/angular/angular)                        | Angular team at Google and contributors                                               | [angularSignals.ts](src/frameworks/angularSignals.ts) |
| [MobX](https://github.com/mobxjs/mobx)                                       | [Michel Weststrate](https://github.com/mweststrate) and contributors                  | [mobx.ts](src/frameworks/mobx.ts) |
| [Svelte](https://github.com/sveltejs/svelte)                                 | [Rich Harris](https://github.com/Rich-Harris) and Svelte contributors                 | [svelte.ts](src/frameworks/svelte.ts) |
| [TC39 Signals polyfill](https://github.com/proposal-signals/signal-polyfill) | [Rob Eisenberg](https://github.com/EisenbergEffect) and proposal-signals contributors | [tc39-proposal-signals-stage-0.ts](src/frameworks/tc39-proposal-signals-stage-0.ts) |
| [Kairo 0.8 alpha](https://github.com/3Shain/kairo)                                     | [3Shain](https://github.com/3Shain) and contributors                                  | [kairo.ts](src/frameworks/kairo.ts) |

Two adapters remain outside the default comparison after the [2026-10-23 recheck](docs/adapter-recheck.md):

| Library                                              | Author / team                                                   | Adapter / current limitation                                                                                           |
| ---------------------------------------------------- | --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [Compostate](https://github.com/lxsmnsyc/compostate) | [Alexis Munsayac](https://github.com/lxsmnsyc) and contributors | [compostate.ts](src/frameworks/compostate.ts); 1.0.0 repeatedly traverses shared dependency paths on deep cellx graphs |
| [Valtio](https://github.com/pmndrs/valtio)           | [Daishi Kato](https://github.com/dai-shi) and contributors      | [valtio.ts](src/frameworks/valtio.ts); 2.3.2 + valtio-reactive 0.2.0 emits transient diamond values inside a batch     |

The active list is defined in [src/config.ts](src/config.ts) and checked against
[the isolated-worker catalog](src/frameworkCatalog.json). See the
[adapter audit](docs/adapter-audit.md) for native API mappings, necessary
wrappers, scheduling differences, and comparison limits. Disabling an adapter
is not a current speed measurement. The two inactive adapters have focused
regressions in [inactiveAdapters.test.ts](tests/inactiveAdapters.test.ts). MobX
uses native `keepAlive` for pull caching; Svelte uses private client runtime
primitives. These policies and current stress limits are recorded in the recheck.

## Artifacts

- [README.md](README.md)
- [SEMANTICS.md](SEMANTICS.md)
- [index.html](index.html)
- [bench-results/latest.log](bench-results/latest.log)
- [bench-results/history](bench-results/history)

`index.html` is generated by [scripts/render-results-page.mjs](scripts/render-results-page.mjs) from the CSV-like text output produced by the benchmark runner.

## Structure

- [src/index.ts](src/index.ts) - runner entry point
- [src/config.ts](src/config.ts) - active framework list and large-graph test configuration
- [src/util/benchmark.ts](src/util/benchmark.ts) - registration, run order, worker isolation, sampling, GC, validation, capping, and reporting
- [src/util/seededRandom.ts](src/util/seededRandom.ts) - vendored deterministic generator behind every graph topology and expected sum
- [scripts/bench-and-update.mjs](scripts/bench-and-update.mjs) - full benchmark-and-refresh pipeline
- [scripts/render-results-page.mjs](scripts/render-results-page.mjs) - log parser and profile-oriented HTML report generator
- [tests/frameworks.test.ts](tests/frameworks.test.ts) - adapter sanity checks with `vitest`
- [Semantic application gauntlet](docs/semantic-application-gauntlet.md) - application-shaped correctness checks, separate from timed benchmarks

## Notes

- Compostate and Valtio remain disabled for reproduced limitations documented in [the adapter recheck](docs/adapter-recheck.md). The old `rippleFramework` comment referred to no adapter or dependency in this repository and was removed.
- `bench-results/latest.log` and `index.html` always reflect the last local run. If the active framework list changed, those artifacts may still describe an older run until you execute `pnpm bench` again.

## Credits

Based on the original idea and structure from [milomg/js-reactivity-benchmark](https://github.com/milomg/js-reactivity-benchmark).

Maintained by [Andrii Volynets](https://github.com/volynetstyle). This repository adapts the original benchmark with additional adapters, workloads, centralized measurement, and HTML reporting.

## License and Reuse

This repository is licensed under the [MIT License](LICENSE). You may use, modify, and redistribute its benchmark code, workloads, and runner, including in a public repository and for commercial purposes, subject to the license terms. Include the copyright notice and full permission notice in all copies or substantial portions of the software.

A link back to this repository and a description of your changes are appreciated. Keep existing third-party notices when reusing code. The reactive libraries and other dependencies retain their own licenses.
