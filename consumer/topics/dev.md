# Edit and audition

For a new song, run `npm run dev -- --check` on the first original 2–4 bars.
For a visible in-app tab use `npm run dev -- --check --no-open` and open
the returned URL visibly. Confirm the selected song and enabled Play
control. Tell the listener they can press Play and loop the sketch. Continue
working in the same tab without waiting for feedback.

**Only run projects you trust.** Building, previewing or rendering a local
score runs its TypeScript and imports with your account’s permissions.

With an explicit score, `audiocode dev audiocode.project.ts --check --reuse`
checks the adjacent tsconfig.json and builds the score before starting or
attaching. A failure stops the command before opening a tab. A new server
can reuse the build while its watched inputs remain unchanged. Later saves
rebuild live. Run `npm run check` to type-check an edit without restarting.

Run `npm run dev` in an initialized project to start or reuse the companion and
open the visible system browser. For a host-managed visible in-app tab, run
`audiocode dev audiocode.project.ts --reuse --no-open --json`, then open its URL
with the host's visible browser capability (for example visible: true when the
host offers that option). --no-open transfers responsibility for visible opening
to the agent; it does not complete the handoff. A headless automation tab or
screenshot is not a human preview. Do not run final export before preview unless
explicitly requested. Keep the preview and server alive for feedback.

## Keep listeners informed

Immediately after opening the song, tell the listener what you are about to
change. Repeat at musical milestones between saves. For example, run
`npx --no-install audiocode progress "Adding a lower pulse under the drums"`.
Use one short line in your own words, up to 128 characters. Omit the
message to show “Working” with a generic update. Avoid filenames and
technical logs.

When saving new music, include a listening cue in the score, for example
`export const takeNote = "Listen for the bass between the kicks."`
The preview shows Updating during a rebuild and Updated once the new
take is playable. After checking the final revision in the same preview,
run `npx --no-install audiocode progress --done` to invite feedback.
Listeners can collapse the message from the song header.

The command defaults to `audiocode.project.ts`. Use `--project song.ts` for a
different file in the server's root. Updates are temporary, scoped to that
song, and expire after two minutes. They never open a browser, start a
server or change the music. If the preview is unavailable, keep composing.

## Local server and connections

New instances
print one startup object and remain in the foreground. Reused instances return
one object and exit; the existing server remains running. The result says
started/reused, ownership (owned/borrowed), canonical workspace, requested project,
actual loopback origin, instance ID, PID, SDK/native runtime identity and ready state.
Ready means the coordinator/catalog is listening; a selected project is evaluated
in its browser listener and may still report source diagnostics.

`audiocode dev-status [file-or-directory] --json` inspects an instance without
issuing a credential. Absent status writes nothing. A starting claim is explicitly
unauthenticated; ready status requires a live authenticated challenge.
`audiocode dev-attach [file-or-directory] --json` requires a compatible existing
instance and returns a fresh one-use URL valid for 60 seconds. It never starts,
stops or opens a server. Use it after the human has consumed the original link.
The local issuance store holds at most 16 outstanding fresh URLs.

Keep --no-open when an agent/host will open the URL, so another browser cannot
consume it first. Ordinary dev without --no-open opens the system browser; without
--reuse it refuses an existing registered instance. The listener presses Play to unlock audio. Never publish bootstrap URLs or private ownership
records. A separate browser owns a separate listener, so attachment does not reset
the human's transport. Explicit file attachments select that project paused;
directory attachments do not inherit another listener's selection. A workspace
with one eligible project opens it paused; multiple candidates remain unselected.

The private .audio/dev-instance record is an authenticated local locator, not a
PID-only ownership check. Only ownership-aware CLI instances are discoverable; older unregistered processes
are not scanned or replaced. Same canonical root means one registered server; aliases
resolve to that root. Different roots remain separate. Reuse requires matching
protocol, SDK and native executable identity. An explicit fixed port or watch list
must match; omitted watch flags inherit the running instance. No reused process is
stopped, retargeted, upgraded or reconfigured. Dead ownership can recover; corrupt,
insecure, foreign or ambiguously live records fail clearly. Startup contenders
wait at most ten seconds, with one-second absolute control challenges. Preserve a
human-owned or borrowed server; Ctrl-C only your own foreground process.

Workspace discovery accepts a file, directory or current directory. It recognizes
ordinary entries without evaluating every file. Each listener owns its selection;
switching starts paused and releases its old work. **Play** starts Interactive
playback. After a seek, the engine warms up from at most 250 ms before the
playhead. While playing in Responsive mode, a Canvas change that resets the
audio uses up to 32 ms of history. Stable mode keeps the longer warmup.
Long delay and reverb tails can sound different after either reset. Live limiting can
also differ from the exported master. Use **Playback options → Listen to rendered
audio** to check the authored mix through the offline renderer. It renders short
passages as you listen, with tails cut at the end of the score. It may buffer.
Only an explicit export writes the final WAV and checks its delivery ceiling.

If the current and edited takes cannot fit in memory together, Companion
buffers a short passage, releases the old worker and starts the edit at the
playhead. This can briefly interrupt playback or change long effect tails.
If the edit still exceeds a live limit, Companion identifies the selected
revision and pauses when the old worker has already closed. Use **Undo**,
adjust the controls or choose **Retry live playback** after freeing memory.
**Listen to rendered audio** remains optional. While listening to a render you
can seek and loop, but Canvas editing and temporary mix changes are unavailable.
Companion tries live playback again when a new revision arrives.

Save source/literal imports to rebuild;
invalid saves retain the last playable revision. Runtime-computed reads need
explicit --watch paths. A newly created entry can need one catalog poll before
attachment. Native arrangement, notes and waveform views are read-only source
projections. Temporary lane/bus trim, mute and solo run through native routing;
reset restores authored listening levels. They are listener/project-owned and do
not modify TypeScript or final exports. Preserve human listening experiments when
attaching; use authored source for a persistent musical change.

During Interactive playback, watch the meters beside each Arrangement lane or
open Preview → Isolate sounds. Each bar shows the louder stereo peak at that
part or return's output, after its gain and mute, on a −60 to 0 dBFS scale.
The numbers show decibels relative to full scale (dBFS). A peak of −12 dBFS
is stronger than −30 dBFS. A dash means paused or below the meter's range.
The slider shows relative trim in dB.
A pre-fader send can keep an effect return active when the source is muted.

After a change, **Hear full mix** beside the Arrangement heading clears
listening changes. You can also reset the mix inside Preview.

Interactive prepares the full processing lead before playing. Responsive
starts at 150 ms and can raise its buffer target to 350 ms for longer processing
paths or repeated late packets. Stable targets 350 ms throughout. Larger buffers
can delay edits and mix changes. **Playback options** shows the current target
and processing lead while playing. Pause to change the per-project preference.

The server shares available memory across listeners and reserves space for
live edits. When playback repeatedly falls behind, Companion offers rendered
listening while keeping live controls available until you switch.
Timeline selection, seeking, zoom and loops leave the exported arrangement
unchanged.

If in-app tools are unavailable, use ordinary dev without --no-open to open
the system browser. If visible opening itself is blocked, return a fresh URL and
manual Open/Play steps, clearly stating what was not opened or observed. A screenshot or nonzero waveform
does not prove someone heard sound. The optional [shared skill](../skills.md) uses this same lifecycle. Browser observations and actual human listening remain separate evidence.

Concurrent agent tests need separate named browser sessions. A shared default
automation session can display another task's workspace or reuse stale state.
If a fresh attachment reports workspace credentials required, confirm the exact
URL was opened once in the intended session and origin; request a new attachment
and try a fresh isolated context. Keep credentials out of ordinary logs. Do not
change the source or replace the server to repair browser-session confusion.
