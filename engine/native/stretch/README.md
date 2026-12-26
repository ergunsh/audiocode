# Finite stretch adapter

The Rust and Blood renderers share this C++ adapter for native clip preparation.

The adapter uses MIT-licensed [Signalsmith Stretch](https://github.com/Signalsmith-Audio/signalsmith-stretch)
1.3.2 at `57b93f4e9206a089a45387eaa39bdc9f310d3308`, with
[Signalsmith Linear](https://github.com/Signalsmith-Audio/linear) at
`ec38d3332c7e9ce88a2fd969003d170baa2316b6`. Only the needed unmodified headers
and licenses are vendored. [vendor-lock.json](vendor-lock.json) pins their
SHA-256 digests. Both builds use C++14 without fast-math or contracted floating-point operations.

Each engine owns aligned finite mono/stereo buffers and checks input values, rates,
frame extents and a conservative 256 MiB preparation bound before entering C++.
The bound covers retained input, output and DSP workspace. Process RSS
also includes allocations outside this adapter. The narrow synchronous C ABI borrows these buffers, retains no
pointers and catches allocation and processing exceptions. Each operation
creates an explicitly seeded owner. Identity duration copies every input bit.
Exactly correlated stereo is reduced to its common mono component and restored
with its authored signed channel gain. Other stereo remains joint analysis.

The finite boundary algorithm uses virtual symmetric endpoint
extension and drains the output latency before returning the exact requested
frame count. It writes final samples directly into the caller's destination and
stores only the discarded latency prefix. Final/preview use 80/60 ms analysis
windows with a 2 ms analysis step.

Pitch transposition uses time stretching followed by the engine's
Kaiser-sinc phase kernel. Direct spectral transposition exceeded the
one-cent tone error limit.

Run `npm run test:stretch` for the selected engine's adapter tests and
`npm run test:clips` for clip integration tests. Append `-- --blood` to
either command to select Blood. Both adapter suites exercise real C++
processing, admission limits, exact identity copies, independent stereo
and the gain and polarity of a panned mono source.

The checked-in `tests/ffi-sanitize.cpp` additionally exercises 500 direct ABI
cases at the admitted rate boundaries and nonuniform input/output lengths. To
run the cases under AddressSanitizer and UndefinedBehaviorSanitizer, use
the following commands.

```sh
mkdir -p .audio/verification/stretch-sanitizer
clang++ -std=c++14 -O1 -g -fsanitize=address,undefined -fno-omit-frame-pointer -Iengine/native/stretch/vendor engine/native/stretch/stretch.cpp engine/native/stretch/tests/ffi-sanitize.cpp -o .audio/verification/stretch-sanitizer/run
.audio/verification/stretch-sanitizer/run
```
