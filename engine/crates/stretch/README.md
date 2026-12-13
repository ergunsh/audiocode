# Finite stretch adapter

This internal adapter is linked through PR-10 native clip preparation. Kernel measurements do not qualify
clip compilation, source metadata, caches, offline/dev playback or the roadmap.

The adapter uses MIT-licensed [Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch)
1.3.2 at `57b93f4e9206a089a45387eaa39bdc9f310d3308`, with
[Signalsmith Linear](https://github.com/Signalsmith-Audio/linear) at
`ec38d3332c7e9ce88a2fd969003d170baa2316b6`. Only the needed unmodified headers
and licenses are vendored. [vendor-lock.json](vendor-lock.json) pins their
SHA-256 digests; the quality command checks every one. C++14 is compiled through
pinned `cc`, without fast-math or contracted floating-point operations.

Rust owns aligned finite mono/stereo buffers and checks input values, rates,
frame extents and a conservative 256 MiB preparation bound before entering C++.
The bound includes retained input, output and DSP workspace; it is not a process
RSS guarantee. The narrow synchronous C ABI borrows these buffers, retains no
pointers and catches allocation and processing exceptions. Each operation
creates an explicitly seeded owner. Identity duration copies every input bit.
Exactly correlated stereo is reduced to its common mono component and restored
with its authored signed channel gain; other stereo remains joint analysis.

The finite boundary algorithm uses virtual symmetric endpoint
extension and drains the output latency before returning the exact requested
frame count. It writes final samples directly into Rust's destination and
stores only the discarded latency prefix. Final/preview use 80/60 ms analysis
windows with a 2 ms analysis step. All 540 production-kernel cases pass; complete
clip integration and listening acceptance remain pending.

Pitch transposition is tested as time stretching followed by the engine's
existing Kaiser-sinc phase kernel. Direct spectral transposition was rejected:
its tone error exceeded the fixed one-cent requirement. Public operation order
will remain explicit time stretch followed by independent transposition.

Run the independent kernel matrix with:

```sh
npm run verify -- --job clip-stretch-kernel
```

The standalone command requires an ignored report destination:

```sh
npm run bench:production:clip-stretch -- --output .audio/verification/clip-stretch/report.json
```

The native quality example calls the actual production stretch/pitch owner
and its engine resampler. Its 540 cases cover both qualities, 44.1/48/96 kHz, ratios
0.75/1/1.5, five pitch shifts, stereo tones, impulses at first/middle/final
frames and sources as short as one sample. JavaScript independently checks the
complete expected case inventory, byte extent, finite PCM, spectral pitch,
transient placement, attack preservation and stereo coherence. Reports and raw
planar PCM remain ignored; no old engine is rebuilt.

The checked-in `tests/ffi-sanitize.cpp` additionally exercises 500 direct ABI
cases at the admitted rate boundaries and nonuniform input/output lengths. A
local AddressSanitizer/UBSan execution can be reproduced with:

```sh
mkdir -p .audio/verification/stretch-sanitizer
clang++ -std=c++14 -O1 -g -fsanitize=address,undefined -fno-omit-frame-pointer -Iengine/crates/stretch/native/vendor engine/crates/stretch/native/stretch.cpp engine/crates/stretch/tests/ffi-sanitize.cpp -o .audio/verification/stretch-sanitizer/run
.audio/verification/stretch-sanitizer/run
```
