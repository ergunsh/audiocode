# Make verification reliable and fast for coding agents

**Progress · 17 December 2026**

The [contributor guide](../../AGENTS.md) lists the available commands. The
[runner](../../scripts/verify.mjs) checks all 33 root suites against
[source assignments](../../scripts/test-suites.mjs). The default runs 18 of
them plus verification helpers, agent harness and Companion tests. The full
suite includes every root test. Run [the command regression checks](../../verification/check-commands.mjs)
with `node verification/check-commands.mjs` to test edits and failure paths
in a scratch copy.

A local optimized Rust run on macOS arm64 with Node 24.12 and Rust 1.91.1
took 190 seconds cold and 68 seconds on repeat during concurrent verification.
Both passed 459 tests with two ignored. A warm focused live mix test took
0.5 seconds and the separate stretch crate passed five tests. A warm
`npm run check` took 3.6 seconds with incremental Companion types. The disposable
fixture check took 10.4 seconds cold and 2.1 seconds warm. No project scratch
directories remained after success, an empty match or an intentional failure.

## Original proposal · 15 December 2026

An agent should be able to run one focused command after an edit and trust that it exercised the current source. Start with stale builds and missing tests. Measure the local workflow before adding CI requirements.

## Why this matters

The December audit found the following on macOS arm64 with Node 24.12 and Rust 1.91.1. Timings are local observations with dependencies installed.

| Finding | Evidence |
|---|---|
| Checks can pass against old code | Without `dist/`, `npm run check` failed to import the SDK. With an old build, a change to canonical IR serialization went undetected across 94 fixtures. A deliberately failing SDK test also passed until recompilation. |
| Tests can be skipped silently | The default ran 12 of 32 root TypeScript test files. No root suite listed 14 files containing 62 cases. A Node name filter matching zero cases still exited successfully. |
| The edit cycle repeats work | `npm test` took 18.6 seconds with a warm engine build. It assembled the SDK package and Companion bundle. Running `check` as well repeated type checks. |
| Rust test execution dominates runtime | The default engine suite took 11 minutes 24 seconds. With test optimization level 1 it took 97 seconds from an empty target and 37 seconds on repeat. Both profiles passed 457 tests with two ignored. |
| Integration tests leave large files behind | One E2E run left 231 temporary directories totaling 1.97 GiB. |

## Implementation plan

### 1. Make each command trustworthy

- [x] Update the [root scripts](../../package.json) so each public suite prepares its own inputs. Compile TypeScript once per run using [the test config](../../tsconfig.tests.json). Keep incremental state alongside emitted files in `dist-tests/` and recover if an output is missing.
- [x] Point [fixture comparison and generation](../../scripts/generate-fixtures.mjs) at the same freshly compiled SDK. Build the native engine, CLI and bundled Companion only for suites that need them. Keep the [packaged documentation identity](../../packages/sdk/src/agent-docs.ts) in sync with the bundle.
- [x] Discover [test files](../../tests/) from source. Fail on unassigned files, missing output or a filter matching zero cases. Move the packed-player case selected by the [native workflow](../../.github/workflows/native-hosts.yml) into a dedicated file.

**First acceptance test** — With dependencies installed and no build outputs, run the fixture check successfully. Then change IR serialization and add a failing SDK test in a disposable checkout. Rerun the public commands without a manual build. Both must fail for the expected reasons.

### 2. Establish three verification levels

These are the available commands and their warm-run targets.

| Command | Coverage | Target |
|---|---|---:|
| `npm run check` | Documentation, SDK and Companion types, canonical fixtures, Rust static checks | Under 5 s |
| `npm test` | SDK, scheduler, Companion, verification helpers, deterministic agent harness tests, native audio smoke and a short live session | Under 15 s |
| `npm run test:full` | Both levels plus Rust, the separate stretch crate and all remaining integration cases, including clips, musical time, transitions and checkpoints | 3–5 min |

Keep focused commands available. Preserve deterministic PCM comparisons, SDK-to-Rust compatibility, cache corruption checks, resource limits and live revision handling. The [audition state regression](../../frictions/2026-12-15-audition-state-exceeds-16-mib.md) explains why a successful offline render still needs a live playback check.

### 3. Remove repeated work and clean up after tests

- [x] Benchmark `CARGO_PROFILE_TEST_OPT_LEVEL=1 npm run test:engine` again before setting the [Cargo test profile](../../engine/Cargo.toml). Compare cold builds, repeat runs and focused edits.
- [x] Reuse the [scratch directory helper](../../verification/support/workspace.mjs). Verify cleanup after both success and failure, leaving user projects, exports and concurrent runs intact.
- [x] Share one validated archive across package tests. Keep clean offline installs, npm lifecycle coverage and project preservation checks. Pass the current run's starter explicitly to the skills check.
- [ ] Replace ordinary prose matching with tests of the advertised actions. Preserve exact commands, safety warnings, required ordering and public API checks.

### 4. Write a short root `AGENTS.md`

See the [contributor guide](../../AGENTS.md) for focused commands and when to expand coverage. Keep the development guide separate from generated instructions for writing music.

| Change | Start with |
|---|---|
| Companion styling or React | Affected Vitest file and type check. Inspect visual changes in the playground. |
| SDK or IR | Relevant SDK tests, fixtures and Rust validation for shared formats |
| Engine or DSP | Affected Rust module and a real audio regression |
| Playback | Scheduler tests and a live session that returns audio frames after an edit |
| Guides or agent instructions | Link checks, runnable examples and deterministic workflow tests |
| Packaging or initialization | Install the archive offline and verify setup, resume and file preservation |

### 5. Add CI after measuring phases 1–4

- [x] Record clean and warm timings, test coverage and leftover disk use. Confirm a newly added test is either run or reported as unassigned. Verify that a misspelled test filter fails.
- [x] Run [checks and default tests on pull requests](../../.github/workflows/verification.yml) and offer a manual full run.
- [ ] Select integration jobs by affected area and schedule the full suite after measuring CI costs.
- [x] Keep installed-package, four-host distribution and browser launch checks available separately for relevant changes and releases. Keep benchmarks, fresh model trials and listening evaluations opt-in.
