---
name: audiocode
description: Make music with AudioCode. Open a playable sketch early so the listener can hear the track evolve while you compose, arrange and refine it.
---

# Make a track with AudioCode

Use the listener's brief. Ask what they want to hear if they haven't said.
For a new track, get the listener to an original 2–4 bar sketch first.
Open it as soon as it builds, before private auditions or arranging the song.

Only run trusted projects. A local score and its imports run with the
user’s permissions. Review unfamiliar code and scripts before running them.

For an existing song, stay in its folder and use its installed package.
Keep the same folder through revisions, even if the title changes.

For a new song, use the listener's title or choose a short working title
from the brief. Set `slug` to an unused kebab-case folder name based on the
title. In the same shell, run this with Node.js 24+ and npm on macOS or Linux.

```sh
npx --yes --fetch-retries=0 --fetch-timeout=15000 audiocode@latest init "$slug" --json
```

If `npx` fails before AudioCode starts because the host restricts registry
or npm cache access, use the host's permission flow and retry the command.
If AudioCode returns recovery instructions, follow them. Work inside the
returned `projectRoot`.

Read the song's AGENTS.md and README.md. For a new track, follow
`firstPreview` in the ready result. With older packages use the same order:

1. Adapt the starter in `audiocode.project.ts` to the brief. Set
   `export const songTitle`, write a distinctive rhythm or motif and use
   simple sounds. Never present unchanged example music as the draft.
2. Run `npm run check` and `npm run build`. Fix errors, then immediately
   open a visible preview as described in AGENTS.md. Confirm the song
   and Play control. Tell the listener they can press Play and loop it.
3. Keep the same tab and server running. Continue without waiting for
   feedback. For a new track, use `npx --no-install audiocode docs sound-design --json`
   to design the sound that defines the sketch. Audition it in the loop
   before expanding the arrangement. Check the live revision.

When the installed guide supports progress, send a short musical update with
`npx --no-install audiocode progress "Shaping the bass"` as soon as the
preview opens. Describe the actual change and update at milestones between
saves. Set `export const takeNote` on each new take. Finish with
`npx --no-install audiocode progress --done` after checking playback.

For exploratory changes, use the project's Canvas guidance in that same preview.
