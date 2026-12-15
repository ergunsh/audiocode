# Limits and recovery

Unavailable exports: measure, explain, sweep, ab, catalog, inspection subpath,
fm, modal, additive, superSaw, reeseBass, pluck, bell, fx, follow,
ladder24, clean24, comb, wavetable, phasor, fold, bitcrush, rectify, mid, side.
Use admitted primitives/custom instruments and explicit render measurements.
A function in the v1 design is not evidence of availability in this package.
No plugin hosting, graphical music editing, hardware realtime audio or daemon.

[Custom Rust effects and HTML panels](dsp.md) are experimental. Use
`audiocode docs dsp` from the same version as your project. Keep the
generated processor with the score. Older engines may reject it.

Diagnostic -> recovery:
- DSP_BUILD_FAILED / INVALID_EFFECT: check the [toolchain, key order and
  processor limits](dsp.md#processor-limits-and-recovery).
- INVALID_CANVAS: check layout IDs, values and [panel bindings](dsp.md#reuse-a-panel).
- PROJECT_NOT_FOUND: name the entry or create audiocode.project.ts in cwd.
- INVALID_PROJECT_EXPORT: default-export the AudioProject, not master.
- MISSING_EXECUTION_CONTEXT: bind projectContext(import.meta.url).
- INVALID_UNIT_VALUE / UNIT_MISMATCH: use the declared finite typed unit/domain.
- DUPLICATE_ID: give independently authored values different IDs.
- UNKNOWN_PARAM: inspect instrument.parameters(); fix spelling and declared slot.
- UNSUPPORTED_ARCHITECTURE_OPTION: consult installed limits; e.g. use svf12.
- MISSING_SAMPLE: import WAV into the matching project root; retain assets/lock.
- MISSING_STRETCH_TARGET: supply clip duration or sourceTempo.
- UNBOUND_VOICE_CONTROL / AMBIGUOUS_CONTROL_SCOPE: bind inside a voice or scope
  separate control values explicitly.
- VOICE_OVERFLOW: shorten notes/releases or deliberately choose voice policy.
- RESOURCE_LIMIT: reduce requested duration/state/voice/clip complexity.
- MASTER_CONSTRAINT_VIOLATION: adjust authored levels or deliberate processing.
- ANALYSIS_RANGE_OUT_OF_BOUNDS: explicitly render a wider analysis capture first.
- ENGINE_NOT_BUILT: use a complete matching-host tarball; consumers should not
  need repository Cargo commands. Use macOS arm64/x64 or Linux arm64/x64
  (glibc >=2.35 and libstdc++6); Windows and Alpine/musl are unsupported.
- INVALID_CAPABILITY: the dev link was consumed or expired; request a fresh one
  with `audiocode dev-attach <project-file> --json` from the compatible running
  server. See [dev lifecycle](dev.md); preserve existing human listeners.
- DOCS_MISSING / DOCS_INVALID / DOCS_MISMATCH: reinstall the exact complete package;
  do not fall back to unrelated latest website docs. Keep authored music intact.

The current CLI may ignore unsupported flags. Use only the enumerated flags in
execution/dev. Registry characterize is ignored and must not be treated as
working. Typecheck ordinary source and execute real native output before claiming
an audible feature. Listening feedback remains separate from numerical checks.
