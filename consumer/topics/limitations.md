# Limits and recovery

Unavailable exports: measure, explain, sweep, ab, catalog, inspection subpath,
fm, modal, additive, superSaw, reeseBass, pluck, bell, fx, follow,
ladder24, clean24, comb, wavetable, phasor, fold, bitcrush, rectify, mid, side.
Use admitted primitives/custom instruments and explicit render measurements.
A function in the v1 design is not evidence of availability in this package.
No plugin hosting, graphical music editing, hardware realtime audio or daemon.

Diagnostic -> recovery:
- DSP_BUILD_FAILED / INVALID_EFFECT: check [custom processor requirements](dsp.md#processor-limits-and-recovery)
  or the [built-in effect parameters](mixing.md#built-in-effects).
- INVALID_CANVAS: check layout IDs, values and [panel bindings](panels.md#bind-a-panel).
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

Run `audiocode render --help` for supported flags. Unknown or repeated render
flags fail before the project loads. Other commands may ignore unsupported
flags, so check each command's help. The registry's `characterize` import
option is deprecated and ignored. Use `render(...).measurements` with analysis
or export intent. Typecheck ordinary source and execute real native output
before claiming an audible feature. Listening feedback remains separate from
numerical checks.
