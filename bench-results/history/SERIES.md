# Result series

Archived runs are grouped by workload semantics. Scores and ranks are only
comparable inside one series; each archive keeps its log, samples and metadata
unchanged. A series is rendered with the renderer of its own commit
(`git show <commit>:scripts/render-results-page.mjs`), not with a later one.

| Series | Archives | Last published board | Renderer |
| --- | --- | --- | --- |
| pre-v3 | `20260411T175657Z-17f2bec` to `20260712T195749Z-9132114` (no semantics header) | `20260712T195749Z-9132114` | at that archive's commit |
| v3 | `20261013T164526Z-904e71a` | `20261013T164526Z-904e71a` | `904e71a` |
| v4 | `20261022T180936Z-2fe8b2f` to `20261116T212559Z-f0d456c` (`measurement=v2` until `eac8a51`, `v3` from `9223ec7`) | `20261116T212559Z-f0d456c` (published at `12f169b`) | `12f169b` |
| v5 | the first run after the v5 change onward | — | current |

## Why v5 is a new series

v5 changes what several rows measure (`dynamic/pure pull`, `molBench`, cellx
effect validation, Angular production mode, an event-loop turn between
fixtures) and how the score forms (censored rows as lower bounds, a
three-scenario coverage requirement for score groups). See
[SEMANTICS.md](../../SEMANTICS.md#v5-changes). v4 numbers are not rewritten and
must not be compared numerically with v5 numbers.
