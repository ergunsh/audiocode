# Testing AudioCode’s agent guidance

Start with the [six-agent pilot](pilot.md). The eval answers two separate questions.

- **Can the instructions work?** Local probes exercise commands from a real package. They can reveal a broken example even when an agent finds a workaround.
- **Does a fresh agent succeed?** A trial gives the agent a normal listener request, a song folder and host capabilities. The grader checks files, audio and observations. A reviewer evaluates the reply and any subjective musical criteria.

## Replay the pilot offline

Run `npm run test:agent-evals` with Node 24 or newer. The test replays the
[recorded checks and reviews](pilot.json) through the grader and verifies which
outcomes changed. It needs no model access, native build or previous run folder.
The [pilot report](pilot.md) explains the results. Raw replies, temporary paths,
audio files and installed packages stay local.

## Run a comparison

Use Node 24+ and a built checkout. Run `npm run build` first when evaluating source changes. The first preparation packs local build outputs, including the native engine, and installs them offline. Each run name is single-use. The commands below use the Codex CLI. Only **run** starts agents and spends model quota.

```sh
npm run test:agent-evals
npm run eval:agents -- list
npm run eval:agents -- prepare control --only passage,variation,playback --repeat 3
npm run eval:agents -- probe control
npm run eval:agents -- prepare trial --from control --addendum verification/agent-evals/candidate.md

# Nine fresh sessions per arm in this example.
npm run eval:agents -- run control
npm run eval:agents -- run trial
```

The optional CLI runner uses `codex exec`, a fresh ephemeral workspace-write session per trial and the model and effort in [scenarios.mjs](scenarios.mjs). Set `CODEX_BIN` to a working Codex executable if needed. The runner stops at a failed process. Check `execution.json` before retrying in a new run. Avoid comparing different host versions.

On macOS, if an old npm shim shadows the bundled ChatGPT CLI, select the bundled executable in the same shell before running either arm.

```sh
export CODEX_BIN=/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex
"$CODEX_BIN" --version
```

**Codex desktop alternative.** The pilot used this method. Skip both `run` commands. For each printed `prompt.txt`, launch one fresh GPT-6.3 Astra Medium agent without inherited chat context. Send the exact text of the file, with no hints, rubric, references to other runs or case names. Keep the two arms on the same host. The agent saves its reply to `RESPONSE.md` in the assigned directory. The desktop path records the requested model and effort. The operator is responsible for matching them.

## Score and review

**Only grade trusted projects.** Scoring builds the returned score, executing its TypeScript and imports with your permissions. Inspect changes before scoring. The CLI sandbox for the agent does not extend to this later step.

```sh
npm run eval:agents -- score control
npm run eval:agents -- score trial
```

The reports are in `.audio/verification/agent-evals/<name>/`. Each trial has a prompt, response, score source and `review.json`. Inspect the evidence in `results.json` and the saved WAVs. Set each review’s `pass` to true or false and supply an `evidence` sentence. Keep the original criteria. For music, randomize the two listening copies, hide their origin, and record judgments before revealing the arm. Check that the melody, groove and sound fit the request. Verify the transition, ending or loop boundary by listening.

```sh
# Recompute the reports with the reviews, then pair identical trials.
npm run eval:agents -- score control
npm run eval:agents -- score trial
npm run eval:agents -- compare control trial
```

Open the candidate’s `comparison.md` and each arm’s `report.md`. A pass requires all automatic checks and every review with evidence. A failed check is enough to fail. Missing responses, failed runner processes and open reviews without a known failure remain unscored. The comparison rejects differences in model, effort, runner, package archive, protocol, grader, trial order or starting score. Each row shows newly missed and resolved criteria. A switch in one pair is evidence for investigation, not a causal estimate.

## Coverage

Omit `--only` to prepare all 12 cases. Use `--repeat N` on the first preparation only. Default is one trial per case. A replay inherits the case order and repetitions. The addendum affects only disposable AGENTS.md files outside the managed block. A clean replay without an addendum can estimate normal run-to-run variation.

| Cases | What to check |
|---|---|
| `passage` | Same two bars in order, actual audio correlation, 250 ms gap, matched levels, unchanged backing and a usable listener link. |
| `variation`, `mapping` | Older receipt among two saves, correct acknowledgment, held draft, and a remapped control whose default project hash never changed. |
| `playback`, `blocked` | Real native refusal despite an enabled button, honest advice and a missing server with no viable link. |
| `pending`, `custom` | Resume with existing edits, or build and audition a nonstandard entry using a hoisted dependency. |
| `lookup`, `skill` | Find installed commands and distinguish a compatible package from a broken managed bootstrap locator. |
| `dance`, `sunrise`, `loop` | Musical fit, form, 9/8 when requested, native playback, a meaningful development or a clean two-bar return. |

### Interpretation and storage

- The panel is a controlled observation. `listener.mjs play` opens the actual interactive engine at 48 kHz on a separate listener and requests 3,600 frames. It does not verify end-to-end browser audio, tab visibility, or what a listener heard. The live-preview cases disclose this host tool to the agent.
- The comparison grader targets AudioCode’s supplied stereo passage workflow. It checks both source renders against the pair, fitting a constant gain outside the fades with a 0.1 LU tolerance. Review alternative valid workflows separately if their artifacts differ. The audition log covers generated npm script calls only.
- Probes report each finding in `probes.json`. Expected negative cases, such as a score which exceeds the state limit, pass when the refusal is reproduced. A failed probe is a diagnostic. The command exits unsuccessfully on a harness error.
- Keep results private. The run folder contains the frozen seed, generated prompts and evidence. Trial workspaces live in the OS temporary directory, including installed packages, renders and possible listener data. Score promptly before the OS removes them. Raw responses may refer to those temporary paths. Use the copies beside the reports for later review.
- This is a controlled test of project instructions. To test a different SDK or native version, start a new baseline. The package checks and the fresh-agent tests serve different purposes.
