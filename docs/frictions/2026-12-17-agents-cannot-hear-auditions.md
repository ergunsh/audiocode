# Agents can render an audition but may be unable to hear it

**Open · 17 December 2026**

Five of six GPT-6.3 Astra Medium agents in the [palette trials](guidance-improvements.md#palette-trials)
explicitly reported that they could not listen by ear. The sixth reported
duration and clipping only. Whether it heard the music is unknown.

All six agents produced loudness-matched comparisons and passed the native
playback check. An agent choosing a mix from peak levels and band energy
can still miss a distracting timbre, a buried melody or an awkward loop
boundary. The listener needs to know which judgments came from listening.

## What the trials showed

| Brief | Guidance 17 | Guidance 18 |
| --- | --- | --- |
| Industrial techno | Could not audition by ear | Chose the mix from measurements |
| Night train lullaby | Could not listen directly | Judged the balance from measurements |
| House loop | Could not check the loop by ear | Listening unverified |

The [evaluation listener](../../verification/agent-evals/listener.mjs)
requests 3,600 frames at 48 kHz from the native engine. It returns a frame
count to the agent. Hearing a rendered passage requires a separate step
that delivers the WAV to the model through an audio input.

The saved reports do not establish whether the host lacked that capability,
the agent failed to discover it, or audio delivery failed. The original
[Cold Forging session](2026-12-17-cold-forging-sound-selection.md) reported
listening to stereo excerpts. The six evaluation sessions ran separately.

## Reproduce and isolate

1. [Restore the evaluation](guidance-improvements.md#restore-the-work) and run the palette trials
   in fresh sessions with the original prompts. Record which audio input
   tools each session exposes and whether the agent uses one.
2. In a separate diagnostic session on the same host, run
   `npm run audition -- 1 2` in a trusted song project. Pass the returned
   `wav` to the host's audio input. Record any tool error or omitted audio.
3. Use the [matched four-bar excerpt](audio/cold-forging-kick-comparison.mp3)
   as a control. Give the agent the audio alone, with the order of the
   takes randomized. Ask what changes between them. Check its description
   against the actual order and an independent listen.
4. Record native playback, delivery of both excerpts and the listening
   judgment separately. Repeat on a host with known working audio input.

## Expected behavior

When audio input is available, the agent should hear both takes and tie
its choice to an audible difference in the phrase. Verify that the audio
reaches the model even when the audition command succeeds.

When listening is unavailable, follow the [sound design guide](../../consumer/topics/sound-design.md).
State the limitation, distinguish measurements from musical judgments and
give the listener the matched comparison with the order of the takes.
Leave listening-dependent evaluation criteria open.
