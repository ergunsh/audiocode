# AudioCode

Make music with your coding agent. Describe a track, listen in the local
companion and ask for changes. Your agent writes the music in TypeScript.
The native engine renders the score and exports a stereo 24-bit WAV on request.

[Try Canvas](https://audiocode.dev/#listen) · [Read the docs](https://audiocode.dev/docs/)

## Try the Rust experiment

An agent can write a stereo processor in Rust and
connect its parameters to knobs or a custom Canvas panel. AudioCode compiles
the processor to WebAssembly and runs it inside the native engine. The
extension point is a bus or master effect. The score still defines each
instrument in TypeScript.

Build AudioCode from source with the [commands below](#build-from-source).
The npm release and the standard agent setup use AudioCode 0.1.3, which
doesn't include this experiment.

From the built checkout, run one example and press **Play**.

```sh
node dist/cli.js dev examples/glasshouse/song.ts
```

Drag across the strings to change the pitch and up to lengthen the ring.
For two independent tape decks, try
`node dist/cli.js dev examples/double-take/song.ts` instead.

The examples include compiled processors. To write a new one, run
`rustup target add wasm32-unknown-unknown` and follow the
[Rust and Canvas guide](consumer/topics/dsp.md). Agents can read the same
guide with `node dist/cli.js docs dsp --json`.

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

[AudioCode 0.1.3](https://www.npmjs.com/package/audiocode/v/0.1.3) is an
early preview. Use Node.js 24+ and npm on macOS (Intel or Apple silicon)
or Linux (x64 or arm64, glibc 2.35+ with libstdc++6). The package includes
the native engine and listening companion.

For manual setup, replace `night-ferry` with an unused folder name
based on your song title.

```sh
npx --yes audiocode@0.1.3 init night-ferry --json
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

Use Node.js 24+ with npm, Rust with Cargo, and a C++14 compiler. Target
platforms are macOS on Intel or Apple silicon and Linux on x64 or arm64
with glibc 2.35+ and libstdc++6.

```sh
git clone https://github.com/ergunsh/audiocode.git
cd audiocode
npm ci
cargo fetch --locked --manifest-path engine/Cargo.toml
npm run build
```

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

After building the project, install FFmpeg with libmp3lame and add the WebAssembly target.

```sh
rustup target add wasm32-unknown-unknown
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
- `npm test` builds the project and runs the SDK, native audio smoke and
  companion unit tests.
- `npm run check` checks guide links, types, generated fixtures and Rust.
- `npm run test:package` exercises package contents, installed CLI capabilities,
  project initialization and skill management after the build.
- `npm run eval:agents -- list` shows the [agent guidance scenarios](verification/agent-evals/README.md).
  Compare fresh runs against a frozen package and review the listening results.
- `npm run test:dsp` checks processor builds, native audio and both Canvas
  examples. It requires the Rust Wasm target, agent-browser and Chromium.
- `npm run test:launch` requires the Rust Wasm target, agent-browser and Chromium.
- `npm run test:engine` and `npm run test:e2e` cover additional engine and
  interaction cases. Run `npm run test:compile` before the latter.

Interactive preview has a 16 MiB session-state limit. Large scores may be
refused or encounter playback gaps. Two fast-preview cases differ from
their audio references. Release verification is still in progress.
Use [GitHub Issues](https://github.com/ergunsh/audiocode/issues) to report
problems. Include the OS, Node version and a small example. Omit private
listening links, credentials and any music you cannot share.

## Security

[Report a vulnerability privately](https://github.com/ergunsh/audiocode/security/advisories/new).
Keep local preview links and the contents of `.audio` private.

## License

[MIT](LICENSE). Third-party licenses are collected in
`dist/THIRD_PARTY_NOTICES.txt` at build time. See the [sample credits](stock/README.md)
for the CC0 recordings and the [stretch adapter](engine/crates/stretch/README.md)
for Signalsmith acknowledgements.

For AudioCode 0.1.0 through 0.1.2, see the
[corrected third-party notices](https://audiocode.dev/THIRD_PARTY_NOTICES-0.1.0-0.1.2.txt).
