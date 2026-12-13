# Adopt or refresh project guidance

Use the AudioCode CLI installed in the project, including a hoisted installation.
The project needs package.json and its selected complete AudioCode package. No
registry download, music evaluation or dependency update occurs during planning.

```sh
npx --no-install audiocode guidance plan . --json
```

Review the returned exact before/after text and diff. `planId` binds the project
root, current instruction bytes, proposed block and installed identities. Apply
only that reviewed plan:

```sh
npx --no-install audiocode guidance apply . --expect <planId> --json
```

The plan is read-only. Apply manages one marked AudioCode block in AGENTS.md.
For an existing project without the block, it appends current guidance, preserving
all existing text. In initialized projects the same block already exists.
Refresh changes only that block; surrounding custom instructions remain intact.
Music, assets, configuration, package.json, package-lock.json and init provenance
are never updated by this command. Development startup never refreshes guidance.

A matching block yields `unchanged`. A changed file or installed identity makes a
reviewed plan stale: `GUIDANCE_CONFLICT` requires a new plan. Customized, malformed
or duplicate managed blocks are preserved and refused; reconcile their contents
manually. Symlinked project directories or managed files are unsupported. Managed
files must be ordinary UTF-8 text within the bounded file-size limit (1 MB for instructions; 16 MB for the recovery journal).

Plans compare package/build/docs/native/template identity. Corrupt or mismatched
installed docs fail before a proposal is produced; reinstall the matching complete
package. Invoke the project's own CLI if `GUIDANCE_PACKAGE_MISMATCH` occurs.
Optional skills are checked separately at an explicit path:

```sh
npx --no-install audiocode guidance plan . --skill .agents/skills/audiocode --json
```

Use the same `--skill` argument when applying that plan. An incompatible skill is
reported, never silently rewritten. Preserve custom skills; for an unchanged
managed copy, explicitly remove it, install it from the intended package and check
it using the [skill lifecycle](skills.md), then plan again. Omitting `--skill`
means optional skill compatibility was not checked.

## Interruption and rollback

The latest transaction is retained in `.audiocode/guidance-transaction.json`.
Keep this private local recovery file intact until satisfied. A pending transaction
must finish or roll back before another plan. Retry the same apply with its planId
after interruption; it accepts only the exact recorded before/after content.
A live writer returns `GUIDANCE_BUSY`; wait for it. Dead-owner locks recover on
retry. Invalid locks or changed transaction files require manual inspection.

```sh
npx --no-install audiocode guidance rollback . --expect <planId> --json
```

Rollback restores the exact prior AGENTS.md or its prior absence. It refuses to
overwrite edits made since apply. Repeated rollback is unchanged. Only the latest
transaction is retained; a later applied update replaces the rollback point.
These commands do not migrate music or dependencies. Unsupported actions such as
`guidance migrate` return `GUIDANCE_MIGRATION_UNSUPPORTED` with the manual path:
checkpoint authored work, explicitly select/install a complete intended package,
review its installed limitations, run TypeScript/native build/export checks, then
plan a guidance refresh. No historical or published-version compatibility is implied.
