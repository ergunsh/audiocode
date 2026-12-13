# Installed AudioCode guidance

Start with the [sound of the track](topics/sound-design.md), open a visible
preview and refine it with the listener. Browse [stock sounds](topics/samples.md)
with `audiocode samples stock`. Export when requested.

For a listener who wants hands-on sound choices, offer a
[Canvas](topics/foundations.md#listening-canvas) alongside the score.
Try [groove and echo](recipes/groove-and-echo.ts) for a rhythm choice, knobs
and audio plots. See [Window Seat](recipes/variations.ts) for a custom layout, the
[four-knob sketch](recipes/knobs.ts) for one phrase or the
[one-bar example](recipes/canvas.ts) for drums and bass.

Choose an unused folder name based on the song title. For a song called
Night Ferry, run `npx --yes --package=audiocode audiocode init night-ferry --json`
or use the installed CLI with `audiocode init night-ferry --json`.
No optional skill is required.

Use `audiocode --help` or `audiocode <command> --help` for side-effect-free CLI
usage (`audiocode help init` also works; `init help` creates a folder named help).
Start with `audiocode docs --json`. Use `audiocode docs <topic-or-export>` for
focused guidance or exact installed TypeScript declarations, and
`audiocode docs --search <text>` for bounded discovery. These docs describe the
installed build, not the complete future v1 contract. Read foundations, then the
relevant family. Every family names an ordinary runnable recipe where applicable.
No project evaluation or native execution occurs during lookup. No network needed.

Create a sample-free music project with `audiocode init <folder> --json`.
It installs dependencies by default; `--no-install` reports pending setup.
See [initialization](initialization.md) for prerequisites, offline setup and recovery.

The optional [AudioCode skill](skills.md) uses these same commands and installed
guidance. Discover it with `audiocode skill --json`; installation is explicit.

Existing projects can [adopt or refresh guidance](guidance.md) with
`audiocode guidance plan . --json`; applying a reviewed plan is explicit.
