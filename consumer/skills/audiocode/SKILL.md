---
name: audiocode
description: Create an AudioCode music project, write a track, compare sounds and open the native companion for listening and feedback.
---

# Make music with AudioCode

Get the listener to a playable draft quickly. Keep the music in TypeScript
and the visible preview open while they give feedback. Export on request.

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

Read the project's AGENTS.md. Run `docs --json` with its local CLI and use
`docs <topic-or-symbol> --json` for installed capabilities. For a new track,
read `docs sound-design --json`. Search `samples stock` by style or role.
Use matching recipes to shape sounds and `samples add` to import hits or
ingredients. Hear the defining passage in the mix before extending it.
Use `npm run audition -- 2 2` and listen in stereo. When given local audio,
choose a comparable passage and append `--reference "track.wav" --at 30`
for a loudness-matched pair. Use `--inspect` when you need to trace a problem.
Keep the parts the listener liked, edit and listen to the same bars with
the returned compare command. Fix typecheck and native build errors before handoff.

## Let the listener respond

Follow the project's preview instructions and [Codex handoff](references/codex.md).
For manual startup, use `dev <project-file> --reuse --no-open --json` and open
the one-use URL in a visible tab. Keep the foreground server running. Leave
borrowed servers, other listeners and incompatible instances alone. Only an
owned process is yours to stop. If blocked, explain why and give a fresh link.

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
