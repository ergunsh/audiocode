# Song form and clocks

section(name,{length:bars(2),layers:[kick,hats,bass]}) is reusable. arrange(intro,
main.repeat(2),outro) creates sequential instances without duplicate public IDs.
Direct clips overlay at project positions without advancing the section cursor.
Section clip positions are section-relative. Repeats accept whole-section
variations; preserve derived layers if independently routing their output.

transition.cut(), transition.fade({duration:beats(...)}) and transition.overlap({duration:beats(...)})
are supported on section transitionIn/transitionOut. Only one transition may
own an adjacent boundary. No transition preserves started synth release tails;
cut terminates the outgoing source, fade applies its explicit envelope, overlap
starts the next section early. Shared effect returns retain their own tails.
Sample voices still respect their section boundary. Never infer transitions
from names. Read actual Section and transition declarations before using them.

TempoMap uses ordered step BPM points starting at beat zero. MeterMap uses ordered
points starting at zero; numerator positive, denominator 2/4/8/16. Later meter
changes must be legal bar boundaries; each map admits at most 4096 points.
Beats are quarter notes, bars follow the active meter. Native scheduling rounds
once to the nearest sample with ties to even. All ranges are half-open.
The CLI currently accepts seconds ranges only; SDK RenderOptions accepts bars,
beats and seconds. Use authored maps for synchronized LFO and beat delayFx.

Sections evaluate [patterns](patterns.md) across the entire section, including
changes between cycles. Each section instance starts at local cycle zero.
See the [progression recipe](../recipes/progression.ts) for a single long phrase.
