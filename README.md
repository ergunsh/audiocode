# AudioCode

Make music with your coding agent. Describe a track, listen in the local
companion and ask for changes. Your agent writes the music in TypeScript.
The native engine renders the score and exports a stereo 24-bit WAV on request.

## Start with your agent

Paste this into your coding agent in an empty folder.

```text
If the AudioCode skill is missing, run `npx skills add ergunsh/audiocode`. Read and follow its SKILL.md. Make a late-night house track with warm bass, soft drums and a glassy melody. Open the preview for me.
```

Your agent names the song and creates a folder based on its title.
Press **Play**. Then try “Keep the bass and drums. What else could the
melody play? Give it a little more echo.” In the same preview, try the
agent’s ideas in Canvas. Adjust the controls while the passage loops.
Choose **Save variation** and tell the agent which version to keep.
**History** lets you hear earlier sounds while the project stays open.

The skill stays in this workspace. Run `npx skills update audiocode -p`
to refresh it. New songs use the latest AudioCode release. Each existing
song keeps its own pinned version and bundled guide.

## Terminal setup

[AudioCode 0.1.1](https://www.npmjs.com/package/audiocode/v/0.1.1) is an
early preview. Use Node.js 24+ and npm on macOS (Intel or Apple silicon)
or Linux (x64 or arm64, glibc 2.35+ with libstdc++6). The package includes
the native engine and listening companion.

For manual setup, replace `night-ferry` with an unused folder name
based on your song title.

```sh
npx --yes audiocode@0.1.1 init night-ferry --json
```

Open the song folder in your coding agent and ask for a track.
To hear the starter immediately, run `npm run dev` inside that folder.
For an example with knobs and audio plots, see
[Groove and echo](consumer/recipes/groove-and-echo.ts).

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
node dist/cli.js init ../night-ferry --json
cd ../night-ferry
npm run dev
```

Open the new song folder in your coding agent and describe the music. Keep the companion open. It starts with a short example so you can
check playback immediately. The project includes agent guidance and a pinned
local package. Keep its hidden files.

- [Writing music with an agent](consumer/README.md)
- [Choosing a sound](consumer/topics/sound-design.md)
- [Preview and playback](consumer/topics/dev.md)
- [Optional project skill](consumer/skills.md)
- [Stock samples and credits](stock/README.md)
- [Examples](examples/)

## Preview the website

After building the project, add the WebAssembly target.

```sh
rustup target add wasm32-unknown-unknown
npm run build:launch
npm run preview:launch
```

Open the printed loopback address. Play Night Ferry, Neap Tide or Side
Street. Try a variation in Canvas and listen to individual parts. **Show
score** reveals the selected music’s TypeScript. Download the full mix
as a WAV. **Copy prompt** gives your agent the music request and a workspace
skill install command. **Terminal** uses `npx skills use` to launch a single
session with an installed Codex CLI or Claude Code.
The first run may ask to install the skills CLI. Your own agent handles
generation and model usage.

To try a local build, run `npm pack` and set `AUDIOCODE_PREVIEW_ARCHIVE`
to the absolute tarball path when starting the preview. The override works
on the same machine. Open the preview with `?local=1` to use the archive.
The default copyable prompt always uses the public GitHub skill.

## Development

- `npm test` builds the project and runs the SDK, native audio smoke and
  companion unit tests.
- `npm run check` checks guide links, types, generated fixtures and Rust.
- `npm run test:package` exercises package contents, installed CLI capabilities,
  project initialization and skill management after the build.
- `npm run test:launch` requires the Rust Wasm target, agent-browser and Chromium.
- `npm run test:engine` and `npm run test:e2e` cover additional engine and
  interaction cases. Run `npm run test:compile` before the latter.

Interactive preview has a 16 MiB session-state limit. Large scores may be
refused or encounter playback gaps. Two fast-preview cases differ from
their audio references. Release verification is still in progress.
Use [GitHub Issues](https://github.com/ergunsh/audiocode/issues) to report
problems. Include the OS, Node version and a small example. Omit private
listening links, credentials and any music you cannot share.

## License

[MIT](LICENSE). Third-party licenses are collected in
`dist/THIRD_PARTY_NOTICES.txt` at build time. See the [sample credits](stock/README.md)
for the CC0 recordings and the [stretch adapter](engine/crates/stretch/README.md)
for Signalsmith acknowledgements.
