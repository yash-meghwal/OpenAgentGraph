# OAG benchmarks

## Final paired pilot (December 16, 2026)

We compared GPT-6.2 Sol at low reasoning effort on eight historical tasks in Remeda and attrs. Each task ran once from the same starting files in each condition. The OAG condition included the cost of generating and supplying the pack.

| Measure | Plain | With OAG |
| --- | ---: | ---: |
| Focused checks passed | 8/8 | 8/8 |
| Median input + output tokens | 90,456 | 94,129 |
| Median tool calls | 5.5 | 6 |
| Median elapsed time | 36.3 s | 38.1 s |

OAG used 4.1% more tokens and 9.1% more calls at the median. Neither met the required 15% savings, so active development stopped. These are usage counts, not prices. This small offline pilot did not run full upstream suites or measure general performance across repositories.

See the [per-task results and protocol](CORE-VALIDATION-PLAN.md#decision-stop-active-development-and-preserve-the-core). Short Git IDs in the historical records refer to the original development checkout, not release tags.

## Held-out retrieval: OAG vs. ripgrep

Measured on 2026-11-12 at `c321e74`, on the 16 held-out tasks in the [frozen manifest](../tests/eval/tasks.json). The 16 tuning tasks are not included. Each method received the same PR title and isolated checkout of the fix's first parent. Recall is the mean across tasks of the fraction of changed source files found in the first 5 or 10 unique paths.

| Category | Tasks | OAG recall@5 | OAG recall@10 | ripgrep recall@5 | ripgrep recall@10 |
| --- | ---: | ---: | ---: | ---: | ---: |
| TypeScript | 4 | 37.5% | 50.0% | 33.3% | 58.3% |
| Python | 4 | 50.0% | 50.0% | 25.0% | 50.0% |
| C# | 4 | 50.0% | 50.0% | 25.0% | 25.0% |
| Mixed TypeScript + Python | 4 | 50.0% | 58.3% | 62.5% | 83.3% |
| Overall | 16 | 46.9% | 52.1% | 36.5% | 54.2% |

**Week 2 decision: stop.** OAG led at recall@5, but trailed ripgrep by 2.1 percentage points at overall recall@10. The [predeclared rule](CORE-VALIDATION-PLAN.md#week-2-build-the-measurement) requires an overall recall@10 win, so Week 3 was not started. Both methods completed all 16 tasks; OAG had no budget refusals. This tests file retrieval, not agent task success, speed, or cost.

### Reproduce

Use the locked project dependencies, Git, and ripgrep on PATH. Supply local bare clones containing the pinned parents, named `remeda.git`, `attrs.git`, `fluentvalidation.git`, and `jupyterlab-git.git`. The measurement ran on Windows with Node.js 24.18.0, Git 2.56.0.windows.4, and ripgrep 15.2.0; no .NET SDK was on the process PATH and no Roslyn helper override was configured.

```powershell
$bareRepos = 'C:\path\to\bare-repos'
npm run graph:benchmark:external -- --tasks tests/eval/tasks.json --repos $bareRepos --split held-out --method oag --output oag-held-out.json
npm run graph:benchmark:external -- --tasks tests/eval/tasks.json --repos $bareRepos --split held-out --method ripgrep --output ripgrep-held-out.json
```

Read `cohorts[0].overall` and `cohorts[0].byCategory` in each JSON report. OAG uses the default 12,000-character pack and ranks read-first paths followed by likely files. The baseline ranks case-insensitive literal whole-word occurrence counts, with path order breaking ties and ripgrep's default in-repo ignore, hidden, and binary rules.

## Historical fixture scorecard

Generated: 2026-06-29T03:41:12.361Z

Reproduce with `npm run graph:scorecard`. Source bodies and private paths are intentionally omitted.

| Metric | Value | Reproduce |
| --- | --- | --- |
| Release benchmark fixtures | 41 | `npm run verify:graph` |
| Release gate status | PASS | `npm run verify:graph` |
| Balanced query success rate | 90% (min 90%) | `npm run verify:graph` |
| Code-mode query success rate | 100% (min 95%) | `npm run verify:graph` |
| Docs-mode query success rate | 100% (min 95%) | `npm run verify:graph` |
| Path success rate | 100% (min 95%) | `npm run verify:graph` |
| Path detour failures | 0 | `npm run verify:graph` |
| Path directness failures | 0 | `npm run verify:graph` |
| Path endpoint fidelity failures | 0 | `npm run verify:graph` |
| Guidance consistency failures | 0 | `npm run verify:graph` |
| Read-first failures | 0 | `npm run verify:graph` |
| Hub-start failures | 0 | `npm run verify:graph` |
| Docs repair suggestion coverage | 100% | `npm run graph:docs:check -- --suggest` |
| Generated artifact broken links | 0 | `npm run verify:graph` |
| Duplicate kernel scans (max per workflow) | 0 | `npm run graph:benchmark:update` |
| Warm/cold performance ratio | not_measured | `npm run graph:benchmark:update` |
| CLI clean-install smoke | not_run | `npm test --workspace=packages/cli` |
| Misleading handoff rate | 0% | `npm run verify:graph` |
| Provenance coverage | 100% | `npm run graph:scorecard` |
| External benchmark categories | 0/10 | `npm run graph:benchmark:external -- --catalog --report` |
| Update benchmark status | not_run | `npm run graph:benchmark:update` |
| Harness context noise (good fixture) | 100/100 | `npm run graph:check -- --workspace tests/fixtures/graph/fixture-agentic-harness-good --json` |
| Harness context noise (noisy fixture) | 76/100 | `npm run graph:check -- --workspace tests/fixtures/graph/fixture-agentic-harness-noisy --json` |
| Agentic SDLC readiness (good fixture) | 88/100 | `npm run graph:scorecard -- --workspace tests/fixtures/graph/fixture-agentic-harness-good --agentic-sdlc --json` |
| Agentic SDLC readiness (missing fixture) | 62/100 | `npm run graph:scorecard -- --workspace tests/fixtures/graph/fixture-agentic-harness-missing --agentic-sdlc --json` |
| Agentic SDLC readiness (conflicting fixture) | 67/100 | `npm run graph:scorecard -- --workspace tests/fixtures/graph/fixture-agentic-harness-conflicting --agentic-sdlc --json` |
| Agentic SDLC readiness (noisy fixture) | 67/100 | `npm run graph:scorecard -- --workspace tests/fixtures/graph/fixture-agentic-harness-noisy --agentic-sdlc --json` |

### Active scanners (fixture sample)

- generic: seen in 30 fixture scan(s)
- java: seen in 8 fixture scan(s)
- dotnet: seen in 5 fixture scan(s)
- cpp: seen in 5 fixture scan(s)
- ruby: seen in 4 fixture scan(s)
- php: seen in 4 fixture scan(s)
- typescript: seen in 3 fixture scan(s)
- swift: seen in 3 fixture scan(s)
- flutter: seen in 3 fixture scan(s)
- godot: seen in 2 fixture scan(s)
- python: seen in 1 fixture scan(s)
- go: seen in 1 fixture scan(s)
- rust: seen in 1 fixture scan(s)
- terraform: seen in 1 fixture scan(s)
- unity: seen in 1 fixture scan(s)
- unreal: seen in 1 fixture scan(s)
