import { packagedEnginePath } from "./native-engine.js";
import { spawn } from "node:child_process";
import { constants, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { access, copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { basename, dirname, join, parse, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { firstPreview, guidanceBlock, guidanceTemplateVersion } from "./agent-guidance.js";
import { readAgentDocs } from "./agent-docs.js";
import { semanticHash } from "./canonical.js";
import { AudioCodeError } from "./units.js";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const metadataName = ".audiocode/init.json";
const archiveName = ".audiocode/audiocode.tgz";
const templateVersions = [13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3] as const;
interface InitState {
  schemaVersion: 1;
  templateVersion: typeof templateVersions[number];
  packageVersion: string;
  buildIdentity: string;
  docIdentity: string;
  dependency?: string;
  archiveIdentity?: string;
  state: "pending-install" | "ready";
  files: Record<string, string>;
}
export interface InitOptions { noInstall?: boolean; resume?: boolean; packagePath?: string; offline?: boolean }

function fail(code: string, message: string): never { throw new AudioCodeError(code, message); }
function plainPath(path: string): void {
  let current = parse(path).root;
  for (const part of path.slice(current.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    if (!existsSync(current)) {
      // existsSync follows dangling links; lstat is the authority for those too.
      try { if (lstatSync(current).isSymbolicLink()) fail("INIT_PATH", `symlink path is unsupported: ${current}`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      continue;
    }
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) fail("INIT_PATH", `expected a real directory, without symlinks: ${current}`);
  }
}
function fileHash(path: string): string { return semanticHash(readFileSync(path).toString("base64")); }
function saveState(root: string, state: InitState): void {
  const path = join(root, metadataName), temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(temporary, path);
}

async function command(executable: string, args: string[], cwd: string, timeout = 180_000, expectedExit = 0, cacheDirectory?: string): Promise<string> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(executable, args, { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, AUDIOCODE_ENGINE: "", ...(cacheDirectory ? { npm_config_cache: cacheDirectory } : {}), npm_config_update_notifier: "false", npm_config_progress: "false" } });
    let output = "", diagnostic = "", cancelled = false, timedOut = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => { cancelled = true; child.kill("SIGTERM"); killTimer = setTimeout(() => child.kill("SIGKILL"), 2_000); };
    process.once("SIGINT", stop); process.once("SIGTERM", stop);
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeout);
    const cleanup = (): void => { clearTimeout(timer); if (killTimer) clearTimeout(killTimer); process.off("SIGINT", stop); process.off("SIGTERM", stop); };
    child.stdout.on("data", (chunk: Buffer) => { output = (output + chunk.toString()).slice(-1_000_000); });
    child.stderr.on("data", (chunk: Buffer) => { diagnostic = (diagnostic + chunk.toString()).slice(-8_000); });
    child.on("error", error => { cleanup(); reject(new AudioCodeError("INIT_PREREQUISITE", `cannot run ${executable}: ${error.message}`)); });
    child.on("close", code => {
      cleanup();
      if (cancelled || timedOut) reject(new AudioCodeError(cancelled ? "INIT_CANCELLED" : "INIT_TIMEOUT", "setup interrupted"));
      else if (code !== expectedExit) reject(new AudioCodeError("INIT_SETUP_FAILED", `${executable} failed (${code})`, { diagnostic: diagnostic || output }));
      else resolveResult(output);
    });
  });
}

function generatedFiles(version: string, dependency: string, starter: string, guidance: string): Record<string, string> {
  return {
    "package.json": JSON.stringify({ name: "audiocode-music", version: "0.0.0", private: true, type: "module", scripts: {
      check: "audiocode check --json", build: "audiocode build audiocode.project.ts --json", dev: "audiocode dev audiocode.project.ts --reuse --json",
      audition: "node node_modules/audiocode/dist/agent-docs/recipes/passage.mjs audiocode.project.ts",
      export: "audiocode render master audiocode.project.ts --intent export --quality final --encoding wav-pcm24 --json", docs: "audiocode docs --json",
    }, dependencies: { audiocode: dependency } }, null, 2) + "\n",
    "tsconfig.json": JSON.stringify({ compilerOptions: {
      target: "ES2022", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true,
      skipLibCheck: true, allowImportingTsExtensions: true, types: ["node"],
      typeRoots: ["./node_modules/@types", "./node_modules/audiocode/node_modules/@types"],
    }, include: ["audiocode.project.ts", "music/**/*.ts"] }, null, 2) + "\n",
    "audiocode.project.ts": starter,
    ".gitignore": "node_modules/\n.audio/*\n!.audio/manifest.lock\n!.audio/assets/\n.audiocode/init.lock\n.audiocode/*.tmp\n",
    "AGENTS.md": "# Working on this music project\n\nRead README.md for setup and project commands.\n\n" + guidance,
    "README.md": `# Your AudioCode music project

Your agent opens an original 2–4 bar sketch as soon as it builds.
Press Play and use Loop song to hear it while your agent develops the
track in the same tab. Expand Working for the next musical change. Updated
means a new take is playable. Ready invites feedback. Ask for an export
when you want a file.

## Setup

AudioCode ${version} is pinned to ${dependency.startsWith("file:") ? "the included .audiocode/audiocode.tgz; keep this archive" : "its exact npm version"}.
Keep package.json and package-lock.json. Use Node.js 24 or newer on macOS
(Apple Silicon or Intel) or Linux (x64/arm64, glibc >=2.35 and libstdc++6).
Windows and Alpine/musl are unsupported. AudioCode includes the player
and audio engine for preview and export.
The package bundles TypeScript and Node declarations; npm run check uses them.
No separate compiler/type dependency download is needed.

If setup reports pending-install, rerun the original initializer with
init <this-folder> --resume. Local archive setup is offline with a writable
project cache. Published-version setup prefers npm's cache and needs registry
access on a cold cache; a cache-permission failure retries with a project cache. After setup, npm ci --ignore-scripts reproduces the lockfile.
No Git repository is created automatically.

## Make music

- Adapt audiocode.project.ts with your own music before opening the preview.
- npm run dev -- --check — check, build and open the first sketch in one call.
- npm run check — strictly check score code against the installed types.
  Set skipLibCheck to false in tsconfig.json to also check declaration files.
- npm run build — native compilation and diagnostics.
- npm run dev — start or reuse the companion and open your visible system browser.
  Press Play, listen and give your agent feedback. Keep the preview alive.
- npx --no-install audiocode progress "Shaping the bass" — share a brief update
  in the open preview. Use progress --done when the song is ready for feedback.
- npm run docs — discover installed capabilities.
- npx --no-install audiocode samples stock — find sounds and the offline browser.
- npm run audition -- 2 2 — hear two bars starting at bar 2. After an edit,
  run the returned compare command to hear both takes at matched loudness.
- npm run audition -- 2 2 --reference "track.wav" --at 30 — compare with a
  local passage starting at 30 seconds. MP3 and FLAC need ffmpeg on PATH.
- npm run audition -- 2 2 --inspect — see the available buses and inspect
  their levels over time. Add --bus main --band 20-120 to trace the bass.
- npm run export — final 24-bit WAV, only when you request an export.

For a visible in-app preview, the agent can run npm run dev -- --check --no-open, then
open the returned one-use URL in a visible host browser tab. A headless test tab
or screenshot is not a handoff. Ask for a fresh link with dev-attach if needed.

Source edits persist; companion trim, mute, solo, loops and seeking are temporary
listening choices. Imported assets and manifest.lock are authored inputs.
Never stop a borrowed server or close the human's preview during handoff.
`,
  };
}

/** The CLI owns setup; this is deliberately not part of the public audio SDK. */
export async function initializeProject(folder: string, options: InitOptions = {}): Promise<unknown> {
  try { return await initializeProjectImpl(folder, options); }
  catch (error) {
    if (!(error instanceof AudioCodeError) || !["INIT_SETUP_FAILED", "INIT_CANCELLED", "INIT_TIMEOUT", "INIT_PREREQUISITE"].includes(error.code)) throw error;
    const root = resolve(folder);
    const canResume = existsSync(join(root, metadataName));
    const recovery = { action: canResume ? "resume" : "retry-init", projectRoot: root,
      args: ["init", folder, ...(canResume ? ["--resume"] : []),
        ...(!canResume && options.packagePath ? ["--package", options.packagePath] : []),
        ...(options.offline ? ["--offline"] : []),
        ...(!canResume && options.noInstall ? ["--no-install"] : []), "--json"],
    };
    throw new AudioCodeError(error.code, `${error.message}; ${canResume ? "setup exists: resolve the reported prerequisite and resume" : "setup has not started: resolve the reported prerequisite and retry init without --resume"}`,
      { ...error.details, recovery });
  }
}

async function initializeProjectImpl(folder: string, options: InitOptions): Promise<unknown> {
  if (!folder || folder.length > 4096 || folder.includes("\0")) fail("INVALID_COMMAND", "audiocode init <folder> [--no-install] [--resume] [--offline] [--json]");
  if (Number(process.versions.node.split(".")[0]) < 24) fail("INIT_PREREQUISITE", "use Node.js 24 or newer with npm and the matching native AudioCode package");
  if (options.resume && options.noInstall) fail("INVALID_COMMAND", "--resume retries setup; omit --no-install");
  const root = resolve(folder);
  plainPath(root);
  const docs = await readAgentDocs();
  const native = packagedEnginePath(packageRoot);
  try { await access(native, constants.X_OK); } catch { fail("INIT_PREREQUISITE", "the installed package lacks an executable native engine; reinstall the complete host-compatible package"); }
  try {
    const probe = JSON.parse(await command(native, [], packageRoot, 15_000, 1)) as { error?: { code?: string } };
    if (probe.error?.code !== "INVALID_COMMAND") fail("INIT_PREREQUISITE", "native engine probe did not identify a compatible AudioCode executable");
  } catch (error) { fail("INIT_PREREQUISITE", `native executable cannot run on this host; install a host-compatible package: ${error instanceof Error ? error.message : String(error)}`); }
  const prerequisiteRoot = await mkdtemp(join(tmpdir(), "audiocode-init-prerequisite-"));
  try { await command("npm", ["--version"], prerequisiteRoot, 15_000); } finally { await rm(prerequisiteRoot, { recursive: true, force: true }); }
  // No source evaluation or dependency install is allowed before path/collision checks.
  if (!options.resume && existsSync(root) && readdirSync(root).length) fail("INIT_COLLISION", "target is not empty; choose an empty folder, or use --resume for a project created by this initializer");
  let state: InitState;
  if (options.resume) {
    if (options.packagePath) fail("INVALID_COMMAND", "--resume preserves the original package; do not combine it with --package");
    plainPath(join(root, ".audiocode"));
    for (const name of [metadataName, "package.json", "tsconfig.json", "audiocode.project.ts"]) {
      const path = join(root, name);
      if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) fail("INIT_CONFLICT", `resume requires an ordinary existing file: ${name}`);
    }
    try { state = JSON.parse(readFileSync(join(root, metadataName), "utf8")) as InitState; } catch { fail("INIT_CONFLICT", "unreadable setup metadata; preserve authored files and install manually"); }
    if (!state || typeof state !== "object" || state.schemaVersion !== 1 || !templateVersions.includes(state.templateVersion) || state.buildIdentity !== docs.manifest.buildIdentity || state.docIdentity !== docs.manifest.docIdentity) fail("INIT_CONFLICT", "setup identity changed; use the original initializer/package, or install manually without overwriting source");
    let pkg: { dependencies?: { audiocode?: string } };
    try { pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as typeof pkg; } catch { fail("INIT_CONFLICT", "package.json is invalid; repair it before resuming setup"); }
    const dependency = state.templateVersion === 3 ? "file:.audiocode/audiocode.tgz" : state.dependency;
    if (dependency === "file:.audiocode/audiocode.tgz") {
      const archive = join(root, archiveName);
      if (!existsSync(archive) || !lstatSync(archive).isFile() || lstatSync(archive).isSymbolicLink()
        || state.archiveIdentity !== fileHash(archive)) fail("INIT_CONFLICT", "local package archive changed; preserve the project and select the matching initializer");
    } else if (dependency !== docs.manifest.packageVersion) fail("INIT_CONFLICT", "registry dependency does not match this initializer");
    if (!pkg || typeof pkg !== "object" || pkg.dependencies?.audiocode !== dependency) fail("INIT_CONFLICT", "AudioCode dependency changed; resume refuses to replace it");
  } else {
    const temporary = await mkdtemp(join(tmpdir(), "audiocode-init-"));
    try {
      // Installed npm packages pin their published version. Checkout/explicit archive
      // initialization retains local bytes, so an unpublished build never resolves
      // an unrelated registry package with the same name/version.
      const local = options.packagePath !== undefined || existsSync(join(packageRoot, "packages/sdk/src/project-init.ts"));
      const dependency = local ? "file:.audiocode/audiocode.tgz" : docs.manifest.packageVersion;
      let archive: string | undefined;
      if (options.packagePath) archive = resolve(options.packagePath);
      else if (local) {
        const packed = JSON.parse(await command("npm", ["pack", packageRoot, "--ignore-scripts", "--json", "--pack-destination", temporary], temporary, 180_000, 0, join(temporary, "npm-cache"))) as { filename: string }[];
        if (packed.length !== 1 || basename(packed[0]!.filename) !== packed[0]!.filename) fail("INIT_PACKAGE", "npm pack did not return one package archive");
        archive = join(temporary, packed[0]!.filename);
      }
      // Stage the archive before writing any project file. Installation verifies its build identity.
      if (archive) await copyFile(archive, join(temporary, "runtime.tgz"));
      const contents = generatedFiles(docs.manifest.packageVersion, dependency, await readFile(join(docs.root, "recipes/groove.ts"), "utf8"), guidanceBlock({ packageVersion: docs.manifest.packageVersion, buildIdentity: docs.manifest.buildIdentity, docIdentity: docs.manifest.docIdentity, nativeIdentity: fileHash(native), templateVersion: guidanceTemplateVersion }));
      state = { schemaVersion: 1, templateVersion: templateVersions[0], packageVersion: docs.manifest.packageVersion, buildIdentity: docs.manifest.buildIdentity,
        docIdentity: docs.manifest.docIdentity, dependency, ...(archive ? { archiveIdentity: fileHash(join(temporary, "runtime.tgz")) } : {}), state: "pending-install",
        files: Object.fromEntries(Object.entries(contents).map(([name, content]) => [name, semanticHash(content)])) };
      // Synchronous exclusive writes finish as one turn; signals cannot leave a half-authored template.
      const created: string[] = [];
      plainPath(root);
      if (!existsSync(root)) mkdirSync(root, { recursive: true });
      if (readdirSync(root).length) fail("INIT_COLLISION", "target changed during preparation; no project files were written");
      try { mkdirSync(join(root, ".audiocode")); } catch { fail("INIT_COLLISION", "another initializer or file owns .audiocode; nothing was overwritten"); }
      try {
        for (const [name, content] of Object.entries(contents)) { writeFileSync(join(root, name), content, { flag: "wx" }); created.push(name); }
        if (archive) { writeFileSync(join(root, archiveName), readFileSync(join(temporary, "runtime.tgz")), { flag: "wx" }); created.push(archiveName); }
        writeFileSync(join(root, metadataName), JSON.stringify(state, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      } catch (error) {
        for (const name of created.reverse()) {
          const path = join(root, name);
          // Only remove bytes written by this call; retain any concurrent replacement.
          if (!lstatSync(path).isSymbolicLink() && (name === archiveName ? fileHash(path) === state.archiveIdentity : semanticHash(readFileSync(path, "utf8")) === state.files[name])) rmSync(path);
        }
        try { rmSync(join(root, ".audiocode"), { recursive: false }); } catch { /* preserve concurrent content */ }
        throw new AudioCodeError("INIT_COLLISION", `exclusive template write failed: ${String(error)}; unrelated content preserved`);
      }
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }
  if (!options.noInstall) {
    // npm and native output must stay inside this project on resumed setup too.
    for (const name of ["node_modules", ".audio", "package-lock.json", "npm-shrinkwrap.json", "tsconfig.json", "audiocode.project.ts"]) {
      try { if (lstatSync(join(root, name)).isSymbolicLink()) fail("INIT_CONFLICT", `setup refuses a symlink at ${name}`); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    const lock = join(root, ".audiocode/init.lock");
    if (existsSync(lock)) {
      if (lstatSync(lock).isSymbolicLink()) fail("INIT_CONFLICT", "setup lock must not be a symlink");
      const pid = Number(readFileSync(lock, "utf8"));
      if (!Number.isSafeInteger(pid) || pid <= 0) fail("INIT_BUSY", "invalid setup lock; inspect .audiocode/init.lock before retrying");
      let live = true;
      try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") live = false; }
      if (live) fail("INIT_BUSY", "another setup process may own this project; wait before retrying");
      rmSync(lock);
    }
    try { writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 }); } catch { fail("INIT_BUSY", "another initializer acquired the project"); }
    try {
      state.state = "pending-install"; saveState(root, state);
      const local = state.archiveIdentity !== undefined;
      const cache = join(root, ".audio/npm-cache");
      plainPath(cache);
      const installArgs = [existsSync(join(root, "package-lock.json")) ? "ci" : "install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline", "--fetch-retries=0", "--fetch-timeout=15000", ...(options.offline || local ? ["--offline"] : [])];
      process.stderr.write(`[audiocode init] Installing ${local ? "the complete local package offline" : "the pinned npm package"}…\n`);
      try { await command("npm", installArgs, root, 180_000, 0, local ? cache : undefined); }
      catch (error) {
        const diagnostic = error instanceof AudioCodeError ? String(error.details?.diagnostic ?? "") : "";
        if (local || !(error instanceof AudioCodeError) || error.code !== "INIT_SETUP_FAILED"
          || !/EACCES|EPERM/.test(diagnostic) || !/cache|_logs/.test(diagnostic)) throw error;
        process.stderr.write("[audiocode init] npm cache is not writable; retrying once with the project cache.\n");
        await command("npm", installArgs, root, 180_000, 0, cache);
      }
      process.stderr.write("[audiocode init] Checking the installed starter…\n");
      const installedCli = join(root, "node_modules/audiocode/dist/cli.js");
      const installed = JSON.parse(await command(process.execPath, [installedCli, "docs", "--json"], root)) as { buildIdentity?: string; docIdentity?: string };
      if (installed.buildIdentity !== state.buildIdentity || installed.docIdentity !== state.docIdentity) fail("INIT_PACKAGE_MISMATCH", "installed archive differs from the initializer; preserve source and use the matching package");
      await command(process.execPath, [installedCli, "check", "--json"], root);
      await command(process.execPath, [installedCli, "build", "audiocode.project.ts", "--json"], root);
      state.state = "ready"; saveState(root, state);
    } finally { rmSync(lock, { force: true }); }
  }
  return { ok: true, schemaVersion: 1, projectRoot: root, state: options.noInstall ? "pending-install" : state.state, packageVersion: state.packageVersion,
    buildIdentity: state.buildIdentity, docIdentity: state.docIdentity, templateVersion: state.templateVersion,
    createdPaths: options.resume ? [] : [...Object.keys(state.files), ...(state.archiveIdentity ? [archiveName] : []), metadataName].map(name => join(root, name)),
    ...(options.noInstall ? {} : { firstPreview }),
    nextCommands: [...(options.noInstall ? ["npm install --ignore-scripts"] : []), "npm run docs", "npm run check", "npm run build", "npm run dev"],
    workflow: options.noInstall ? "Finish setup with the original initializer and --resume before composing."
      : "Open the first original sketch before auditioning or arranging. Continue in the same preview. Export only when requested.",
    exportCommand: "npm run export", commandDirectory: root };
}
