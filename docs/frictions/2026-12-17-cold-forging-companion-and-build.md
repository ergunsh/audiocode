# Cold Forging exposed playback, editing and build friction

**Open · 17 December 2026**

The two highest-impact problems surfaced after the four-bar study grew
to 176 bars. Switching to rendered audio left the transport waiting for
over 100 seconds. On a later save the controls described a newer take
than the one playing.

These observations come from a single visible Companion tab on macOS
using the local AudioCode 0.1.4 archive, build `0c84f1b28225`, project
guidance 17, Node 24.12.0 and npm 11.6.2. The score ran at 142 BPM.
The [sound selection report](2026-12-17-cold-forging-sound-selection.md)
covers the musical choices separately.

## High severity

### Rendered listening left the transport waiting

**Confirmed delay.** Play the 176-bar arrangement in Stable mode. At
44.98 seconds choose **Listen to rendered audio**. Expect a buffered
passage and a way to return to Interactive while it loads.

The clock stayed at 0:44 for over 100 seconds across multiple checks.
Companion showed “Rendering revision-16…” and “native work in progress”
with no visible Cancel or Retry live playback action. A full command-line
preview took 181.5 seconds and overlapped part of the wait. The relative
cost of concurrent work, history replay and limiter processing is unknown.

On the next check the same tab had returned to Interactive at Take 1,
revision-1, with no History button. The cause of the reset is unknown.
Full-song rendered seeking remained unverified. Interactive worked for
late navigation and the exported WAV provided continuous offline listening.

### The controls advanced while the earlier take kept playing

**Confirmed at the session memory limit.** While playing the 176-bar
version with 50% rumble, save the denser score with 55% rumble, 18 buses,
24 instruments, 59 patterns and 26 sections. Expect the visible controls
to match the audible revision or clearly identify which take is playing.

Companion warned “Interactive playback exceeds the session memory budget”.
The header showed Take 2, the knob showed 55% and the status stayed on
“Preparing the next take”. Playback options still identified revision-1
as live while its clock advanced. Retaining playable audio is intentional.
The conflicting revision cues made it easy to judge the wrong mix.

**Workaround.** Check Playback options. Pause and Rebuild project still
gave the warning. Preserving choices and reloading the same tab on the
same server allowed the new score to play with a fresh listener. Reload
can lose listening history. The new Counterweight lane reached −8 dBFS
and its syncopated reply was audible in a loopback recording of the
[second drop](audio/cold-forging-bars-113-120.mp3). Presets and saves
worked again.

## Medium severity

### Two legal pattern IDs failed native compilation

**Reproduced and reduced to two hats.** In a trusted project with the
pinned package, save this as a new `id-probe.ts` file.

```ts
import { arrange, bars, bus, hat, master, project, projectContext, s, section } from "audiocode"

const parts = [
  s(hat()).pattern("x*4").id("p-Seam"),
  s(hat()).pattern("~ x").id("Teeth"),
]
export default project({
  arrangement: arrange(section("Test", { length: bars(4), layers: parts })),
  master: master({ input: bus({ id: "main", input: parts }) }),
  executionContext: projectContext(import.meta.url),
})
```

Run `npx --no-install audiocode build id-probe.ts --json`. Change only
the IDs to `p-seam` and `teeth`, then repeat. Both pairs are valid and
distinct. The first failed with `INVALID_IR`, “section sources must be
sorted by pattern ID and unique”, with null details. The lowercase
version built. A common `p-` prefix also worked in the song. A sorting
mismatch is plausible but the cause is unverified.

### The clock showed a position beyond the new loop

**Observed once.** Save a variation on a four-bar take, exit its single-bar
loop, reach the release tail and choose **Open new take** for the next
four-bar revision. Expect the playhead inside the active loop.

The player showed 0:11 / 0:07, the plots showed Bar 1 of 4 and Playback
options reported Interactive ready at 00:11.895. **Return to start**
followed by **Play** brought the clock and audio back into agreement.
The exact trigger remains unknown.

### A rendered seek produced a silent capture

**Observed, cause uncertain.** In Stable mode play the four-bar loop,
choose **Listen to rendered audio** and press Right on Song position.
Expect audio at the new location after buffering. At 5.57 seconds the
system output recording contained 2.22 seconds of silence while Pause
was visible. The capture was too short to establish a permanent stall.
Exiting the loop and starting from the top produced audible playback in
both modes.

### Playback appeared to resume after a paused reload

**Unconfirmed cause.** With the memory warning visible, pause and reload
the tab. Expect playback to stay paused. On the next check the button
read Pause, a whole-song loop was active and the clock advanced from
0:02 to 0:07. Concurrent input, host behavior and listener restoration
were not isolated. Explicitly pause, exit the loop and verify the
settled transport state.

## Low severity

### Accessible section ranges disagreed with Preview

**Confirmed.** Compare Arrangement's accessible section labels with
Preview's first and last bars. ColdForge read 113–117, Flash began at
117 and EmptyDie ended at 177. Preview and the loop indicator correctly
showed ColdForge as 113–116. The four-bar study similarly read 1–5.
Use inclusive ranges consistently or identify exclusive endpoints.
Until then, use Preview. All three linked plots stopped correctly at
bar 176 even with the automatic effects tail.

### A reset Canvas still required opening the next take

**Workflow friction.** Save a variation, reset the controls and save an
updated score. After reset I expected an automatic switch. The new take
note appeared while Take 3 and its old values remained active. This
protects variations by design. Check the take number and choose **Open
new take**. That loaded Take 4 at 65% drive.

### A fourth knob occupied an entire row

**Confirmed layout friction.** At a viewport width of about 1,062 px,
put four Knob controls in one Row. I expected equally sized controls.
Three fit across the first row and the fourth filled the next row with
larger type, pushing the piano roll below the fold. Two explicit rows
of two kept the controls evenly sized.

### Section names with spaces gave little guidance

**Confirmed diagnostic friction.** Name a section `Die test` and start
with `dev --check`. I expected a display label or an actionable spelling
hint. The command returned `INVALID_ID`, “invalid public ID: Die test”.
Using `DieTest` worked. Including an example of a valid ID in the
diagnostic would save a lookup.
