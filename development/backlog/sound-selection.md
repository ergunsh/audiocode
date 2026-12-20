# Evaluate how AudioCode influences sound selection

**To evaluate · 17 December 2026**

The listener rejected the sound design of *Cold Forging* and questioned
whether it sounded like industrial techno. Did AudioCode steer the agent
toward that result, or did the agent settle too early on its first idea?
The decision is whether to change the guidance, expand the stock library,
improve sound-design tools or focus on how agents choose between takes.

## Evidence from Cold Forging

The agent heard successive revisions of a four-bar groove and refined
one palette before arranging 176 bars. It called the result release-quality.
The master measured −11.02 LUFS with zero clipped samples. Those checks
establish delivery levels and leave the listener's objection unanswered.

| Evidence | What to check |
| --- | --- |
| [Matched four-bar audition](../../docs/frictions/audio/cold-forging-kick-comparison.mp3) | The second take starts at 0:07. The kick edge and steel level change while the underlying sounds remain recognizable. |
| [Second drop, bars 113–120](../../docs/frictions/audio/cold-forging-bars-113-120.mp3) | The excerpt starts at 3:09.30 in the master. Listen for the same kick, separate bass swell and pitched scrape as the hats enter four bars later. |
| [Session report](../../docs/frictions/2026-12-17-cold-forging-sound-selection.md) and [Hammer recipe](../../consumer/recipes/hammer.ts) | The agent read Hammer, then used the first 44 ms of `club/drive`, `ingredients/skin` and transistor followed by tape distortion. Hammer uses both sources and that processing order. The brief itself also called for a distorted kick. |

In retrospect the agent heard a round, tonal kick, a conspicuously
programmed rumble, bell-like percussion and a filter sweep that made the
machinery sound artificial. It would try a heavier impact, a resonant
wash that moves with the kick, irregular metal textures and feedback that
blurs the layers together. These are the agent's listening hypotheses.
The listener gave an overall judgment. No alternate palette was tested
against the finished track.

## What the existing trials establish

In the [six follow-up sessions](../../docs/frictions/guidance-improvements.md#palette-trials),
all agents rendered matched comparisons. With guidance 17, **0 of 3**
tried distinct palettes. With proposed guidance 18, **3 of 3** did.
There was one run per brief per version, and only one brief was industrial
techno. The updated techno take still shared ingredients with the recipes.
Five agents [reported they could not listen](../../docs/frictions/2026-12-17-agents-cannot-hear-auditions.md)
and hearing was unverified for the sixth. The trials measured exploration.
They left musical fit, preference and the influence of individual examples open.

## Evaluation plan

- [ ] **Check listening first.** Verify that each agent receives both
  excerpts as audio. Record what it heard, which take it chose and why.
  Keep measurement-only runs separate.
- [ ] **Isolate guidance and recipe influence.** Repeat the same four-bar
  142 BPM phrase in fresh sessions. Hold timing, notes, model, effort,
  engine, assets and time budget fixed. Vary the two-palette instruction
  and early access to named recipes independently. Track repeated source
  choices and processing chains across runs.
- [ ] **Test the available sounds and tools.** Attempt the heavier treatment
  with shipped synthesis and samples first. Repeat with additional recorded
  textures while keeping the processing fixed. Separately try resampling,
  feedback and shared distortion on the original sources. Document concrete
  blockers, workarounds and time spent before proposing new DSP or assets.
- [ ] **Judge the result blind.** Randomize loudness-matched excerpts.
  Ask listeners familiar with industrial techno to rate impact, groove,
  texture and fit to the brief, then choose a favorite or neither. Include
  the agent's rejected takes to check whether it overlooked a stronger one.
  Recheck the strongest treatments in the same eight-bar drop.

## Decision

Keep the item open until the review links the audio, run conditions,
agent choices and listener judgments. Report disagreements and inconclusive
results. If listeners prefer a take the agent already made, investigate
selection and self-critique. If changing recipe exposure, source material
or processing consistently improves listener ratings, prioritize the
specific change supported by that comparison.
