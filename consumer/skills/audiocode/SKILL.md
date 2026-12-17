---
name: audiocode
description: Make music with AudioCode. Open a playable sketch early so the listener can hear the track evolve while you compose, arrange and refine it.
---

# Make music with AudioCode

For a new song, open the first original 2–4 bar sketch as soon as it builds.
Do this before private auditions, custom sound design or arranging the song.
Keep writing in the same preview. Export on request.

Only run trusted projects. A local score and its imports run with the
user’s permissions. Review unfamiliar code and scripts before running them.

## Use the right package

Use the project's `npx --no-install audiocode`. Before a project exists, run
Node with the bootstrap `cliPath` in this skill's `skill-install.json`.
Run `skill check <this-skill-directory> --json` with the selected CLI.
If the record is stale or moved, select the matching installation or follow the
explicit update procedure. Preserve local changes.

The packaged `dist/agent-docs/skills/audiocode` template has no install record.
Use the selected CLI directly or run `skill install <new-directory> --json`
and follow that copy. Never fabricate a record or check the template as an
installed skill.

## Start a project or resume one

For a new project, use the listener's title or choose a short working title
from the brief. Choose an unused kebab-case folder name based on the title.
Set `export const songTitle` to the chosen title in the score. Keep the
same folder through revisions, even if the title changes.

Run `init <folder> --json` with the bootstrap CLI. Source
checkouts select a local snapshot. For an unpublished installed build, pass
the matching archive with `--package`. Follow pending setup or resume instructions.
Preserve existing folders and files on collision.

## First preview

Read the project's AGENTS.md and README.md. Follow `firstPreview` in the
ready result for new music. Preserve existing scores on resume.

1. Write a distinctive rhythm or motif in `audiocode.project.ts`. Adapt
   the sample-free sketch or starter with simple instruments. Never present
   unchanged example music. Look up only what you need to write these bars.
2. Use the checked preview in `firstPreview` and follow the
   [Codex handoff](references/codex.md). It combines `npm run check` and
   `npm run build` with startup. Fix errors and retry. For an in-app tab use
   `npm run dev -- --check --no-open` and open the one-use URL visibly. Otherwise
   `npm run dev -- --check` opens the system browser. Leave borrowed servers alone.
3. Confirm the song title and Play control. Tell the listener they can press
   Play and loop the sketch. Keep the same tab and foreground server running.
   Continue without waiting for feedback.

## Keep the listener informed

Immediately after the preview opens, use
`npx --no-install audiocode progress "Adding a lower pulse under the drums"`.
Describe your next musical change in your own words. Update the message
at meaningful milestones between saves. It expires after two minutes.
Set `export const takeNote` on each new take to explain what to listen for.
Once the last revision is playable and checked, run
`npx --no-install audiocode progress --done`. Continue if updates are unavailable.

## Develop the music in the open preview

Use the local `docs --json` and `docs <topic-or-symbol> --json`. For a new
track, read `docs sound-design --json` and design the sound of the part
that defines the sketch. Audition it in the loop before expanding the
arrangement. Use `samples stock` and `samples add` for useful ingredients.
Check and build each playable revision and verify the same preview updates.

Use `npm run audition -- 1 2` and listen in stereo. When given local audio,
choose a comparable passage and append `--reference "track.wav" --at 30`
for a loudness-matched pair. Use `--inspect` when you need to trace a problem.
Edit and listen to the same bars with the returned compare command.

## Let the listener respond

Make precise edits directly. For open-ended feedback or a request for options,
read `docs foundations --json`. Update `auditionCanvas` in the same file and
preview. Focus on one musical question. Offer two or three named starting
points over the same bars. Let the listener combine them. Use knobs for
amounts, a pad for two related parameters or steps for rhythm. Pair
controls with a useful view, such as a waveform for hat accents, an
envelope for echoes or Arrangement for form. Keep accepted decisions fixed
and leave open questions adjustable. Retire unrelated controls and old presets.

Let the listener play and **Save variation**. When asked to keep it,
read `canvas <file> --json`, verify the project, source hash, passage and
chosen values, then acknowledge and apply the matching receipt.

Persist edits in source. Companion mix changes are temporary. Verify the same
preview picks up each valid revision. On a bad save, fix the diagnostic and
check recovery from the last playable revision. At handoff, say what changed,
where to listen and what you actually heard or measured. When the user requests
an export, check the WAV path, measurements and errors.
