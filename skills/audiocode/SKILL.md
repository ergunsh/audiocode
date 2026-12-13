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
npx --yes audiocode@0.1.0 init my-track --json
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

If they ask for options, use the installed foundations guide to build an
auditionCanvas with named choices. Loop the requested passage and keep
unrelated parts fixed. Let the listener audition the options and save a
variation. When asked to apply it, read the matching Canvas receipt and
check the project, source hash and chosen values before updating the song.

Save their requested revisions and verify that the same preview updates.
Preserve the parts they liked. Export a WAV only if requested.
