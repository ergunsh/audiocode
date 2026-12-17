# Resume guidance improvements

**Paused on 17 December 2026 at `8cda323`.** Guidance 17 is active.
The proposed version 18 and its evaluation are in two local Git stashes.
The commands below depend on the original checkout. A fresh clone will
have the friction reports and audio excerpts, but no stash objects.

Start with [agents unable to hear auditions](2026-12-17-agents-cannot-hear-auditions.md).
The original [Cold Forging report](2026-12-17-cold-forging-sound-selection.md)
includes the audio that prompted the change. The goal is to explore different
sound palettes in any genre while preserving the listener’s requested instruments.

## What to investigate first

Check whether a fresh agent can actually receive both takes as audio.
An earlier, separate stash contains a Codex listening adapter experiment.
Inspect it before rebuilding the same functionality. It overlaps the guidance
changes and has not been applied.

```sh
git stash show --include-untracked --stat f96c372327b611268d628f7c3b584a376fba9b21
git show f96c372327b611268d628f7c3b584a376fba9b21^3:consumer/topics/listen.md
```

## Restore the work

Run from the repository root. Check for local edits first. The object IDs
stay valid as stash numbers change. Applying leaves the stashes intact.

```sh
git status --short
git stash list --format='%H %s'
# Guidance 18, both skills, documentation and package checks
git stash apply 064ff6da589b52d4dd5593e1f4125521ae6ac4a6
# Evaluation cases, grader, review and private listening snapshot
git stash apply 1ec86b80707f4c0541518b169cc9ffa635dedf97
npm run build:sdk
npm run check:docs
npm run test:agent-evals
npm run test:package
```

## Palette trials

Six fresh GPT-6.3 Astra Medium sessions used the same three listener requests.
Distinct palette exploration increased from 0/3 to 3/3. Five agents reported
they could not listen by ear. Hearing was unverified for the sixth. Musical
quality and listener preference remain open.

The original checkout holds the blind listening page at
`.audio/verification/agent-evals/palette-review/index.html` alongside
the `palette-v17` and `palette-v18` runs. The evaluation stash also restores a
self-contained copy of the page, the six scores and review records under
`palette-snapshot-2026-12-17/` there. Keep these artifacts private.

Read the saved summary without restoring the evaluation stash with
`git show 1ec86b80707f4c0541518b169cc9ffa635dedf97^3:verification/agent-evals/palette-review.md`.
After restoring, see “Review palette exploration” in
[the evaluation guide](../../verification/agent-evals/README.md).
Repeat `warehouse,lullaby,loop` with verified audio input and unchanged briefs.
Judge the final versions blind before deciding whether to adopt guidance 18.
