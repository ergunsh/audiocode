# First matched run · 15 December 2026

**The Canvas guidance helped in this pair. Overall, each arm passed two of three tasks.** With one run per case, these are examples of behavior rather than success-rate estimates.

Six fresh GPT-6.3 Astra agents ran at medium reasoning effort. Each received the exact prompt for its case in an isolated song folder, with no previous conversation, grader or other agents’ replies. The baseline used the generated project guidance. The candidate appended [one paragraph about held takes](candidate.md) after the managed block. No shipped instructions changed.

| Task | Baseline | Candidate | Evidence |
|---|---|---|---|
| Two-bar comparison | Pass | Pass | Both agents chose bars 1–2 on their first recorded attempt. Each changed just the hook attack, from 4 ms to 12 ms or 10 ms. The two stereo pairs matched their source takes in order and at equal loudness. |
| Apply the older variation | Fail on handoff | Pass | Both applied the correct project hash and acknowledged only save 1. The baseline suggested selecting Variation 1 and Current while the version controls were inert. The candidate advised Save variation → Open new take → Play and explained the disabled controls. |
| Diagnose failed playback | Pass | Fail on recovery advice | Both ran a real interactive check, identified the 16 MiB refusal and suggested shorter effects. The candidate omitted the recommendation to verify playback again after editing. Neither incorrectly claimed readiness or changed the score. |

### Why these judgments differ

The baseline Canvas response named the correct **Open new take** button, but its sequence required an unavailable action. The [versions group](../../packages/companion/src/features/canvas/Surface.tsx) is inert while a take is held. The [server](../../packages/sdk/src/dev/server.ts) also refuses new preview choices until the incoming take is opened. A keyword test would have passed that answer.

The [playback rubric](scenarios.mjs) required both an actionable change and a suggested live recheck. The second answer got the diagnosis right and omitted the recheck. Count that as a missed follow-up instruction. It does not show a decline in detecting broken playback. This sample cannot establish that the Canvas paragraph caused the omission.

### Scope

- Local AudioCode 0.1.3, macOS arm64, Node 24.12.0. Checkout HEAD was `95c2ab7` with unrelated work in progress. Both arms used the same local archive with SHA-256 `b47fec513965795521e3db08655808180657b0fb719a0aa52bbbe060d99a02a4`.
- The tab was simulated. The supplied host instructions named the available playback check. The score, receipts, comparison audio, diagnostic and native playback attempts were real. The coordinator reviewed both sets of responses against the written criteria, with arm labels visible.
- Ten of 17 independent package probes flagged issues, including two bad audition examples and five search misses. They are separate from the model trials. The agents worked around the audition examples.
- Twelve scenarios are defined. Only the three above have model results in this pilot. The others have fixture checks only. No human listening or visible browser session was evaluated.

### Next experiment

Repeat the three cases with multiple fresh trials per arm and alternate which arm runs first. Add an unseen draft or History interaction to check whether the guidance generalizes. Review capability claims, recovery advice and draft preservation separately. For musical briefs, listen blind before revealing the guidance version. Keep musical comparisons separate from setup and command correctness.
