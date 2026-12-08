# Benchmark Semantics

This suite compares reactive libraries as runtime profiles, not as one universal
speed number.

Current measurements follow **semantics v5** ([changes from v4](#v5-changes)).
See [the researched workload contracts](docs/benchmark-methodology.md) for
creation, observation, batching, correctness, and diagnostic policies.
Earlier logs must be rerun to compare with this contract; v5 scores and ranks
are not numerically comparable with v4, whose published results stay archived
as a separate series ([bench-results/history/SERIES.md](bench-results/history/SERIES.md)).

Every result should be read as:

```txt
Library L + adapter semantics S + workload W + machine M + runtime R
-> distribution of time, memory pressure, correctness, and stability
```

## Adapter Contract

The benchmark adapter interface is intentionally small:

```ts
signal(initial).read();
signal(initial).write(value);
computed(fn).read();
effect(fn);
withBatch(fn);
withBuild(fn);
```

Adapters should match the closest production semantics of each library while
making the measured operation comparable. Where semantics differ, the result is
a profile of that adapter and policy, not a proof that one library universally
dominates another.

The [adapter audit](docs/adapter-audit.md) records the native mappings, retained
wrappers and limitations for every integration. Native callable getters/setters
are passed through directly where possible; property/receiver/context bridges
remain measured. Explicit scheduler adapters commit only at the outermost
`withBatch` boundary. Writes in measured update phases use that commit boundary;
standalone writes need not drain a library's asynchronous effects.

`read()` and `write()` are node methods, not necessarily bound callbacks.
Workloads call `node.read()` / `node.write(value)` with the node receiver intact.
Adapters may return native nodes with shared prototype methods, avoiding a
separate object and accessor closures per node. In particular, `$mol_wire`
uses the approach proposed by [nin-jin in PR #5](https://github.com/volynetstyle/js-reactivity-benchmark/pull/5).

## Semantics Matrix

The `reactive-engine` adapter uses the public `ReactiveEngineCore` export from
`@pravosleva/reactive-engine`, with logging disabled. It measures signals, lazy
computed values, synchronous effects, and native explicit batching. Build calls
run directly; the automatic microtask scheduler, DI services, resources, and UI
bridges are not used. Effects return native disposers for fixture cleanup. The
adapter does not expose `createScope`, because the core has no public owner-scope
API for disposing an entire graph; native owner lifecycle rows are omitted.

Adapters measure each library's reactive core, built as it ships to production:

- Preact Signals uses `@preact/signals-core`, the framework-agnostic core,
  rather than the Preact integration package (which also loads Preact and its
  hooks).
- `@vue/reactivity` runs `reactivity.cjs.prod.js`. Before v4 the bundle left
  `process.env.NODE_ENV` unset, so Vue silently ran its development build.
- Oby effects use `$.effect(fn, { sync: "init" })`: the first run is synchronous
  and later runs are flushed by `tick()` at the commit. Reactively effects are
  evaluated once with `get()` and then flushed by `stabilize()`. Before v4 both
  adapters ran every effect body twice on installation (once untracked).
- lite-signal (1.5.x) has no disposable root; its `createScope` uses an effect
  as the unit of ownership, as the library documents.

### Architectural families

Generations of one library run as separate rows with one shared adapter, so a
difference between them is the library's, not the adapter's:

- **Solid 1.9 → @solidjs/signals 0.13 → 2.0** (`solid-js-2`,
  `solid-signals-2` aliases). Solid 2 stages writes until `flush()`. Both 2.0
  adapters keep the 0.13 adapter's commit policy: flush at the end of a batch
  and before an untracked read, never during tracked reads. `solid-js` 2 maps
  its `node` export condition to the non-reactive SSR build, so the client
  build `dist/solid.js` is aliased explicitly (`scripts/module-aliases.mjs`).
- **Vue 3.5 → 3.6 RC** (`vue-reactivity-3.6`; its core derives from
  alien-signals). Both use the same dirty-checked effect queue, flushed at
  the commit.
- **alien-signals → dalien-signals**: the same algorithm over one `Int32Array`
  arena. The adapter uses Dalien's default, leak-free callable API, giving it
  the same shape as the alien-signals adapter. Its numeric-handle tier needs a
  manual `reset()`, which in 3.2.1 fails on the third rewind of a populated
  graph (an internal free stack doubles until allocation fails).

Other additions in v4:

- **Anod** tracks dependencies explicitly with `c.val(sender)`. As in the
  reactive-framework-test-suite adapter, implicit `read()` calls are routed
  through the active computation's context. `.set()` flushes synchronously;
  `batch()` coalesces writes; `root()` owns lifecycle scopes.
- **Reatom 1001** queues effects to a microtask; `batch(cb, true)` notifies
  synchronously when the outermost batch ends, which is the harness's commit.
  No owner scope is exposed, so lifecycle rows are absent. Measured outside the
  benchmark, its retained memory for a top-level read grows with graph depth,
  about ×3.5 per layer at fan-in 4 and ×7.7 at fan-in 8 (×2–7 when the leaves
  are observed by effects), while it evaluates each node exactly once.
  The 32-layer graph rows exceed a 4 GB heap and are recorded as failed.
- **Maverick Signals**: lazy computeds and microtask-batched effects, flushed
  with `tick()` at each commit; `root` provides native disposal.
- **Cellx**: computed cells pull synchronously; propagation to subscribers waits
  for `release()`, which the adapter calls at each commit. cellx 3 creates value
  and computed cells with one `cellx()` factory and renamed `autorun` to
  `effect`; the adapter maps them one to one. Its worker bundles only `cellx`
  and `@riim/event`.
- **ReScript Signals**: the package entry re-exports ReScript module aliases,
  which compile to `undefined` in JavaScript, so the generated modules are
  imported directly. Effects run synchronously; `Signal.batch` defers them.

### Adapter matrix

What the harness enforces or verifies for each adapter. Graph representation
and propagation algorithms are left to each library's documentation.

| Adapter                      | Commit (how a write becomes visible to effects) | Native owner disposal | Minimal recomputation asserted |
| ---------------------------- | ----------------------------------------------- | --------------------- | ------------------------------ |
| reflex                       | `batch`, effects after the batch (SAB)          | –                     | yes                            |
| reflex-quant                 | native `batch`, effects after the batch         | –                     | yes                            |
| alien-signals                | `startBatch`/`endBatch`                         | `effectScope`         | yes                            |
| dalien-signals               | `startBatch`/`endBatch`                         | `effectScope`         | yes                            |
| reactive-engine              | native `batch`                                  | –                     | yes                            |
| lite-signal                  | `registry.batch`                                | effect as owner       | yes                            |
| @solidjs/signals 0.13 / 2    | staged until `flush()`                          | `createRoot`          | no                             |
| SolidJS 1.9                  | `batch`                                         | `createRoot`          | no                             |
| SolidJS 2                    | staged until `flush()`                          | `createRoot`          | no                             |
| Preact Signals               | `batch`                                         | –                     | yes                            |
| @reactively                  | effects queued; `stabilize()` at commit         | –                     | yes                            |
| s-js                         | `S.freeze`                                      | `S.root`              | no                             |
| @amadeus-it-group/tansu      | `batch`                                         | –                     | yes                            |
| $mol_wire                    | `Atom.sync()` at commit                         | –                     | yes                            |
| Oby                          | scheduled effects; `tick()` at commit           | `$.root`              | yes                            |
| Signia                       | `transact`                                      | –                     | yes                            |
| uSignal                      | `batch`                                         | –                     | yes                            |
| @vue/reactivity 3.5 / 3.6 RC | adapter's dirty-checked queue at commit         | `effectScope`         | yes                            |
| anod                         | `.set()` flushes; `batch`                       | `root`                | no                             |
| @reatom/core                 | `batch(cb, true)`                               | –                     | yes                            |
| @maverick-js/signals         | microtask effects; `tick()` at commit           | `root`                | yes                            |
| cellx                        | `release()` at commit                           | –                     | no                             |
| rescript-signals             | `Signal.batch`                                  | –                     | no                             |
| MobX 7.1                     | `runInAction`                                   | –                     | no                             |
| Svelte 5                     | outer private runtime `flush`                   | `effect_root`         | yes                            |
| TC39 Signals Polyfill        | outer adapter Watcher drain                     | –                     | yes                            |
| Angular Signals              | outer adapter Watch queue                       | –                     | yes                            |
| Kairo 0.8 alpha              | native `batch`                                  | –                     | no                             |

"Minimal recomputation asserted" means the adapter's recomputation counts must
match the minimal counts exactly; libraries marked "no" recompute more on some
graphs (sums are still checked against the oracle).

Each adapter should be classified against these questions before its numbers are
treated as comparable:

| Dimension                  | Why it matters                                             |
| -------------------------- | ---------------------------------------------------------- |
| Computed lazy or eager     | Moves cost between writes and reads                        |
| Effects sync or scheduled  | Changes latency, batching, and delivery timing             |
| Batching support           | Write-heavy tests are unfair without an explicit policy    |
| Equality check             | Can block propagation and change dirty marking             |
| Dynamic dependency cleanup | Required for branchy UI-style graphs                       |
| Dispose or cleanup support | Determines lifecycle and retained-graph behavior           |
| Nested effects             | Changes ownership and cleanup semantics                    |
| Glitch-free guarantee      | Fast propagation is not useful if intermediate values leak |
| Error or cycle handling    | Unsafe runtimes can look faster by doing less work         |

Current adapters implement this through a common wrapper, but not every library
has identical native semantics. Treat any unknown cell as a limitation of the
current comparison, not as a hidden benchmark assumption.

## Workload Model

Reactive workloads are modeled as changing directed graphs:

```txt
G_t = (V_t, E_t)
V = signals union computeds union effects
E = dependency edges
```

Operations either change values or graph structure:

```txt
write(source)
read(computed)
flush(effects)
track(dep)
untrack(dep)
dispose(node)
switchBranch(observer)
```

Dynamic benchmark rows include topology metadata such as estimated nodes, edges,
depth, fan-in, read fraction, and dependency churn. Static microbenchmarks are
classified by family and dominant operation.

## Workload Groups

The report groups benchmarks into these families:

| Group         | What it emphasizes                                          |
| ------------- | ----------------------------------------------------------- |
| `creation`    | Signal/computed allocation and object shape cost            |
| `update`      | Stable graph write and invalidation hot paths               |
| `pull`        | Dirty computed reads, fan-in aggregation, and chain pulls   |
| `push`        | Fan-out propagation and effect delivery                     |
| `publication` | Object publication behind equality / identity cut-offs      |
| `large_graph` | Scaling behavior on larger DAGs                             |
| `lifecycle`   | Create/dispose pressure and retained graph behavior         |
| `baseline`    | Small propagation and historical reference cases            |

## Statistics

### Sampling

Each row runs in a fresh process: one pilot (cold), validated warmup
invocations, then measured samples. Measurement protocol **v3** uses `cold` GC
for creation (after each fixture setup, before each timed call) and `steady` GC
for other workloads (once, after the first fixture setup). `throughput` runs
with natural GC only. Steady sampling also includes any natural GC triggered
inside a timed workload. Legacy `true`/`inner`, `once`, and `false` map to
`cold`, `steady`, and `throughput` respectively. Fixture preparation, validation
and disposal stay outside timing. Earlier measurement protocols require fresh
measurements. One event-loop turn (`setImmediate`) runs after each teardown and
before the next setup, outside timing, so a library that releases nodes from a
microtask or a finalizer task cannot keep earlier fixtures alive.

| Profile           | Warmup | Measured samples                                                             |
| ----------------- | ------ | ---------------------------------------------------------------------------- |
| `quick` (default) | 2      | at least the case minimum (10; 6 for graph/fan rows) and 250 ms, at most 100 |
| `tails`           | 20     | exactly 1000                                                                 |
| `BENCH_SAMPLES=n` | 2/20   | exactly `n`                                                                  |

`BENCH_MIN_TIME_MS` and `BENCH_MAX_SAMPLES` tune the quick budget. Samples are
kept in chronological order and untrimmed; statistics use a sorted copy.

`BENCH_ROUNDS=n` repeats every row in `n` fresh processes. The score is then
the median of the round medians and the reported interval is their range, which
exposes between-process (JIT, allocation layout) variance that samples inside
one process cannot show.

Published runs measure every row as scenario × framework × fresh process ×
machine: 3 process rounds on each of 3 independent machine rounds (CI VMs).
All frameworks of a scenario share a VM within a machine round. The merged row
score is the median of the per-machine estimates, its interval is their range
(`machine_range`), and each row records its noise at three nested levels as
standard deviations of ln(time):

| Token        | Level                                                                    |
| ------------ | ------------------------------------------------------------------------ |
| `sd_within`  | one process: standard error of its median, from its 95% interval width   |
| `sd_process` | fresh processes on the same VM (pooled)                                  |
| `sd_machine` | per-machine estimates across VMs, CPU model and its interaction included |

Each level contains the noise of the levels below it. The levels are
descriptive: with three machines `sd_machine` of a single row is itself very
uncertain, so the page reports medians over rows.

Rows run scenario-major: all frameworks for one scenario, then the next. The
framework order follows a deterministic seeded permutation, its reverse, then
a half rotation. Later blocks shift the base permutation. In the first round,
available `alien-signals`, `reflex-quant` and `reflex` anchors run first to
establish a conservative invocation ceiling; other rounds use the full schedule.

### Adaptive performance ceiling

The default ceiling is:

```txt
max(1500 ms, 3 * fastest completed reference invocation in the same phase and scenario)
```

For `cold` workloads (creation by default), the censor probe is the cold pilot.
For `steady` and `throughput`, it is the first invocation after validated warmup.
A successful steady probe is the first measured sample; the sample count,
chronological order, warmup budget and GC policy stay unchanged.

**Exceeding the time budget is never a semantic failure.** Every timed
invocation before the censor decision (pilot, warm-ups and probe) is held to
the same ceiling, and exceeding it in any of them censors the row: a slow
cold call of a steady workload is censored, not failed. `failed` is reserved
for real failures: an exception, a wrong result, a delivery or lifecycle
contract violation, out-of-memory and stack overflow, and crashes. Each
completed invocation is validated before its duration is judged, so a wrong
result is `incorrect` and an exception `error`, whatever the call cost.

Once a reference exists, the parent starts a soft timer on the worker's
invocation-start message for each pilot, warm-up and probe call, and kills the
worker when one exceeds the ceiling. Setup, teardown, import, IPC and forced GC
do not consume that budget. In the first round a completed pre-decision call
above the floor is deferred until the row's probe is known; after all probes of
the scenario, the row is censored (at the first phase over the final ceiling)
or remeasured in a fresh process under the final ceiling, where any phase over
it censors at once.

A probe calibrates the scenario only if the row's own pilot and warm-ups stay
within the ceiling that probe would set. Supervision can stop a row before its
probe only when an earlier call exceeds a provisional ceiling; such a row is
either not calibration material by that rule, or its probe is provably above
the best one. Earlier references may make a provisional ceiling more permissive
than the final one, never stricter, so a kill always stands. The ceiling
recorded for every censored row (killed or deferred) is decided after every
participant's probe of the scenario in that machine round, so neither the
verdict nor the ceiling depends on execution order. Later process rounds
measure without the soft timer. An in-process diagnostic cannot interrupt a
synchronous invocation and judges completed calls only.

`BENCH_ROW_TIMEOUT_MS` (180 s) remains the emergency fuse for the whole worker.
If it fires inside a timed invocation whose elapsed time reaches the scenario's
final ceiling, the row is censored like any other; if it fires outside a timed
invocation (setup, teardown) or before the elapsed time reaches the ceiling, it
proves no budget overrun and the row is a `timeout` failure.

A censored row is printed as `>threshold ms CENSORED samples=0`. It has no
`estimateMs`, measured-sample statistics or uncertainty interval. `censor_phase`
names the invocation that exceeded the budget: `pilot`, `warmup`, `probe`, or
`sample` (emergency fuse only); v4 logs use `cold` and `steady`. Completed
pre-decision calls remain in the raw rounds (`pilotMs`, `warmupMs`, `censorMs`)
for audit, but never become measured samples. An interrupted call has
validation `not-completed`. In the core score a
censored row enters at its machine round's ceiling as a lower bound of its time
(the censoring policy's statement that the workload exceeded the budget), which
makes that framework's score a lower bound; see
[Core eligibility](#core-eligibility-and-suite-coverage). Historical
`SLOW/CAPPED` rows carry no per-machine ceilings and keep their scenario out of
the score. Configure with
`BENCH_MIN_CEILING_MS` and `BENCH_MAX_SLOWDOWN`.

If one machine censors while others measure, the row is **partial**: it retains
the measured machines' median/range, their real `machine_ids`, measured/total
coverage, censored machine IDs and all raw machine records. This is not a complete
multi-machine estimate. No measurements are invented for censored machines: in
the score, each censored machine contributes its own ceiling (`censor_ceilings`,
aligned with `censor_machines`) as a lower bound.
Any correctness failure still makes the scenario failed on merge.

### Core eligibility and suite coverage

Declared workload groups determine suites before measurement: `large_graph`
is stress/scalability (13 scenarios), `lifecycle` is capability (2), and all
other groups are core (36). This policy never depends on which library wins.
Only failures in core scenarios prevent core eligibility. Every eligible
participant is scored on the same core intersection. Censoring never removes a
scenario from other participants' scores: the best time comes from exact
measurements only, and a censored engine enters at its ceiling, so its score is
a lower bound (`≥`). Such an engine gets no exact rank among fully measured
engines; the page shows the best place its bound allows (`≥k`). Because the
score is monotone in every row time, an engine that stops being censored cannot
make anybody else's score worse. A scenario is excluded from every score only
when evidence is missing: an engine without a value in some machine round, or
no exact measurement in some round. If the intersection is empty, there is no
ranked result. The page lists excluded scenario names and
total/core/stress/capability counts.

A workload group enters the family-balanced score only with at least three
independent scored scenarios. A smaller group is a coverage gap: its rows are
published per test as diagnostics and are not given a 1/G share of every score.
In v5 this applies to `pull`, whose only row is `dynamic/pure pull`.
Diagnostic rows do not contribute to the numeric score; performance censoring on
a diagnostic row does not affect ranking eligibility; a semantic failure still
may (a failed core row, diagnostic or not, removes core eligibility).
Stress and lifecycle failures, censoring, partial measurements and unsupported
capabilities stay visible with coverage counts, without affecting core ranking.

### Uncertainty

The row score is the median. With 6 or more samples the runner reports a
distribution-free 95% order-statistic interval for it (`median_ci95`). That
interval covers sample noise inside one process only: a new process, another VM
or another CPU model can move the median further. The range of `n` independent
estimates (`round_range`, `machine_range`) covers their population median with
probability `1 - 2 × 0.5^n`, 75% for three, and is labelled as such, never as a
95% interval. Comparisons use paired ratios of framework times on the same VM,
across machine rounds. With one VM and multiple process rounds, ratios pair the
same round numbers. A ratio range crossing 1 receives `≈`. A decisive test win
requires the leader's paired range below 1 against every measured competitor,
with no failed or censored competitor; these are descriptive repeated-run wins,
not a claim of 95% confidence. Single-process comparisons fall back to median
intervals. Absolute time ranges remain visible as diagnostics.
p95 requires 200 samples and p99 1000, with 95% order-statistic bounds. All
intervals assume iid samples; autocorrelation, JIT transitions and thermal
changes limit that interpretation, which is what rounds are for. Saved JSON
contains every completed duration, including pilot and warmup. Merged rows also
store `paired`: a fully measured reference framework, `machineRatios`, per-VM
`processRatios`, and SD of log ratios at the process and machine levels. The
log exposes `sd_ratio_process` and `sd_ratio_machine`; self-comparisons are
excluded from summary spreads. Process pairs are sequential matched rounds,
not simultaneous executions. Budgets remain unchanged until fresh paired
statistics justify changing them for a whole scenario before measurement.
The HTML report ranks libraries by a family-balanced geometric mean:

```txt
r(L, test) = median_time(L, test) / best_median_time(test)
family_score(L, group) = exp(mean(log(r(L, shared_tests_in_group))))
score(L) = exp(mean(log(family_score(L, groups with >= 3 shared tests))))
flat_score(L) = exp(mean(log(r(L, the same scored tests))))  # secondary, unranked
```

Lower is better. A score of `1.00x` means best on every included row.

With machine rounds, the ratios are formed within one machine round, where all
frameworks of a scenario ran on the same VM:

```txt
r_m(L, test) = time_m(L, test) / best_time_m(test)
score_m(L) = geometric_mean over groups of geometric_mean(r_m(L, shared_tests_in_group))
score(L) = median over m of score_m(L), reported with min..max over m
```

Each machine round is a complete leaderboard on its own set of VMs, so the
range of `score_m` shows how much the ranking depends on which CPUs a run drew
(the algorithm × microarchitecture interaction). A rank whose paired score
ratios cross 1 against the preceding rank is marked `≈`. The flat score is
published next to the primary score as a secondary metric without a rank of its
own; it shows how much the result depends on the grouping. Without machine rounds the overall score
has no interval: each scenario ran on one VM and different scenarios on
different CPU models.

## v5 Changes

Semantics v5 follows a three-auditor review of v4 (2026-11-24, at 12f169b).
Every change below alters what a row measures or how ranks form, so v5 starts a
new results series.

| Change | Before (v4) | v5 |
| --- | --- | --- |
| `dynamic/pure pull` | Graph built on the clock; 10,000 commits and one final read, so lazy engines did 0 dirty re-evaluations | One warm iteration in setup; every commit is followed by a read of every sink (910,000 recomputations for every engine with exact counts) |
| Group coverage | `pull` (one row) carried 1/6 of every score | A group needs three scored scenarios to enter the balanced score; `pull` is diagnostic until then |
| Group `dynamic` | Named for dependency churn, scored object publication | Renamed `publication` |
| `molBench` | D returned the same array, so an identity cut-off froze F; the row mostly timed `fib(16)` | D returns a fresh array and commits use mixed parities, so F and its effect run at every commit |
| `cellx1000` / `cellx2500` | Only first/last layer values checked; dead effects passed | Every effect's last delivered value is checked against its node |
| Censored rows | Removed the scenario for every participant | Scored at the ceiling as a lower bound; the engine gets `≥` and no exact rank |
| Censor ceiling | A killed row kept the provisional ceiling of probes seen so far | Every censored row records the scenario's final ceiling |
| Budget in pilot and warm-up | Only the probe was supervised; a cold call or warm-up over budget ran to the 180 s watchdog and became a `timeout` failure, unranking the engine | Pilot, warm-ups and probe share the soft ceiling; exceeding it in any phase censors (`censor_phase` = `pilot`/`warmup`/`probe`); a watchdog stop inside a timed call past the ceiling also censors; `failed` means a real failure |
| Calibration | Every completed probe could set the scenario ceiling | A probe calibrates only if the row's pilot and warm-ups fit the ceiling it would set, so early stops cannot change the ceiling |
| Diagnostic rows | — | Do not contribute to the score; censoring on them does not affect eligibility; a semantic failure still does |
| Sample loop | Synchronous: microtask/finalizer releases could not run between fixtures | One `setImmediate` turn after each teardown, outside timing |
| Angular | Development mode (`ngDevMode` undefined) | `ngDevMode: false` defined at build time |
| Delivery failures | Reported as `error` | Reported as `incorrect` |
| TC39 adapter | Three Watcher scans per commit | One scan per pass, re-drained only on re-notification |

An open question not decided in v5: whether property and handle APIs should be
measured through their natural adapter bridge or a normalized one (see
[the adapter audit](docs/adapter-audit.md#why-some-wrappers-remain)).

## Correctness Gate

Performance rows must keep a validation sink alive. Dynamic graph rows check the
observed sum and, when adapter semantics allow it, recomputation counts.
The numeric oracle covers every active graph scenario. Every produced result
is validated outside timing before a fixture reset; a mismatch throws and
prevents that row from receiving a score.

The intended gate before trusting performance results is:

```txt
computed correctness
dynamic dependencies
diamond glitch freedom
effect delivery
batch behavior
dispose cleanup, when claimed
cycle or error behavior, when claimed
```

Fast incorrect results are benchmark failures, not wins.

A failure is also a result. A row that is incorrect, throws, crashes, runs
out of memory, overflows the stack, or times out is logged as `FAILED` with
its kind, and the remaining rows are still measured. A core failure prevents
core ranking; stress and lifecycle failures affect their respective coverage.
There is no group score for a group in which the framework failed: scoring only
the scenarios it survived would describe an easier workload set.
Outside the publication workflow (`BENCH_ALLOW_FAILURES=1`), any
failure still fails the run.

## Fairness Rules

Runs should record:

```txt
OS
CPU
RAM
Node
V8
package versions (recorded per worker)
build mode (production, recorded)
power mode
thermal state
per-case sample counts and capped rows
GC policy
```

This project runs under `node --expose-gc` and isolates each framework/scenario
pair in a child process so V8 state, heap state, subscriptions, and library
caches do not leak between rows.
Samples within a row share a VM. Creation fixtures remain fresh. Declared warm
static full-read graphs keep their fixture and restore initial source values,
flush all leaves, and reset counters outside timing; tests verify the same
measured values and recomputation counts. The log header records
Node/V8, platform, CPU, cores, RAM, GC, semantics version, sampling policy,
isolation, run order, build mode, and whether diagnostic instrumentation is
enabled; one `# package` line per framework records the exact versions bundled
into its worker. All dependencies are pinned to exact versions.
`BENCH_IN_PROCESS=1` disables row isolation for diagnosis; `BENCH_INSTRUMENT=1`
adds internal instrumentation to `@solidjs/signals`. Do not combine those
diagnostic results with a default run.

Measured workload files contain no console calls. CI additionally guards all
console methods at runtime during measured callbacks. Reports are emitted after
timing. Native lifecycle support is explicit; absent ownership is not scored as
zero, and the overall ranking uses the shared scenario intersection.

## Interpretation

Prefer statements like:

```txt
Library A is strong on creation and baseline propagation.
Library B is stronger on update-heavy and dynamic dependency workloads.
Library C has low allocation pressure on stable graphs but degrades under churn.
```

Avoid statements like:

```txt
Library A is faster.
```

That sentence hides the graph class, runtime policy, memory behavior, and tail
latency. Real applications care about graceful degradation when the topology
gets ugly.
