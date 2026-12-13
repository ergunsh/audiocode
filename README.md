# AudioCode

Make music with your coding agent. Describe a track, listen in the local
companion and ask for changes. Your agent writes the music in TypeScript.
The native engine renders the score and exports a stereo 24-bit WAV on request.

> Make an eight-bar house groove with a round bass and a glassy melody.
> Give the sections names and open the preview.

Press **Play**. Then try “Keep the bass. Drop the melody an octave in the
second half.” The same preview picks up the revision.

## Try it from source

This is an early source release. The public npm package is pending.
Use Node.js 24+ with npm, Rust with Cargo, and a C++14 compiler. Target
platforms are macOS on Intel or Apple silicon and Linux on x64 or arm64
with glibc 2.35+ and libstdc++6.

```sh
git clone https://github.com/ergunsh/audiocode.git
cd audiocode
npm ci
cargo fetch --locked --manifest-path engine/Cargo.toml
npm run build
node dist/cli.js init ../my-track --json
cd ../my-track
npm run dev
```

Open the new **my-track** folder in your coding agent and paste the request
above. Keep the companion open. It starts with a short example so you can
check playback immediately. The project includes agent guidance and a pinned
local package. Keep its hidden files.

- [Writing music with an agent](consumer/README.md)
- [Choosing a sound](consumer/topics/sound-design.md)
- [Preview and playback](consumer/topics/dev.md)
- [Optional project skill](consumer/skills.md)
- [Stock samples and credits](stock/README.md)
- [Examples](examples/)

## Preview the website

From the repository root after building, add the WebAssembly target.
For local use before the npm release, supply the archive from your own build.

```sh
rustup target add wasm32-unknown-unknown
npm run build:launch
npm pack
AUDIOCODE_PREVIEW_ARCHIVE="$PWD/audiocode-0.1.0.tgz" npm run preview:launch
```

Open the printed loopback address. Play **Blue Hour**, switch to **Add melody**
and open the demo to hear individual parts. **Copy prompt** gives your agent
a complete music request and a one-time skill command. Use it on the same
machine in a new folder. The Terminal option starts an installed Codex CLI
or Claude Code. The first run of `npx skills` may ask to install the skills CLI.
Your own agent handles generation and any model usage.

The private rehearsal uses the local archive only on loopback. The standalone
static output in `web/launch/dist` expects the public npm release.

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
