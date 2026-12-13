---
name: audiocode
description: Make a track locally with AudioCode, open its listening preview, and revise the music by ear.
---

# Make a track with AudioCode

Use the listener's brief. Ask what they want to hear if they haven't said.

For an existing song, stay in its folder and use its installed package.
Keep the same folder through revisions, even if the title changes.

For a new song, use the listener's title or choose a short working title
from the brief. Set `slug` to an unused kebab-case folder name based on the
title. In the same shell, run this with Node.js 24+ and npm on macOS or Linux.

```sh
npx --yes audiocode@latest init "$slug" --json
```

Follow any setup recovery instructions. Work inside the returned `projectRoot`.

Read the song's AGENTS.md and README.md. Follow the installed guide from
`npx --no-install audiocode docs --json`. For a new song, replace the starter
in `audiocode.project.ts` with an original score and set `export const songTitle`
to the chosen title. Open a visible preview and keep it running. For
exploratory changes, use the project's Canvas guidance in that same preview.
