import { packagedEnginePath } from "./native-engine.js";
import { lstatSync, readFileSync, writeFileSync, renameSync, unlinkSync, mkdirSync, realpathSync } from "node:fs";
import { dirname, join, parse, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findPackageJSON } from "node:module";
import { randomUUID } from "node:crypto";
import { readAgentDocs } from "./agent-docs.js";
import { agentSkill } from "./agent-skill.js";
import { semanticHash } from "./canonical.js";
import { AudioCodeError } from "./units.js";

const start = "<!-- audiocode:guidance ";
const end = "<!-- /audiocode:guidance -->";
const journalName = ".audiocode/guidance-transaction.json";
const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const guidanceTemplateVersion = 16;
export interface GuidanceIdentity { packageVersion: string; buildIdentity: string; docIdentity: string; nativeIdentity: string; templateVersion: number }
interface Metadata extends GuidanceIdentity { schemaVersion: 1; bodyHash: string }
interface Transaction { schemaVersion: 1; planId: string; root: string; before: string | null; after: string; identity: GuidanceIdentity; skill: unknown; state: "pending" | "applied" | "rolled-back" }
export interface GuidanceOptions { expected?: string; skill?: string }
function fail(code: string, message: string): never { throw new AudioCodeError(code, message); }
const encode = (value: unknown): string => JSON.stringify(value, null, 2) + "\n";
function directory(path: string): void {
  let current = parse(path).root;
  for (const part of path.slice(current.length).split(/[\\/]/).filter(Boolean)) {
    current = join(current, part);
    try { const stat = lstatSync(current); if (!stat.isDirectory() || stat.isSymbolicLink()) fail("GUIDANCE_PATH", `expected a real directory without symlinks: ${current}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }
}
function read(path: string, limit = 1_000_000): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > limit) fail("GUIDANCE_CONFLICT", `expected an ordinary bounded file: ${path}`);
    const bytes = readFileSync(path), text = bytes.toString("utf8");
    if (!Buffer.from(text).equals(bytes)) fail("GUIDANCE_CONFLICT", `non-UTF-8 content is preserved: ${path}`);
    return text;
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
function atomic(path: string, content: string): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
  try { renameSync(temporary, path); } finally { try { unlinkSync(temporary); } catch { /* rename consumed it */ } }
}
// Keep the first actions identical in init JSON and managed project instructions.
export const firstPreview = {
  recipe: "node_modules/audiocode/dist/agent-docs/recipes/sketch.ts",
  steps: [
    "For a new song, write an original 2–4 bar sketch in audiocode.project.ts. Set export const songTitle. Preserve existing music on resume.",
    "Start the visible preview in one call. Use --check for type check and native build. Fix errors and retry.",
    "For an in-app tab run node_modules/.bin/audiocode dev audiocode.project.ts --check --reuse --json --no-open and open its one-use URL with visible: true. Otherwise npm run dev -- --check opens the system browser.",
    "Confirm the song and enabled Play control. Tell the listener they can press Play and loop the sketch.",
    "Keep the same tab and server running. Continue without waiting for feedback. Send a short musical update with npx --no-install audiocode progress before you audition. For a new track, design the sound of the defining part in this loop before extending the arrangement.",
  ],
} as const;

export function guidanceBody(): string {
  return `## Installed AudioCode guidance

Only run trusted projects. A local score and its imports run with the
user’s permissions. Review unfamiliar code and scripts before running them.

### First preview

Write music in TypeScript. Export only on request.
For a new song, open the sketch before private auditions, sample design or full arrangement.
Adapt the starter or \`${firstPreview.recipe}\` with a rhythm or
motif from the brief. Use simple instruments and only the lookups needed
for these bars. Never present unchanged example music.

${firstPreview.steps.map((step, i) => `${i + 1}. ${step}`).join("\n")}

Avoid consuming the link in a headless check. For permission failures use the
host's permission request and retry. If blocked, explain why and give a fresh
link from \`dev-attach <entry> --json\`. Never stop a borrowed server or close
the human's tab. The listener presses Play. Mix and solo controls are temporary.

### Keep the listener informed

Immediately after opening the preview, run
\`npx --no-install audiocode progress "Adding a lower pulse under the drums"\`
with your own one-line description of the next musical change. Repeat
at meaningful milestones between saves, including on later requests.
Updates expire after two minutes. Use musical language, no technical logs.
With each audible revision, set \`export const takeNote\` to what changed
and where to listen. Once the final revision is playable and checked, run
\`npx --no-install audiocode progress --done\`. Keep composing if progress
is unavailable. Never delay opening the preview to send progress.

### Develop the track in the open preview

Use this project's installed CLI. Run \`npx --no-install audiocode docs --json\`
and look up only the topics or symbols you need. For a new track, read
\`npx --no-install audiocode docs sound-design --json\`. Choose the part
someone would recognize and decide how it should feel from the brief.
Build a voice for it with synthesis or shape sampled layers into a new
sound. Give it a distinct attack, body or movement. Compare it with the
sketch over the same bars, then refine it in the mix. Keep stock sounds
that fit. Find ingredients with \`npx --no-install audiocode samples stock\`
and import them with \`samples add\`. Respect requested sounds and samples.
Name the parts the listener can point to. Save playable revisions, check
and build again, and verify the same preview updates.

Start with built-in effects. If they cannot produce the requested sound,
look up experimental custom DSP with \`npx --no-install audiocode docs dsp --json\`.

Listen to a representative passage in stereo with \`npm run audition -- 1 2\`.
For faster auditions run \`node node_modules/audiocode/dist/agent-docs/recipes/passage.mjs audiocode.project.ts 1 2\` and pass the returned \`wav\` to your audio tool in the same call.
When the listener provides a local reference, compare a similar section at
matched loudness with \`--reference "track.wav" --at 30\` (seconds).
Use \`--inspect\` to investigate balance and timing, then try one change and
run the returned compare command. Keep what works. Choose by ear and offer
the short comparison when taste matters. Say what you heard or measured.

### Revise with the listener

Make a specific requested edit directly. For an open-ended revision or a
request for options, read \`npx --no-install audiocode docs foundations --json\`.
Update \`auditionCanvas\` in the same song and preview. Focus on one musical
question. Offer two or three named starting points over the same bars.
Let the listener combine them. Use knobs for amounts, a pad for two related
parameters or steps for rhythm. Pair controls with a useful view, such as
a waveform for hat accents, an envelope for echoes or Arrangement for form.
For a custom gesture over existing controls, see the experimental Canvas
panels in \`npx --no-install audiocode docs panels --json\`.
Keep accepted decisions fixed and leave open questions adjustable.
Retire unrelated controls and old presets.

Let the listener play and **Save variation**. Only when asked to keep it, read
\`npx --no-install audiocode canvas <file> --json\`. Check the project, source
hash, passage and chosen values before acknowledging and applying the receipt.

Save requested changes in source and check the same preview updates.
For a requested export, run \`npm run export -- --summary\` and report the WAV
and measurements.

To refresh these instructions, review \`guidance plan . --json\` before using
\`guidance apply . --expect <planId> --json\`. Preserve custom instructions,
authored music and assets. Skills are optional.
`;
}
export function guidanceBlock(identity: GuidanceIdentity): string {
  const body = guidanceBody();
  const metadata: Metadata = { schemaVersion: 1, ...identity, bodyHash: semanticHash(body) };
  return `${start}${JSON.stringify(metadata)} -->\n${body}${end}\n`;
}
function split(text: string): { prefix: string; suffix: string; metadata: Metadata | null } {
  const a = text.indexOf(start), b = text.indexOf(end);
  if (a === -1 && b === -1 && text.includes("audiocode:guidance")) fail("GUIDANCE_CONFLICT", "unrecognized managed guidance marker; preserve and resolve manually");
  if (a === -1 && b === -1) return { prefix: text + (text && !text.endsWith("\n") ? "\n" : "") + (text ? "\n" : ""), suffix: "", metadata: null };
  if (a < 0 || b < a || text.indexOf(start, a + start.length) !== -1 || text.indexOf(end, b + end.length) !== -1) fail("GUIDANCE_CONFLICT", "malformed or duplicate managed blocks; preserve custom instructions and resolve manually");
  const headerEnd = text.indexOf(" -->\n", a);
  if (headerEnd < a || headerEnd > b) fail("GUIDANCE_CONFLICT", "invalid managed guidance header");
  let metadata: Metadata;
  try { metadata = JSON.parse(text.slice(a + start.length, headerEnd)) as Metadata; } catch { fail("GUIDANCE_CONFLICT", "invalid managed guidance metadata"); }
  if (!metadata || metadata.schemaVersion !== 1 || !Number.isSafeInteger(metadata.templateVersion)
    || ![metadata.packageVersion, metadata.buildIdentity, metadata.docIdentity, metadata.nativeIdentity, metadata.bodyHash].every(v => typeof v === "string")
    || metadata.bodyHash !== semanticHash(text.slice(headerEnd + 5, b))) fail("GUIDANCE_CONFLICT", "customized or invalid managed block; preserve it and resolve manually before refreshing");
  return { prefix: text.slice(0, a), suffix: text.slice(b + end.length + (text[b + end.length] === "\n" ? 1 : 0)), metadata };
}
function transaction(root: string): Transaction | null {
  const raw = read(join(root, journalName), 16_000_000);
  if (raw === null) return null;
  let t: Transaction;
  try { t = JSON.parse(raw) as Transaction; } catch { fail("GUIDANCE_CONFLICT", "invalid guidance transaction; inspect journal without discarding authored work"); }
  if (!t || t.schemaVersion !== 1 || t.root !== root || typeof t.planId !== "string" || (t.before !== null && typeof t.before !== "string") || typeof t.after !== "string" || !t.identity || !Object.hasOwn(t, "skill")
    || ![t.identity.packageVersion, t.identity.buildIdentity, t.identity.docIdentity, t.identity.nativeIdentity].every(v => typeof v === "string") || !Number.isSafeInteger(t.identity.templateVersion) || !["pending", "applied", "rolled-back"].includes(t.state)
    || semanticHash({ schemaVersion: 1, root: t.root, before: t.before, after: t.after, identity: t.identity, skill: t.skill }) !== t.planId) fail("GUIDANCE_CONFLICT", "invalid guidance transaction schema");
  return t;
}
function lock(root: string): () => void {
  const path = join(root, ".audiocode/guidance.lock");
  const existing = read(path);
  if (existing !== null) {
    const pid = Number(existing);
    if (!Number.isSafeInteger(pid) || pid <= 0) fail("GUIDANCE_BUSY", "invalid lock; inspect .audiocode/guidance.lock before retrying");
    try { process.kill(pid, 0); fail("GUIDANCE_BUSY", "another guidance process owns the project; retry after it exits"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    if (read(path) !== existing) fail("GUIDANCE_BUSY", "guidance ownership changed; retry");
    unlinkSync(path);
  }
  try { writeFileSync(path, String(process.pid), { flag: "wx", mode: 0o600 }); } catch { fail("GUIDANCE_BUSY", "another guidance process acquired the project"); }
  return () => { if (read(path) === String(process.pid)) unlinkSync(path); };
}
/** CLI-only managed instructions; never evaluates or migrates music. */
export async function agentGuidance(action = "plan", folder = ".", options: GuidanceOptions = {}): Promise<unknown> {
  if (!["plan", "apply", "rollback"].includes(action)) fail("GUIDANCE_MIGRATION_UNSUPPORTED", "guidance supports plan/apply/rollback only. Checkpoint authored work, explicitly install the intended complete package, review installed limitations, run check/build/export, then plan guidance refresh. Source/dependency migration is manual.");
  if (action !== "plan" && !options.expected) fail("INVALID_COMMAND", "review guidance plan first; apply/rollback requires --expect <planId>");
  if (action === "plan" && options.expected) fail("INVALID_COMMAND", "--expect is for apply/rollback, not plan");
  const root = resolve(folder); directory(root); directory(join(root, ".audiocode"));
  if (read(join(root, "package.json")) === null) fail("GUIDANCE_PROJECT", "choose an existing project with package.json and an installed AudioCode dependency");
  const path = join(root, "AGENTS.md");
  // Rollback uses owned bytes, even if the package has since moved or changed.
  if (action === "rollback") {
    const t = transaction(root);
    if (!t || t.planId !== options.expected) fail("GUIDANCE_CONFLICT", "no matching rollback transaction");
    const unlock = lock(root);
    try {
      if (read(path) === t.before) { t.state = "rolled-back"; atomic(join(root, journalName), encode(t)); return { ok: true, action: "unchanged", planId: t.planId, root }; }
      if (read(path) !== t.after) fail("GUIDANCE_CONFLICT", "instructions changed since apply; rollback preserves them and requires manual reconciliation");
      if (t.before === null) unlinkSync(path); else atomic(path, t.before);
      t.state = "rolled-back"; atomic(join(root, journalName), encode(t));
      return { ok: true, action: "rolled-back", planId: t.planId, root };
    } finally { unlock(); }
  }
  let installed: string | undefined;
  try { installed = findPackageJSON("audiocode", pathToFileURL(join(root, "package.json"))); } catch { fail("GUIDANCE_PACKAGE", "install the project's selected AudioCode dependency before planning guidance"); }
  if (!installed || realpathSync(dirname(installed)) !== realpathSync(packageRoot)) fail("GUIDANCE_PACKAGE_MISMATCH", "invoke the project's own installed audiocode CLI; another installation cannot refresh this project's guidance");
  const pending = transaction(root);
  if (pending?.state === "pending" && (action === "plan" || pending.planId !== options.expected)) fail("GUIDANCE_PENDING", `finish guidance apply or rollback with --expect ${pending.planId} before planning another update`);
  const docs = await readAgentDocs();
  let nativeIdentity: string;
  try { nativeIdentity = semanticHash(readFileSync(packagedEnginePath(packageRoot)).toString("base64")); } catch { fail("GUIDANCE_PACKAGE", "matching native engine is missing; reinstall the complete package"); }
  const identity: GuidanceIdentity = { packageVersion: docs.manifest.packageVersion, buildIdentity: docs.manifest.buildIdentity, docIdentity: docs.manifest.docIdentity, nativeIdentity, templateVersion: guidanceTemplateVersion };
  let skill: unknown = { state: "not-selected", note: "Optional skill compatibility is unchecked; supply --skill <explicit-directory> to check it separately." };
  if (options.skill) {
    try { skill = await agentSkill("check", resolve(root, options.skill)); }
    catch (error) { if (!(error instanceof AudioCodeError)) throw error; skill = { state: "incompatible", code: error.code, message: error.message, recovery: "Preserve customized skills. Explicitly remove an unchanged managed copy, install from the selected package and check again. Guidance does not update it." }; }
  }
  const before = read(path), parts = split(before ?? ""), after = parts.prefix + guidanceBlock(identity) + parts.suffix;
  if (Buffer.byteLength(after) > 1_000_000) fail("GUIDANCE_CONFLICT", "proposed instructions exceed the 1 MB limit; preserve content and reduce it manually");
  const changes = parts.metadata ? Object.keys(identity).filter(k => identity[k as keyof GuidanceIdentity] !== parts.metadata![k as keyof GuidanceIdentity]) : ["adoption"];
  const planId = semanticHash({ schemaVersion: 1, root, before, after, identity, skill });
  const plan = { ok: true, action: before === after ? "unchanged" : "planned", planId, root, identity, previous: parts.metadata, mismatches: changes, skill, files: [{ path: "AGENTS.md", before, after }], diff: before === after ? "" : `--- AGENTS.md\n+++ AGENTS.md\n${(before ?? "").split("\n").map(line => `-${line}`).join("\n")}\n${after.split("\n").map(line => `+${line}`).join("\n")}\n`, sourceMigration: "unsupported; explicit manual package selection and project verification required" };
  if (action === "plan") return plan;
  mkdirSync(join(root, ".audiocode"), { recursive: true });
  const unlock = lock(root);
  try {
    const t = transaction(root);
    // Repeating an interrupted/completed apply uses its exact owned preimages.
    if (t && t.planId === options.expected) {
      if (semanticHash(t.identity) !== semanticHash(identity)) fail("GUIDANCE_CONFLICT", "installed identities changed; rollback or create a new reviewed plan");
      const current = read(path);
      if (current === t.after) { t.state = "applied"; atomic(join(root, journalName), encode(t)); return { ok: true, action: "unchanged", planId: t.planId, root, skill }; }
      if (current !== t.before) fail("GUIDANCE_CONFLICT", "instructions changed during the transaction; preserve and reconcile manually");
      atomic(path, t.after);
      t.state = "applied"; atomic(join(root, journalName), encode(t));
      return { ok: true, action: "applied", planId: t.planId, root, resumed: true, skill };
    }
    if (t?.state === "pending") fail("GUIDANCE_PENDING", "another transaction is pending; finish or roll it back first");
    if (planId !== options.expected || read(path) !== before) fail("GUIDANCE_CONFLICT", "plan inputs changed; review a fresh guidance plan before applying");
    if (before === after) return { ...plan, action: "unchanged" };
    const next: Transaction = { schemaVersion: 1, root, planId, before, after, identity, skill, state: "pending" };
    atomic(join(root, journalName), encode(next));
    if (read(path) !== before) fail("GUIDANCE_CONFLICT", "instructions changed before commit; transaction retained for manual reconciliation");
    atomic(path, after);
    next.state = "applied"; atomic(join(root, journalName), encode(next));
    return { ok: true, action: "applied", planId, root, identity, skill, commandDirectory: root, rollback: `audiocode guidance rollback . --expect ${planId} --json` };
  } finally { unlock(); }
}
