# AudioCode product debt audit

15 December 2026 · AudioCode 0.1.3 · Local working tree including the effect fix in `e4bbb57` and ongoing Companion changes

## Recommendation

**Keep two ways to produce audio.** Give the listener one Play button in Companion and give the agent one offline renderer for the authored score. Remove the playback mode picker once scores that exceed live limits have a way to be heard.

The [public product description](https://github.com/ergunsh/audiocode#readme) and [installed guide](../../consumer/README.md) describe a loop of writing music, hearing a draft, revising it by ear and exporting on request. I used that loop as the test for what earns its maintenance cost. Agent diagnostics and comparisons count when they help someone make or verify a musical change.

The largest cleanup is the persistence and playback logic that supports Fast and Exact sessions. The most urgent defects are a false live memory rejection and CLI requests that succeed with the wrong settings. An independent Canvas cleanup saved about 29 KB of compressed JavaScript in a temporary build.

| What the user wants | Owner | What it must do |
|---|---|---|
| Hear and change a song | Interactive session in Companion | Start promptly, seek, loop, compare takes, change Canvas controls and mix, survive a bad save. Report when playback is approximate or unavailable. |
| Produce or check the authored audio | Offline renderer | Render the full master by default. Support a bounded passage or named target for comparison, optional measurements and captures, deterministic audio, correct tails, and export ceiling enforcement. The generated export command writes a 24-bit WAV. |

These are different jobs. A prepared score, a buffer size, an output encoding and a measurement request are settings or inputs to those jobs. A listener should never have to choose the underlying algorithm to hear their song.

## What exists today

| Path | Actual behavior | Decision |
|---|---|---|
| Interactive | Opens a retained session, requests up to 75 ms initially and 100 ms thereafter, and restarts state with up to 250 ms of warmup on a distant seek. Supports live revisions and temporary mix changes. | Keep as Companion's only live path. |
| Fast | Uses the retained audio chain with larger requests, persisted session checkpoints and reuse of audio from before faders. It can handle some scores Interactive rejects. It lacks Interactive mix and revision support. | Retire the separate path after adding offline listening recovery. Keep the shared audio processing. |
| Exact in Companion | Uses a native session for eligible scores. Authored bus or master processing disqualifies that session. The server can then render an offline excerpt with preview measurements, float WAV and truncated tails. | Retire the native Exact session. Reuse offline rendering for an explicit, read-only listen or comparison. |
| Offline render | One renderer handles preview, analysis, inspection and export requests. Export has additional delivery rules. | Keep. Simplify the request vocabulary and cache identity. |
| Responsive / Stable | Schedule 150 or 350 ms of Interactive audio ahead. The larger buffer tolerates stalls at the cost of slower edits. | Keep the buffering policies. They require no additional renderer. |

Evidence comes from the [picker](../../packages/companion/src/features/transport/TransportControls.tsx#L42), [controller](../../packages/companion/src/transport/controller.ts#L46), [scheduler](../../packages/companion/src/transport/scheduler.js#L23), [native opening rules](../../engine/src/dev_session.rs#L526), [packet sizing](../../engine/src/dev_session.rs#L1218), [seek logic](../../engine/src/dev_session.rs#L2101), [server fallback](../../packages/sdk/src/dev/server.ts#L1387) and [installed playback guide](../../consumer/topics/dev.md#L80).

## Fix before removing playback paths

### 1. Preserve a way to hear scores that exceed live limits

I rendered a two-second kick arrangement at 48 kHz with a compressor on the master. With 2 ms of lookahead, Fast and Interactive both delivered the same first 3,600 frames as the offline render. With **60 ms**, offline rendering and Fast still worked. Interactive refused to open because its [algorithmic lead is capped at 50 ms](../../engine/src/dev_session.rs#L1129). Native Exact refused the authored processing in both cases. The [server tests](../../tests/dev.test.ts#L763) separately verified offline fallback for unsupported Exact sessions and oversized session state.

**Recommended recovery** — Offer “Listen to rendered audio” when a valid revision exceeds a known live limit. Render the authored master or a requested range through the existing offline path. Identify the revision, show that live controls are unavailable and allow a retry after the next save. Do not silently drop effects, substitute a different mix, publish a final export or conceal unrelated errors. Preserve the last playable take when a new one fails. A full export should remain an explicit action.

### 2. Finish separating live memory from serialized checkpoint size

The local [delay and reverb regression](../../tests/dev.test.ts#L667) passed. There is a second case. [Interactive graph and arrangement sessions](../../engine/src/dev_session.rs#L1057) use prepared state bounds. Standalone playable layers still go through [checkpoint accounting](../../engine/src/render/engine.rs#L3462), even though Interactive skips complete session checkpoints. The [layer](../../engine/src/render/engine.rs#L2642) and [synth](../../engine/src/instrument/voice.rs#L1411) already have different calculations for the two representations.

| Synthetic stress test at 48 kHz | Standalone layers | Same layers in one section |
|---|---:|---:|
| 1,000 layers | 7,766,288 bytes, opened | 6,286,288 bytes, opened |
| 2,200 layers | **17,011,088 bytes, refused** | **13,755,088 bytes, opened** |

The table reports admission bounds. I did not sample process memory. To reproduce, use the four-oscillator, one-voice synth from the [dense arrangement test](../../tests/dev.test.ts#L705), one `x ~ ~ ~` pattern per layer, unique `part-<index>` IDs and −80 dB layer gain. Compare `standalone(layers)` with one four-beat section routed directly to the main bus at 120 BPM. Call `prepareProject` and `NativeDevSession.open(prepared, 48000, "interactive")` for each.

Give playable sessions a prepared-state calculation. Audit the earlier [voice reservation](../../engine/src/render/engine.rs#L3639) too. Keep real limits for memory, pending audio, preparation and latency. Test a genuine over-limit case alongside the false rejection.

### 3. Keep the distinction between what people hear and what they export

On the [square-wave limiter fixture](../../tests/dev.test.ts#L1755), I compared the complete float PCM from frame zero at 44.1, 48 and 96 kHz with equal lengths and truncated tails. Fast and Interactive matched each other byte for byte at each rate. Both differed from the offline export. At 48 kHz the SHA-256 prefixes of the WAV payloads were `d5f10f1df94a` for both sessions and `c1c21756209c` offline.

The [offline limiter](../../engine/src/dsp/limiter.rs#L77) applies a correction over the complete result. The [retained chain](../../engine/src/dsp/audition_chain.rs#L160) uses a streaming envelope. In the [Rust comparison](../../engine/src/dsp/limiter.rs#L2471) with a −6 dBTP ceiling, the stress signal reached −5.384347 dBTP using the audition algorithm and −6.000009 dBTP offline. Retiring Fast alone leaves this difference in Interactive. Keep an accurate offline listening option and explain the difference near export. The README's warning about two preview cases does not name fixtures, so I cannot tie that warning conclusively to these results.

### 4. Stop accepting requests the CLI cannot honor

On a 100 ms sine fixture, `--stem bass`, `--state-accuracy approximate`, `--sample-rate nope` and `--sample-rate 0` each returned the default master render hash. Repeating `--intent preview --intent export` returned a basic preview. The [argument parser](../../packages/sdk/src/cli.ts#L18) accepts arbitrary keys, [render options](../../packages/sdk/src/cli.ts#L45) drop falsy rates, and [render dispatch](../../packages/sdk/src/cli.ts#L151) lacks the checks used by neighboring commands.

Validate options, argument counts, duplicates and supported rates before loading the score. Give callers a structured failure and test that no file is rendered. The [sample registry](../../packages/sdk/src/registry.ts#L24) also accepts `characterize` without doing anything. Deprecate the option and point callers to measurements. Update [limitations](../../consumer/topics/limitations.md) and [capability checks](../../scripts/verify-agent-capabilities.mjs#L67) together.

## What the two-path design can retire

| Candidate | Evidence and scope | Keep or migrate first |
|---|---|---|
| Mode switching and redundant defaults | The [server](../../packages/sdk/src/dev/server.ts#L403) advertises Exact, the [native bridge](../../packages/sdk/src/dev/native-session.ts#L269) defaults to Exact, and the [production controller](../../packages/companion/src/transport/controller.ts#L47) overrides both with Interactive. The browser independently hardcodes profile strings. The scheduler writes `activeAccuracy` without reading it. | Remove the selector and active/requested mode changes. Keep revision, take, mix generation, epoch and protocol validation. Update the [handwritten declarations](../../packages/companion/src/transport/scheduler.d.ts), [state validator](../../packages/companion/src/data/contract.ts#L22) and web adapter together. Reject incompatible clients explicitly. |
| Noninteractive session persistence | [Root pre-fader reuse](../../engine/src/dev_session.rs#L376) excludes Interactive. [Disjoint branch reuse](../../engine/src/dev_session.rs#L437) only runs for Fast. [Complete session snapshots](../../engine/src/dev_session.rs#L1820) support restart and historical seeks. The contiguous dependency and snapshot methods at lines 1274–2100 span 827 lines before related protocol, DSP and tests. | Remove their writers, restore logic, [dependency cache guard](../../engine/src/artifact/cache.rs#L1018), and [server aggregation](../../packages/sdk/src/dev/server.ts#L636) when both retired modes have no callers. Keep [cleanup recognition](../../engine/src/artifact/cache/storage.rs#L97) for old objects. This is a scope estimate, not a deletion count. |
| Second browser scheduling strategy | The [scheduler](../../packages/companion/src/transport/scheduler.js#L8) also maintains a six-second ahead queue and [switches scheduling rules](../../packages/companion/src/transport/scheduler.js#L993). The [server](../../packages/sdk/src/dev/server.ts#L1262) separately handles large requests and excerpt reuse. | Use the live scheduler for Interactive. Play a finished offline artifact through a simple read-only player. Retain cancellation, gap handling, loop boundaries and stale-response tests. |
| Duplicate offline invocation and planning | [render](../../packages/sdk/src/runtime.ts#L571) and [renderPrepared](../../packages/sdk/src/runtime.ts#L698) both invoke the native renderer and decode analysis tables. [devRenderPlan](../../packages/sdk/src/runtime.ts#L614) has no repo callers. [prepareProject](../../packages/sdk/src/runtime.ts#L668) already uses combined native preparation. | Use one prepared render implementation with optional cancellation. Delete the unused helper. Keep the public estimate API. Share the duplicated target, seed, range, latency and tail rules in [estimate](../../engine/src/render/engine.rs#L9110) and [render](../../engine/src/render/engine.rs#L9430) while preserving read-only estimation. |

**Do not delete the whole audition or checkpoint subsystem.** Interactive still needs retained chains, route state, source mixing and [live revision migration](../../engine/src/dev_revision.rs#L236). Offline rendering also uses [AuthoredRoutePlan](../../engine/src/render/engine.rs#L6075) and [offline checkpoints](../../engine/src/render/engine.rs#L9549) for exact partial requests. Port the audio assertions in [transition tests](../../tests/section-transitions.test.ts#L94) and [voice tests](../../tests/voice-expression.test.ts#L142) before dropping session restart assertions.

## Simplify offline choices without losing audio features

I held the score, 48 kHz rate, seed, float WAV encoding and truncated tail fixed for the 2 ms compressor fixture. The five first requests all missed the target cache. All five produced the same native PCM hash prefix `eacf8f28ec32` and WAV hash prefix `57ef52f2261c`. Repeating analysis hit the cache.

| Intent | Global quality | Measurements | Captured taps | Render hash prefix |
|---|---|---|---:|---|
| preview | preview | Basic | 0 | `969bbd4cc198` |
| preview | final | Basic | 0 | `ae6321805b44` |
| analysis | preview | Full | 4 | `18f114b16d76` |
| inspection | preview | Full | 4 | `e03b4a77239b` |
| export | final | Full | 0 | `92def4ec7c66` |

1. **Alias inspection to analysis for new requests.** Both select the [same captures](../../engine/src/analysis/tap.rs#L140). Continue reading previous manifests and honoring existing render hashes.
2. **Derive or deprecate global quality.** It affects [request identity](../../engine/src/render/engine.rs#L7223), [export validation](../../engine/src/render/request.rs#L33), manifests and an [estimate multiplier](../../engine/src/render/engine.rs#L2172). I found no global quality switch in audio processing. The separate [clip stretch setting](../../engine/src/audio/clip_adaptation.rs#L175) changes the algorithm and must stay.
3. **Keep delivery rules and measurement detail explicit.** A 220 Hz sine with a −10 dBTP constraint warned in preview, analysis and inspection, then failed export as required by [ceiling enforcement](../../engine/src/render/engine.rs#L2212). Keep separate manifests for different contracts. Consider sharing verified PCM only after measuring the benefit and proving parity for routed taps, nonlinear processing, encoding, ranges and tails. A single fixture cannot prove universal equivalence.
4. **Preserve passage and bus renders.** [Generated projects](../../packages/sdk/src/project-init.ts#L74) run [passage comparisons](../../consumer/recipes/passage.mjs#L85) through offline rendering. [Listening analysis](../../consumer/recipes/listening.mjs#L74) uses contributors. [Launch demos](../../web/launch/showcase.mjs#L278) render named groups. These features do not require a separate live mode. Consider separating full measurements from strict delivery checks so an over-ceiling passage can still be diagnosed.

## Other debt uncovered

### High confidence

**Test discovery misses the main workflow.** Of 32 root TypeScript test files, 14 appear in neither the [npm test lists](../../package.json#L40) nor the [host workflow](../../.github/workflows/native-hosts.yml). I ran all 62 tests in those files successfully. They cover all five `companion-*` files, dev attachment, native preparation, workspaces, harmony rendering, three section-transition files, stochastic controls and voice expression. The default `npm test` also skips the separately scripted dev server and scheduler suites. Use automatic discovery or fail CI on unassigned files. Give live playback and offline parity a regular test run. Keep expensive packaging and benchmark checks separate.

**There are two local server lifecycles.** The [CLI](../../packages/sdk/src/dev/instance.ts#L146) starts a workspace server even for one song. It [embeds the project](../../packages/sdk/src/dev/workspace-server.ts#L106). I found calls to the [standalone server](../../packages/sdk/src/dev/server.ts#L325) only in tests and their [helper](../../tests/support/dev-server.mjs). That path owns a second bootstrap, client identity, different excerpt budgets, browser launch and the [browser's 404 fallback](../../packages/companion/src/transport/controller.ts#L100). Move integration tests to the workspace entry point, then retire the standalone wrapper and fallback. Keep the shared project handler, workspace ownership, authenticated attachment, per-listener isolation and cancellation.

**Historical score migration ships without a product caller.** The 526-line [migrateIr function](../../packages/sdk/src/ir.ts#L1276) has only test callers. It is absent from the [public SDK](../../packages/sdk/src/index.ts), and [native validation](../../engine/src/ir/validate.rs#L29) requires schema 2.28. Move the converter to verification if historical fixtures are valuable. Preserve version checks and pinned projects. The [live voice migration code](../../engine/src/render/migration.rs) serves a different purpose and must stay.

**Canvas has a removable binding layer.** [ControlView](../../packages/companion/src/features/canvas/Controls.tsx#L195) creates and validates a one-element JSON tree to read a known list of keys, then switches on the original control type. [SDK validation](../../packages/sdk/src/dev/canvas.ts#L12) and [browser validation](../../packages/companion/src/data/contract.ts#L35) already check the incoming data. In an in-memory Vite build I projected the keys directly with `Object.fromEntries(keysFor(control).map(key => [key, values[key]]))`. The Canvas chunk went from 176,418 to 72,504 characters. Total gzipped JavaScript fell from 216,858 to 187,624 bytes. All **46 Canvas tests** passed with that substitution. Remove `@json-render/core` after checking every control type and updating notices. Keep the pad interaction implementation and boundary validators.

**The sidebar tracks visibility twice.** The 726-line [generic sidebar](../../packages/companion/src/components/ui/sidebar.tsx#L56) intercepts Cmd/Ctrl+B to change its own state. The [actual project tree](../../packages/companion/src/features/workspace/ProjectSidebar.tsx#L38) uses `collapsible="none"` and [App](../../packages/companion/src/app/App.tsx#L102) uses a persisted preference instead. Bind the shortcut to that preference or stop intercepting it. Replace unused variants with the four pieces in use. Retain the accessible tree, keyboard navigation, resizing and mobile layout.

**The package includes files its server cannot serve.** A local single-host `npm pack --dry-run --ignore-scripts --json --offline` listed two browser source maps totaling 3,363,228 unpacked bytes. [Vite produces them](../../packages/companion/vite.config.ts), but [the route](../../packages/sdk/src/dev/server.ts#L1578) excludes maps. Keep them in development builds. A lower priority duplication is that 40 files under `consumer/` matched `dist/agent-docs/` byte for byte. The [package check](../../scripts/check-package.mjs#L61) expects the former and [the CLI](../../packages/sdk/src/agent-docs.ts#L25) reads the latter. Preserve documented paths and generated additions when consolidating.

**Small cleanup candidates.** I found no callers of [defaultTempo](../../packages/sdk/src/ir.ts#L1803), [assertDuration](../../packages/sdk/src/units.ts#L154) or [beatRational](../../packages/sdk/src/notes.ts#L55). Keep `beatRationalFrom`, which is used. Optional TypeScript unused checks reported 12 SDK and four Companion diagnostics. Most were unused imports, plus stale sidebar constants and an unused transport parameter. Separate [experimental limiter algorithms](../../engine/src/dsp/limiter.rs#L687) from production DSP for readability. They are already test-only, so moving them will not reduce runtime work.

### Decisions that need usage evidence

* **Standalone browser studio at `/play/`.** The [launch build](../../web/launch/build.mjs#L23) still copies a TypeScript compiler, Wasm engine, example UI and [independent transport](../../web/src/transport.ts#L23). The [launch tests](../../web/test.mjs#L501) explicitly verify that the landing player runs without the engine and that the separate URL still works. Check shared links and traffic before deciding whether to maintain this demo. If retained, make it an optional build and give it a playback interface without a no-op mode selector. If retired, redirect old links and move the [license and notices](../../web/launch/index.html#L156) first. Preserve native parity fixtures.
* **Specialist analysis queries.** I found recipe use of contributors, measurements and estimates. I found no direct calls to spectral overlap, occupancy, dynamics, transients or phase correlation in the shipped recipes. They are [public, documented APIs](../../consumer/topics/execution.md#L39). Keep them available to existing callers and out of the default authoring path. Missing in-repo examples do not establish that nobody uses them.
* **CompiledProject.** [compile](../../packages/sdk/src/runtime.ts#L463) validates and wraps a project, but [render and estimate](../../packages/sdk/src/runtime.ts#L571) unwrap it and materialize the score again. Clarify its semantics. Only add reuse if profiling justifies it and source assets and lockfile changes invalidate it correctly.

## Suggested order of work

1. Add the missing tests to routine discovery. Reproduce the 60 ms route and standalone state regression. Reject invalid CLI requests. These changes can ship independently.
2. Provide offline listening recovery and fix live state accounting. Test failed saves, retry, listener isolation, temporary mixes, and audible access to a score that exceeds live limits.
3. Remove the picker. Move coverage to Interactive and offline rendering, then remove Fast and native Exact session logic together with the obsolete protocol fields. Update [playback docs](../../consumer/topics/dev.md), version the affected protocols and preserve old cache cleanup.
4. Consolidate offline options through compatible aliases. Verify old manifests, generated scripts, [declaration checks](../../scripts/build-agent-docs.mjs) and pinned project behavior. Benchmark before changing PCM storage.
5. Land the smaller SDK, UI, server and packaging cleanups separately. Decide the browser studio's future independently.

## Verification and limits

I reviewed the local Rust engine, TypeScript SDK and CLI, Companion, public and installed guidance, website, examples, build tools, package contents, test scripts and workflow. I checked the public README against the checkout. The checkout changed during the audit. The live effect changes I tested were committed as `e4bbb57` during that work. All experiments used temporary fixtures or in-memory transforms. No production files were changed for this audit.

| Checks run locally | Result |
|---|---|
| Release engine build and TypeScript test compilation | Passed |
| [dev.test.ts](../../tests/dev.test.ts), including the packaged player | 63 passed across separate runs |
| [Player scheduling](../../tests/dev-player.test.ts) and [clip adaptation](../../tests/clip-adaptation.test.ts) | 82 passed |
| 14 omitted root test files | 62 passed |
| [Selected offline tests](../../tests/e2e.test.ts) for measurements, caching, checkpoints, ranges and ceilings | 10 passed |
| [Rust limiter tests](../../engine/src/dsp/limiter.rs#L550) | 13 passed, two long-running experiments marked ignored |
| Full Companion suite including the playground | 148 passed with two workers. An earlier run timed out opening Canvas, then the App suite passed alone. Two playground assertions failed while that catalog was changing. The updated tests passed in the final run. |
| Separate in-memory Canvas substitution | 46 passed. This reruns existing cases and adds no new coverage. |

This is a repository and behavior audit. No usage telemetry, external caller inventory, human listening study, full release matrix or published-site traffic data was available. Treat removal of user-facing behavior and public SDK options as a migration. The offline listening fallback and order of work are recommendations.
