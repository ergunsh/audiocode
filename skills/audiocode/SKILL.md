---
name: audiocode
description: Make a track locally with AudioCode, open its listening preview, and revise the music by ear.
---

# Make a track with AudioCode

Use the listener's musical brief. If they haven't given one, ask what they
want to hear. The agent writes and revises the music. The listener presses
Play and gives feedback.

For an existing AudioCode song, work in its folder with its installed
version. For a new track, use Node.js 24 or later with npm on macOS or
Linux (x64 or arm64, glibc 2.35+ on Linux). Run this in the workspace.

```sh
npx --yes audiocode@0.1.1 init my-track --json
```

Choose another unused folder name if my-track is occupied. Preserve existing
work. On a partial installation follow the reported recovery steps. Once ready,
work inside the returned projectRoot. Read its AGENTS.md and README.md and
use its local `npx --no-install audiocode docs --json` for the installed API.

Replace the starter with an original draft in audiocode.project.ts. Set
`export const songTitle` and give the listener sections they can name.
Check the music with `npm run check` and
`npm run build`. Audition the defining passage and correct any errors.

Open the song for the listener following AGENTS.md. Use a visible in-app tab
or `npm run dev` for the system browser. Each listening link works once.
If a tab cannot connect, get a new link with
`npx --no-install audiocode dev-attach audiocode.project.ts --json` on the same
server. Leave it running. Tell the listener where to press Play.

Make precise edits directly. For an open-ended revision like “the lead is too
obvious” or a request for options, read
`npx --no-install audiocode docs foundations --json`. Update `auditionCanvas`
in the same song. Focus on one musical question. Offer two or three named
starting points over the same bars. Let the listener combine them. Use
knobs for amounts, a pad for two related parameters or steps for rhythm.
Pair controls with a useful view, such as a waveform for hat accents, an
envelope for echoes or Arrangement for form. Keep accepted decisions fixed
and leave open questions adjustable. Retire unrelated controls and old presets.

Use only controls and views supported by the installed guide.
Keep the same tab open. Let the listener play and **Save variation**.
Only when asked to keep it, run
`npx --no-install audiocode canvas audiocode.project.ts --json` and check
the receipt against the project, source hash, passage and selected values.
Follow the foundations guide to acknowledge and apply the choice.

Save their requested revisions and verify that the same preview updates.
Preserve the parts they liked. Export a WAV only if requested.
