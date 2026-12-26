# Contributing to AudioCode

Use Node 24+, npm, Rust and a C++14 compiler. Install dependencies with
`npm ci` and `cargo fetch --locked --manifest-path engine/Cargo.toml`.
To work on the opt-in [Blood engine](engine/blood/README.md), install Blood
0.0.23 and set `AUDIOCODE_BACKEND=blood`. Keep Rust available for comparisons.
The commands below prepare their own inputs. No prior SDK build is needed.

| Change | Start here |
| --- | --- |
| Companion | `npm run test:companion -- <file>` and `npm run check:companion`. Review visual changes in `npm run playground`. |
| SDK or IR | `npm run test:sdk` and `npm run check:fixtures`. Check shared formats against Rust with `npm run test:engine`. |
| Engine or DSP | `npm run test:engine -- <module>` and `npm run test:smoke`. Check custom processors with `npm run test:dsp`. |
| Blood engine | `npm run test:engine:blood` and `npm run test:smoke -- --blood`. Run `npm run test:parity -- --full` against Rust before benchmarking. |
| Playback | `npm run test:scheduler` and `npm run test:smoke`. The latter checks real audio before and after a save. Use `npm run test:e2e` for the server and packaged player. |
| Guides and agent instructions | `npm run check:docs` and `npm run test:agent-evals`. Check installed guidance with `npm run test:package`. |
| Packaging and setup | `npm run test:package` exercises offline installs, resume, file preservation and skill management. |
| Verification scripts | `node verification/check-commands.mjs` exercises cold builds, stale inputs, missing outputs and failures in a disposable copy. |

For a single root suite, run `npm run test:focus -- tests/dev.test.ts -t "Interactive counts live delay"`.
Omit `-t` for the whole file. Register new TypeScript test files in
[scripts/test-suites.mjs](scripts/test-suites.mjs). Discovery reports any omissions.

Run `npm run check` for static checks and `npm test` for the usual regression suite.
Use `npm run test:full` for changes spanning multiple components, including
native and offline audio parity. Package, browser, custom DSP, multi-host and
fresh model evaluations are separate. See [README.md](README.md) for prerequisites.

Keep music authoring instructions in `consumer/`. Edit those sources and rebuild
the SDK when testing installed guides. Generated `dist/` and `dist-tests/` files
are local outputs.

To resume guidance improvements, start with the [local handoff](docs/frictions/guidance-improvements.md).
It identifies the separate guidance and evaluation stashes and the open audio access issue.
