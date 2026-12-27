# AudioCode

Make music with your coding agent. Describe a track, listen in the local
companion and ask for changes. Your agent writes the music in TypeScript.
The native engine renders the score and exports a stereo 24-bit WAV on request.

[Try Canvas](https://audiocode.dev/#listen) · [Read the docs](https://audiocode.dev/docs/)

## Start with your agent

**Only run projects you trust.** Building, previewing or rendering a local
score runs its TypeScript and imports with your account’s permissions.

Paste this into your coding agent in an empty folder.

```text
Make me a late-night house track with warm bass, soft drums and a glassy melody. Use the AudioCode skill and follow its SKILL.md. Install it with `npx skills add ergunsh/audiocode` if needed.
```

Your agent names the song and creates a folder based on its title.
Press **Play** to hear the first two to four bars while your agent builds
the rest of the track in the same tab. Expand **Working** to see what’s
changing. **Updated** means the next take is playable. **Ready** invites
your feedback.

Try “Keep the bass and drums. What else could the
melody play? Give it a little more echo.” In the same preview, try the
agent’s ideas in Canvas. Adjust the controls while the passage loops.
Choose **Save variation** and tell the agent which version to keep.
**History** lets you hear earlier sounds while the project stays open.

The skill stays in this workspace. Run `npx skills update audiocode -p`
to refresh it. New songs use the latest AudioCode release. Each existing
song keeps its own pinned version and bundled guide.

## Start a project

[AudioCode on npm](https://www.npmjs.com/package/audiocode) is an
early preview. Use Node.js 24+ and npm on macOS (Intel or Apple silicon)
or Linux (x64 or arm64, glibc 2.35+ with libstdc++6). The package includes
the listening companion and both native engines. Blood is the default.
Set `AUDIOCODE_BACKEND=rust` before starting the CLI to use Rust.

For manual setup, replace `night-ferry` with an unused folder name
based on your song title.

```sh
npx --yes audiocode@latest init night-ferry --json
cd night-ferry
npm run dev
```

Press **Play** to hear the starter. Open the song folder in your coding agent
and ask for a track. Keep the same preview open as you listen and revise.
For an example with knobs and audio plots, see
[Groove and echo](consumer/recipes/groove-and-echo.ts).

## Project storage

Run these commands from your song folder.

```sh
npx --no-install audiocode cache
npx --no-install audiocode cache clean --dry-run
npx --no-install audiocode cache clean
```

Add `--json` for byte counts. Cleanup removes recognized, idle objects in
`.audio/cache`. It keeps your score, samples, saved variations and exported
WAVs. The next render can take longer. Re-render before querying a removed
analysis result.

AudioCode keeps up to **512 MiB** of reusable target renders per project by
default. Set `AUDIOCODE_RENDER_CACHE_MIB` to a whole number of MiB to change
that budget, or `0` to stop keeping them. Busy entries can put the cache over
budget until another render. Other derived data and your exported files are
separate. Keep an eye on `.audio/renders` if you export many versions.

## Build from source

Use Node.js 24+, npm, a C++14 compiler and [Blood 0.0.23](engine/blood/README.md).
Blood is the default for rendering, analysis, playback and the web studio.
The npm package includes prebuilt Blood and Rust engines for macOS and Linux
on x64 and arm64. Linux requires glibc 2.35+ and libstdc++6.
On Intel Macs, use the prebuilt package or build Rust locally. The Blood
compiler for macOS runs on Apple silicon and can cross-compile for Intel.

```sh
git clone https://github.com/ergunsh/audiocode.git
cd audiocode
npm ci
npm run build
node dist/cli.js render master examples/v0.2-tune.ts --json
```

To build the Rust alternative, install Rust with Cargo and run the following
from the checkout. Packaging both engines requires the locked dependencies.

```sh
cargo fetch --locked --manifest-path engine/Cargo.toml
export AUDIOCODE_BACKEND=rust
npm run build
```

With the published package, just set `AUDIOCODE_BACKEND=rust` before running
the CLI or SDK. Restart the companion after switching. Unset the variable to
return to Blood. The two backends maintain separate caches. An explicit
`AUDIOCODE_ENGINE` executable path takes precedence.

To start a new song with this local build, continue from the checkout.

```sh
node dist/cli.js init ../night-ferry --json
cd ../night-ferry
npm run dev
```

Open the new song folder in your coding agent and describe the music. Keep the companion open. It starts with a short example so you can
check playback immediately. The project includes agent guidance and a pinned
local package. Keep its hidden files.

- [Writing music with an agent](consumer/README.md)
- [Designing a sound](consumer/topics/sound-design.md)
- [Preview and playback](consumer/topics/dev.md)
- [Optional project skill](consumer/skills.md)
- [Stock samples and credits](stock/README.md)
- [Examples](examples/)

While the first sketch loops, try shaping the sound that defines it.
Search for ingredients with `npx --no-install audiocode samples stock kick attack`.
See how to [layer a kick](consumer/recipes/hammer.ts) or
[shape a pitched tail](consumer/recipes/rivet.ts). Compare the same bars
before extending the arrangement.

## Preview the website

After building the project, install FFmpeg with libmp3lame. Blood needs
Clang with WebAssembly support and LLVM’s `wasm-ld` on PATH. Set `BLOOD_CC`
and `AUDIOCODE_WASM_LD` to their paths if needed. For a Rust build, run
`rustup target add wasm32-unknown-unknown` instead.

```sh
npm run build:launch
npm run preview:launch
```

Open the printed loopback address. **Docs** opens the guides, recipes and
searchable TypeScript reference. Each page has a Markdown version.

In the Surge demo, switch between Tunnel, Steel and Surge while the
eight-bar Canvas loop plays. Adjust Grit, Rumble, Pulse and Hats.
**Show score** reflects the current balance. **Loop WAV** downloads
the selected pattern at its starting balance.

Use the track picker to try Side Street, [Dokuz Adım](https://audiocode.dev/?track=dokuz-adim#listen),
Night Ferry and Neap Tide. In Dokuz Adım, let the clarinet and trumpet
trade lines, then drag the pad to move them closer or farther away.
Share the URL to open Canvas on the selected track.

Browse or pause the five music ideas. **Copy prompt** copies the visible
request and the workspace skill install command. **Terminal** uses
`npx skills use` to launch a single
session with an installed Codex CLI or Claude Code.
The first run may ask to install the skills CLI. Your own agent handles
generation and model usage.

To try a local build, run `npm pack` and set `AUDIOCODE_PREVIEW_ARCHIVE`
to the absolute tarball path when starting the preview. The override works
on the same machine. Open the preview with `?local=1` to use the archive.
The default copyable prompt always uses the public GitHub skill.

## Development

- `npm run playground` opens the internal [Companion playground](http://127.0.0.1:5173/playground.html).
  Try each Canvas element or browse [sample layouts](http://127.0.0.1:5173/playground.html#layouts)
  with silent sample data, edit the JSON, and copy review notes saved in your
  browser. No song or native engine is required.
- `npm run check` verifies guides, SDK and Companion types, canonical fixtures
  and the selected engine. No prior build is required.
- `npm test` runs SDK, scheduler, Companion, verification helper and agent
  harness tests, renders native audio and checks live playback through edits.
- `npm run test:focus -- tests/dev-player.test.ts` runs a single test file.
  Add `-t "seek"` to filter by name. An empty match fails the command.
- `npm run test:full` includes both verification levels, all root integration
  tests and Blood unit tests. Use `AUDIOCODE_BACKEND=rust npm run test:full`
  to exercise both Rust crates. See [the contributor guide](AGENTS.md).
- `npm run test:package` exercises package contents, installed CLI capabilities,
  project initialization and skill management from one freshly built archive.
- `npm run test:parity -- --full` compares both engines against the same
  fixtures, including PCM, WAV, measurements, cache behavior and live packets.
- `npm run bench:blood` compares [Rust and Blood render performance](benchmarks/blood/README.md)
  from CLI startup to completed audio. Use `-- --suite live` for interactive
  edits, `-- --suite web` for the browser, or `-- --suite pipeline` for
  native stage timings.
- After `npm run build`, run `node benchmarks/dev-loop/listen.mjs 5` to time
  five two-bar sketches in a disposable offline project. It measures setup,
  save to first live audio and a separate four-second stereo WAV audition.
  Add `--separate` to compare separate check, build and audition scripts.
  Timings exclude writing the music, browser startup and device playback.
- After `npm run build`, run `node benchmarks/dev-loop/audition.mjs 5`
  to time fresh and cached takes, edits, matched comparisons and inspection
  through npm. Append a local reference file to time that comparison too.
- `npm run eval:agents -- list` shows the [agent guidance scenarios](verification/agent-evals/README.md).
  Compare fresh runs against a frozen package and review the listening results.
- `npm run test:dsp` checks processor builds, native audio and both Canvas
  examples. It requires the selected Wasm toolchain, agent-browser and Chromium.
- `npm run test:launch` requires the selected Wasm toolchain, agent-browser and Chromium.
- `npm run test:engine` and `npm run test:e2e` cover additional engine and
  interaction cases independently. Both prepare their own inputs.

Interactive playback prepares effect lookahead before playing. Responsive
starts with a 150 ms buffer target and can grow to 350 ms for long processing
paths or slow audio delivery. **Playback options** shows the target and
processing lead. Larger buffers can delay live changes.

If a take needs more memory than the player can reserve, Companion shows
which take is selected. Edit the score or free memory and choose
**Retry live playback**.

Live limiting and seeks can sound different from the finished render.
Only an explicit export writes the final WAV.
Release verification is still in progress.
Use [GitHub Issues](https://github.com/ergunsh/audiocode/issues) to report
problems. Include the OS, Node version and a small example. Omit private
listening links, credentials and any music you cannot share.

## Security

[Report a vulnerability privately](https://github.com/ergunsh/audiocode/security/advisories/new).
Keep local preview links and the contents of `.audio` private.

## License

[MIT](LICENSE). Third-party licenses are collected in
`dist/THIRD_PARTY_NOTICES.txt` at build time. See the [sample credits](stock/README.md)
for the CC0 recordings and the [stretch adapter](engine/native/stretch/README.md)
for Signalsmith acknowledgements.

For AudioCode 0.1.0 through 0.1.2, see the
[corrected third-party notices](https://audiocode.dev/THIRD_PARTY_NOTICES-0.1.0-0.1.2.txt).
