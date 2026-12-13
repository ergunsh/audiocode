# Optional AudioCode skill

Music projects work with the ordinary CLI and AGENTS.md without a plugin or skill.
For the optional shared bootstrap/authoring procedure, run `audiocode skill --json`
from the chosen installed AudioCode package. It returns the packaged entry and
identities without installing anything.

Install into an explicit chosen directory:

```sh
audiocode skill install .agents/skills/audiocode --json
audiocode skill check .agents/skills/audiocode --json
```

This project-local Codex location follows the host's
[documented skill discovery](https://learn.chatgpt.com/docs/build-skills).
Invoke `$audiocode` in Codex, or explicitly give another capable agent the installed
SKILL.md. Other hosts are not qualified simply because they can read Markdown.
A directory outside the project is also supported when explicitly supplied;
AudioCode never chooses a global location or edits global agent configuration.
Starting playback or running init does not install a skill.

The installer copies one maintained procedure and its thin Codex reference, plus
skill-install.json containing its package/build/doc identity, exact CLI locator
and file ownership. The procedure delegates scaffolding to init, discovers current
API through docs, and uses dev --reuse/dev-attach. It contains no copied API catalog
or alternate setup implementation. The CLI locator allows bootstrap before a
project exists. Existing projects use their own local CLI and check compatibility.
Keep the originating package available; a moved/missing locator requires selecting
an explicitly installed matching package, not downloading latest automatically.

Install accepts a new/empty directory or an unchanged same-version managed copy.
Existing unrelated files, symlinks, customized skill text or mismatched identities
are refused. Repeated matching installation is unchanged. Interrupted installation
can resume through the same install command; its journal only fills missing owned
files and preserves anything that conflicts. Check detects stale/missing/incomplete
copies and mismatched packages before the procedure performs authoring/setup.

Remove an unchanged managed copy explicitly:

```sh
audiocode skill remove .agents/skills/audiocode --json
```

Only the recorded skill files and empty skill directory are removed. Parent
folders, project AGENTS.md, music, package files and unrelated host configuration
remain untouched. Custom or additional files cause a conflict and are preserved.
An interrupted removal can retry; its journal tracks the removing state. Reinstall
is explicit after removal; reviewed project instruction updates use the [guidance workflow](guidance.md). No source migration or automatic dependency upgrade occurs here.

For a new song the first handoff follows the first successful check and
build of an original 2–4 bar idea. Keep the same tab open while composing,
auditioning and refining. See [first preview](initialization.md#first-preview).

Codex handoff resolves the host's actual in-app browser tools at runtime; AudioCode
returns portable connection data. The default handoff opens a visible in-app tab or, with ordinary dev, the system
browser. A headless check is not a preview. Only when visible opening is blocked
is the fallback a fresh URL and manual Open/Play instructions with the missing
observation stated. Borrowed
human servers survive cleanup. Actual listening is separate from visual/numerical
playback evidence. The installed companion supports this workflow; browser observations and human
listening are separate acceptance evidence.
