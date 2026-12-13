# Get started

Describe a track to your coding agent. AudioCode turns the TypeScript it writes into music you can play, change and export.

## Make your first track

**Only run projects you trust.** Building, previewing or rendering a local
score runs its TypeScript and imports with your account’s permissions.

Open an empty folder in your coding agent and paste this prompt. You’ll need [Node.js 24 or newer](https://nodejs.org/) on macOS or Linux.

```text prompt
{{prompt}}
```

Press **Play** when the first few bars appear. Use **Loop song** to listen while your agent builds the rest in the same preview. To hear an example first, [try Canvas in your browser](/#listen).

## Change the melody

Tell the agent what to keep and what to change. Try this in the same chat.

```text prompt
Keep the bass and drums. What else could the melody play? Give it a little more echo.
```

Loop a passage in [Canvas](/docs/foundations/#listening-canvas) and switch between the ideas. Choose **Save variation**, then tell the agent which save to apply to the score. You can compare earlier takes in **History**.

## Start from a terminal

To set up a project yourself, choose an unused folder name and run these commands.

```sh
{{setup}}
```

Ask your agent to read the project’s `AGENTS.md` and write the music in `audiocode.project.ts`. Listen to each revision in the [same preview](/docs/dev/).

## Export a WAV

When you’re happy with the arrangement, ask for a 24-bit WAV or run this in the song folder.

```sh
npm run export -- --summary
```

The [export](/docs/execution/) uses the saved score. Ask your agent to write any mixer changes you want to keep into the score before exporting.

## Where to go next

- [Corrected third-party notices for 0.1.0–0.1.2](https://audiocode.dev/THIRD_PARTY_NOTICES-0.1.0-0.1.2.txt)
- [Build a track](/docs/authoring/) from a short phrase and a few named parts.
- [Explore recipes](/docs/recipes/) for drums, bass lines and complete songs.
- [Look up an SDK export](/docs/api/) or search for a type such as `RenderOptions`.
