# Initialize a music project

**Only run projects you trust.** Building, previewing or rendering a local
score runs its TypeScript and imports with your account’s permissions.

Choose a title and an unused folder name. This example uses Night Ferry.

```sh
npx --yes --package=audiocode audiocode init night-ferry --json
```

The published CLI pins its exact AudioCode version in the project's package.json.
It uses npm installation and a lockfile, without repacking the installed runtime.
Use an exact version in the bootstrap package argument when selecting a release.
The multi-host package targets Node.js >=24 on macOS arm64/x64 and Linux
arm64/x64 (glibc >=2.35 and libstdc++6), with bundled native engines and companion.
Windows and Alpine/musl are unsupported. Consumers need no compiler.

A source-checkout invocation (such as node /path/to/audiocode/dist/cli.js init
night-ferry --json) uses a local packed snapshot instead of fetching an unpublished
version from npm. An explicit --package <tarball> also selects a local archive;
its build/docs identity must match the executing initializer. In these local
modes, keep .audiocode/audiocode.tgz alongside package-lock.json. Published-project
setup needs only its ordinary package.json and lockfile for dependency selection.

TypeScript 5.9.3, @types/node 24.10.1 and undici-types 7.16.0 ship inside the
AudioCode package. Generated projects depend only on AudioCode; npm run check
calls audiocode check, using its bundled compiler/declarations without fetching a
separate development toolchain. The checker respects the project's tsconfig and
adds bundled declarations to its effective type roots. No project code executes
during a typecheck. Generated typeRoots also expose the bundle to editors.
New scores use strict checking with `skipLibCheck` enabled. The compiler checks
your music against the installed types and skips checking the declarations
themselves. Set it to false in tsconfig.json to check those files too.

Local package preparation uses an owned temporary npm cache. Local-archive
installation uses a writable project cache and runs offline, so an inaccessible
shared cache and blocked registry cannot interfere with this path. For a published
version, installation prefers npm's configured cache; a cache-permission error
retries once using the project cache. An uncached registry release still requires
network access through the host's normal permissions. No global cache ownership
or permission changes are made. Published fetch timeout is 15 seconds with retries
disabled. Setup stages go to stderr and stdout retains its JSON result.

Failures contain recovery.action and recovery.args. Before setup metadata exists,
retry-init repeats the original initialization without --resume. After metadata
exists, resume preserves created files. Resolve the stated failure first; do not
retry ordinary init into a pending nonempty project. Each subprocess remains
bounded and cancellable.

Run audiocode init <folder> --json from an already installed package. The starter
is a four-bar sample-free groove with named kick, hats and bass. Init checks
TypeScript and native build before reporting ready. It does not render a final
WAV, start a server, create Git history or download samples.

### First preview

For a new song, follow `firstPreview` in a ready result. Its `recipe` path is
relative to `commandDirectory` and points to a runnable [two-bar sketch](recipes/sketch.ts).
Its ordered `steps` also appear in the generated AGENTS.md. Adapt the music to
the brief before opening the preview. Use [checked preview](topics/dev.md)
to check, build and open the sketch in one call. Confirm the title and enabled Play control.
Tell the listener they can press Play and loop it while you keep writing.
Use the same tab for private audition follow-up, sound design and arrangement.
On resume, preserve existing music. A pending install omits `firstPreview`.
Template 10 adds [live progress](topics/dev.md#keep-listeners-informed)
between saves. Send the first update after opening the preview. Template 11
asks the agent to [design the defining sound](topics/sound-design.md) in
that loop before extending a new track.

### Setup and recovery

Only new or empty real directories are accepted; existing content and symlinks
are refused. --no-install creates pending-install setup. --offline restricts npm
to available cache entries. Resume with the same initializer:

```sh
audiocode init night-ferry --resume --json
```

Resume preserves source and custom instructions, selected dependency and matching
build/docs identity. It uses npm ci with an existing lockfile, otherwise npm
install, with lifecycle scripts disabled. It checks the installed package and
starter before marking ready. Do not combine resume with no-install or package
replacement. A live setup lock returns INIT_BUSY; a dead owner's lock can recover
without killing another process. Source diagnostics remain visible and do not
cause replacement of authored music. Interrupted setup stays pending.

JSON success includes schemaVersion, projectRoot, state, packageVersion,
buildIdentity, docIdentity, templateVersion, createdPaths, commandDirectory and
nextCommands. Template 9 adds the first preview instructions. Treat nextCommands
as a command list and follow the editing order in firstPreview. exportCommand is separate and
only for an explicit export request. Initializer template 7 adds
`npm run audition -- 2 2` for a [two-bar comparison](topics/sound-design.md).
Resume still checks the original package and docs identity. Existing projects
can run the installed passage recipe directly. Guidance refresh leaves their
package scripts alone.

`npm run dev -- --check` opens the system browser after a successful build.
For an in-app tab use `npm run dev -- --check --no-open` and open its returned
URL in a visible host surface. A headless tab does not deliver a
human preview. Leave the preview alive for feedback; export only when requested.
Read [dev](topics/dev.md) for one-use links and instance ownership. The optional
[skill](skills.md) uses the same workflow; [guidance](guidance.md) updates existing
instructions through a reviewed plan without modifying authored projects.
