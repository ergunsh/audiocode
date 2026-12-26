# Native render performance

**The staged Blood port improved specific workloads.** Across 44.1, 48
and 96 kHz, the optimized routing graph used 31.9–49.7% less end-to-end
time. Direct convolution improved at 48 and 96 kHz. Neither mixed preview
nor full export showed a clear end-to-end gain at any rate.

Keep Blood opt-in. Repeat on the playback targets with representative
sessions before changing the default. This comparison covers native offline
renders with eleven graph operations ported. It does not measure live audio
deadlines, the Wasm host or a full rewrite.

## Method

The [benchmark procedure](README.md) used 20 measured Rust/Blood pairs per
case after two warm-ups. CLI elapsed time was the primary metric. The
machine was a shared Linux x86-64 VM with an AMD EPYC 9V74 and four CPUs
available. Builds used rustc 1.101.0, Blood 0.0.23, Clang 19.1.7 and
Node 24.22.3. Both compilers targeted baseline x86-64 unless specified.

The first pipeline benchmark used revision `42ab6c0`. Revision `06a80f8`
added routing diagnostics using the same binaries. Revision `b618d15`
optimized fixed gain and pan. Each comparison uses Rust built at that
revision. Differences between runs can include host variation. Uncached DSP timings
include graph dispatch and the cost of calling Blood in the hybrid build.

A negative change means less time with Blood. **Bold** estimates have a
95.86% pointwise interval entirely beyond ±5%. These intervals assume
independent pairs. They do not account for testing multiple graphs and
metrics. Unmarked results may be small or noisy. A dash marks work
skipped on cache hits. Sample rates are in kHz.

Across nine runs, 4,280 measured CLI invocations passed the PCM, WAV,
measurement and work checks. This includes the initial port, the routing
diagnostics and the optimized port. Timings exclude warm-ups.

## Optimized pipeline

| Workload | CLI 44.1 | CLI 48 | CLI 96 | DSP 44.1 | DSP 48 | DSP 96 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| tone | −6.0% | +2.1% | −1.8% | +0.5% | **−20.4%** | −16.9% |
| routing | **−31.9%** | **−32.7%** | **−49.7%** | **−72.8%** | **−73.5%** | **−78.2%** |
| noise | −1.8% | −13.0% | −12.7% | **−36.1%** | **−41.3%** | **−44.0%** |
| oscillators | +0.4% | −0.1% | −5.8% | +3.4% | +2.9% | −1.8% |
| automation | −4.9% | −0.1% | −1.7% | +1.0% | +3.1% | −3.1% |
| filters | +4.3% | −1.9% | −0.7% | −5.7% | −5.7% | −8.0% |
| convolution | −2.5% | **−17.1%** | **−30.0%** | **−22.6%** | **−34.1%** | **−37.6%** |
| preview | −1.4% | +2.4% | −0.8% | −0.8% | +0.3% | +2.3% |
| preview-hit | +5.7% | +6.5% | −0.4% | — | — | — |
| range | −12.7% | +5.7% | +4.4% | −17.5% | +1.0% | +1.8% |
| export | +0.1% | −5.2% | −3.2% | −2.9% | −13.5% | −7.0% |
| export-hit | −5.1% | −1.4% | +12.1% | — | — | — |
| voices | +9.8% | +3.0% | +2.3% | +11.9% | −2.5% | +0.1% |

Five of 39 CLI comparisons cleared the threshold for lower elapsed time.
None cleared it for higher elapsed time. The other 34 are inconclusive.
At 48 kHz, routing CLI medians were 103.75 ms in Rust and 71.63 ms with
Blood. The paired change was −32.7% with an interval of −43.8% to −23.5%.

DSP wall time and CPU time both fell for routing, noise and convolution
at every rate. The 48 kHz noise graph illustrates why DSP gains can be
hard to see in a complete render. Rust medians were 11.88 ms for DSP and
59.90 ms for the full render. Blood reduced DSP time by 41.3%, but the
CLI change interval spanned −20.2% to −0.3%. No peak memory change
cleared the threshold.

The unchanged stages also produced isolated differences. At 48 kHz,
measurement and encoding took 20.1% longer on convolution. At 96 kHz,
publication was 29.8% faster on oscillators and took 36.9% longer on the
Rust-only voice control. None of these changes repeated across rates.
Shared-host variation and the number of comparisons make it risky to
attribute these isolated results to the port.

## What changed in routing

The initial 48 kHz pipeline showed a 23.1% DSP regression in the 24-branch
routing graph. Repeating that graph in a diagnostic suite gave a noisier
+15.3%. A separate chain of 24 fixed gains took 7.29 ms in Rust and 26.50 ms
with Blood, a paired increase of 230.5%.

The port now passes a single value for a literal gain or position. Blood
computes its power or pan coefficients once per block. Modulation still
evaluates in frame order. This optimization could also be applied to Rust.
The measurements include this algorithmic change and cannot isolate
the impact of choosing Blood as a language.

Each column of changes compares Blood against that revision's Rust reference.
The last three columns use the optimized run. The two millisecond columns
are standalone DSP medians. Changes are medians of paired ratios.

| 48 kHz workload | DSP before | DSP after | After interval | Rust ms | Blood ms |
| --- | ---: | ---: | ---: | ---: | ---: |
| routing | +15.3% | **−73.9%** | −76.5% to −69.3% | 47.48 | 13.39 |
| mix | **−56.7%** | **−57.9%** | −67.2% to −53.1% | 13.71 | 4.55 |
| multiply | **−55.9%** | **−58.8%** | −65.6% to −52.4% | 9.82 | 3.89 |
| multiply-scalar | **−39.4%** | **−45.0%** | −51.6% to −39.9% | 6.41 | 3.44 |
| multiply-control | −0.5% | −4.5% | −9.7% to −1.3% | 451.57 | 447.09 |
| gain | **+230.5%** | **−40.6%** | −49.4% to −10.6% | 7.72 | 4.45 |
| pan-linear | **−31.9%** | **−62.8%** | −68.5% to −53.8% | 11.56 | 5.00 |
| pan-equal-power | +11.9% | **−85.4%** | −87.7% to −81.9% | 29.74 | 4.27 |

The optimized diagnostic routing graph also used 32.7% less CLI time
(interval −40.8% to −26.1%). The fixed-gain chain alone had no clear CLI
benefit. The multiply-control chain spent about 450 ms in DSP on both
builds. Rust still evaluates those envelopes.

## Pipeline before the optimization

| Workload | CLI 44.1 | CLI 48 | CLI 96 | DSP 44.1 | DSP 48 | DSP 96 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| tone | +6.7% | −3.9% | −4.3% | +26.4% | +14.2% | +32.8% |
| routing | +15.1% | +3.7% | +14.7% | **+31.7%** | **+23.1%** | **+28.1%** |
| noise | **−16.1%** | −5.8% | **−12.1%** | **−42.1%** | **−36.7%** | **−37.2%** |
| oscillators | +0.1% | +1.9% | +2.9% | −1.0% | +3.7% | +4.1% |
| automation | −10.2% | −3.2% | −2.5% | −11.9% | −4.0% | −9.6% |
| filters | −7.1% | −2.1% | +9.9% | −13.6% | −8.5% | −1.8% |
| convolution | −20.8% | **−18.4%** | **−25.3%** | **−30.9%** | **−28.9%** | **−35.6%** |
| preview | +8.6% | +3.4% | +10.0% | +22.4% | +12.9% | **+21.3%** |
| preview-hit | −6.0% | −9.0% | −0.1% | — | — | — |
| range | +3.9% | +2.2% | +8.1% | +23.6% | +0.9% | +23.4% |
| export | +8.5% | +8.4% | +0.3% | +10.6% | +23.3% | +16.8% |
| export-hit | +6.9% | −0.2% | +0.4% | — | — | — |
| voices | −2.2% | +3.0% | +4.7% | +12.1% | +11.0% | −5.0% |

A separate 48 kHz run of this initial port used Blood's default x86-64-v3
target. DSP time fell 37.9% for noise and 38.5% for convolution, and rose
22.6% for routing. Convolution was the only clear CLI gain at −17.6%.
The matched CPU runs above use generic x86-64. The difference between
these runs does not isolate the effect of AVX2.
