# Cold Forging refined one sound palette before trying alternatives

**Partially addressed in [stashed guidance 18](guidance-improvements.md) · 17 December 2026**

The listener disliked the sound selection in *Cold Forging*, a 142 BPM
industrial techno track made with AudioCode 0.1.4 and project guidance 17.
The agent spent several takes improving the kick and metallic percussion.
By the time it arranged 176 bars, it had committed to the sound of the
first developed sketch. The listener had no substantially different
version of the groove to compare it with.

## Hear the original case

| Audio | Listening cue |
| --- | --- |
| [Four-bar comparison](audio/cold-forging-kick-comparison.mp3) | The second take starts at 0:07 after a quarter-second gap. Listen for the longer kick edge and more prominent steel hits. Both takes use the same underlying palette. |
| [Second drop, bars 113–120](audio/cold-forging-bars-113-120.mp3) | The excerpt starts at 3:09.30 in the master. The open hats enter four bars later. Listen for how much of the early sound selection carries through. |

These are 48 kHz stereo MP3 excerpts from the original matched audition
and final WAV. The full master had no clipped samples. That check says
little about whether the instruments suit the music.

## Where the guidance may have influenced the choice

The original brief called for machinery, metallic percussion and a
distorted kick. The agent read [Hammer](../../consumer/recipes/hammer.ts)
and [Rivet](../../consumer/recipes/rivet.ts) before designing the drum.
It combined a custom pitch sweep with the first 44 ms of `club/drive`,
`ingredients/skin` and a transistor and tape distortion chain. Hammer uses
the same two samples and processing order.

The overlap makes recipe influence plausible. The brief itself also
favored those sounds. The session showed no evidence that the agent
opened *Pressure Fracture*.

## What changed and what remains open

The proposed sound design guide asks
agents to imagine two palettes from the brief before browsing recipes,
render the same phrase with both, and explain which musical difference
guided the choice. Requested instruments stay fixed. Named drum studies
move to the [sample guide](../../consumer/topics/samples.md) in version 18.

In [six fresh GPT-6.3 Astra Medium trials](guidance-improvements.md#palette-trials),
all six agents rendered matched comparisons. **Zero of three** baseline
agents explored two distinct palettes. **Three of three** did so with the
updated guidance. The new techno agent still chose some of the same stock
sounds. These were independent short compositions, not revisions of
*Cold Forging*.

Five agents reported that they could not listen by ear. The sixth agent’s
listening was unverified. The [separate audio access friction](2026-12-17-agents-cannot-hear-auditions.md)
tracks that limitation. The trials left listener preference and musical
fit unscored.

## How to verify the remaining issue

1. Repeat the [palette trials](guidance-improvements.md#palette-trials)
   on a host with audio input. Keep the listener requests unchanged.
2. Verify that both matched excerpts reached the agent's audio input.
   Record whether it listened or relied on measurements and what led it
   to keep or reject a sound.
3. Ask listeners to compare the final versions blind at matched loudness.
   Record preference and fit separately from the number of palettes tried.
   Check for repeated recipe choices across independent runs.

The [handoff](guidance-improvements.md#palette-trials) explains where to
find the blind listening page on the original checkout. The two clips
above travel with this note.
