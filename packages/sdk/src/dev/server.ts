import { CanvasHistory } from "./canvas-history.js";
import { validValues, type CanvasHistoryItem, type CanvasSnapshot } from "../canvas.js";
import { stableStringify } from "../canonical.js";
import { hasAcknowledgement } from "./canvas-feedback.js";
import { canvasSpec, keepChoice, openCanvas } from "./canvas.js";
import {MixMemoryBank,type ProjectMixMemory} from './mix-memory.js';
import {validateAdjustments,type RemovedMixTarget} from './mix.js';
import { inspectSignal } from "./scope.js";
import { queryMetadata, type MetadataKind } from "./metadata.js";
import { MetadataReader } from "./metadata-reader.js";
import { servePanel } from "./panel.js";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EvaluationSession, evaluateProject, type EvaluatedProject } from "./evaluate.js";
import {
  EXACT_PLAYBACK_PROFILE,
  FAST_PLAYBACK_PROFILE,
  INTERACTIVE_PLAYBACK_PROFILE,
  NativeDevSession,
  type NativeSessionAudio,
  type PlaybackMode,
  type PlaybackProfile,
} from "./native-session.js";
import { DevFileWatcher } from "./watcher.js";
import { renderPrepared, type DevRenderPlan, type Diagnostic, type PreparedProject } from "../runtime.js";
import { AudioCodeError, sec } from "../units.js";

const MAX_BODY_BYTES = 16 * 1024;
const MAX_EVENT_CLIENTS = 8;
const MAX_PLAYBACK_CLIENTS = 8;
const MAX_ACTIVE_RENDERS = 8;
const MAX_REVISIONS = 8;
const MAX_EXCERPT_HANDLES = 128;
const MAX_EXCERPT_BYTES = 128 * 1024 * 1024;
const MAX_NATIVE_STATE_BYTES_PER_CLIENT = 16 * 1024 * 1024;
const MAX_NATIVE_RESPONSE_BYTES = 1024 * 1024;
const EXCERPT_SECONDS = 2;
// Cookies are host-scoped, so concurrent loopback ports need distinct names.
export function sessionCookieName(origin: string): string {
  return `audiocode_session_${new URL(origin).port}`;
}

function playbackProfile(mode: PlaybackMode): PlaybackProfile {
  return mode === "exact" ? EXACT_PLAYBACK_PROFILE : mode === "fast" ? FAST_PLAYBACK_PROFILE : INTERACTIVE_PLAYBACK_PROFILE;
}

interface Revision {
  readonly previewNotes: boolean;
  readonly provenancePath: string;
  readonly id: string;
  readonly generation: number;
  readonly projectHash: string;
  readonly prepared: PreparedProject;
  readonly plan: DevRenderPlan;
  readonly diagnostics: readonly Diagnostic[];
  readonly watchFiles: readonly string[];
}

export interface DevState {
  songTitle?: string;
  takeNote?: string;
  take: number;
  previous?: boolean;
  comparing?: boolean;
  canvasHistory?: readonly CanvasHistoryItem[];
  historyId?: string;
  incoming?: string;
  canvas?: CanvasSnapshot;
  readonly protocol: "excerpt-player-v22";
  readonly projectPath: string;
  projectHash: string;
  revision: string;
  generation: number;
  readonly target: "master";
  sampleRate: number;
  readonly channels: 2;
  durationFrames: number;
  durationSeconds: number;
  targetLatencyFrames: number;
  buildStatus: "building" | "ready" | "error";
  renderStatus: "idle" | "rendering" | "error";
  renderRevision: string | null;
  requestId: string | null;
  buildError: { readonly code: string; readonly message: string } | null;
  error: { readonly code: string; readonly message: string } | null;
  diagnostics: readonly Diagnostic[];
  changedFiles: readonly string[];
  semanticNoop: boolean;
  readonly initialPlaybackMode: "exact";
  readonly playbackProfiles: Readonly<Record<PlaybackMode, PlaybackProfile>>;
  limitation: string;
  sequence: number;
  readonly resourceCaps: {
    readonly eventClients: number;
    readonly playbackClients: number;
    readonly activeRenders: number;
    readonly revisions: number;
    readonly excerptHandles: number;
    readonly excerptBytes: number;
    readonly nativeStateBytesPerClient: number;
    readonly nativeResponseBytes: number;
    readonly durationEntries: number;
    readonly unsupportedEntries: number;
  };
  resourceUsage: {
    eventClients: number;
    playbackClients: number;
    activeRenders: number;
    revisions: number;
    excerptHandles: number;
    excerptBytes: number;
    nativeStateBytes: number;
    largestNativeResponseBytes: number;
    durationEntries: number;
    unsupportedEntries: number;
    highWater: {
      eventClients: number;
      playbackClients: number;
      activeRenders: number;
      revisions: number;
      excerptHandles: number;
      excerptBytes: number;
      nativeStateBytes: number;
      largestNativeResponseBytes: number;
      durationEntries: number;
      unsupportedEntries: number;
    };
  };
}

interface ExcerptRecord {
  readonly path?: string;
  readonly artifactRoot?: string;
  readonly bytes?: Buffer;
  readonly revision: string;
  readonly transportEpoch: number;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly frames: number;
  readonly sampleRate: number;
  readonly channels: 2;
  readonly contentHash: string;
  readonly cached: boolean;
  readonly backend: "native-session" | "exact-render";
  readonly playbackMode: PlaybackMode;
  readonly playbackProfile: PlaybackProfile;
  readonly profileHash?: string;
  readonly engineProfileHash?: string;
  readonly accuracy: "exact" | "approximate";
  readonly takeId?: string | null;
  readonly transportPolicy?: string | null;
  readonly processedFromFrame?: number;
  readonly processedToFrame?: number;
  readonly work?: NativeSessionAudio["work"];
  readonly restoredFromFrame?: number;
  readonly checkpointHash?: string;
  readonly checkpointStateBytes?: number;
  readonly preFaderDependencyHash?: string;
  readonly preFaderDependencyObjects?: readonly string[];
  readonly routedBranchDependencies?: NativeSessionAudio["routedBranchDependencies"];
  readonly requestedStartSeconds: number;
  readonly requestedEndSeconds: number;
  readonly playbackDurationFrames: number;
  readonly byteLength: number;
}

interface ActiveRender {
  readonly done: Promise<void>;
  readonly finish: () => void;
  readonly controller: AbortController;
  readonly requestId: string;
  readonly revision: string;
  readonly transportEpoch: number;
  readonly playbackMode: PlaybackMode;
  readonly playbackProfile: PlaybackProfile;
  readonly clientId: string;
}

interface NativeSessionSlot {
  transportEpoch: number;
  revision: string;
  candidate?: { revision: string; generation: number };
  lastApplication?: {revision: string; value: import("./native-session.js").NativeRevisionApplied};
  readonly playbackMode: PlaybackMode;
  readonly playbackProfile: PlaybackProfile;
  readonly value: NativeDevSession;
}

export interface DevServerOptions {
  readonly projectPath: string;
  readonly watchRoots?: readonly string[];
  readonly port?: number;
  readonly open?: boolean;
}

export interface DevServer {
  readonly url: string;
  readonly browserUrl: string;
  readonly projectPath: string;
  readonly pid: number;
  readonly port: number;
  readonly plan: DevRenderPlan;
  close(): Promise<void>;
}

export function json(response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...headers,
  });
  response.end(`${JSON.stringify(value)}\n`);
}

export function errorValue(error: unknown): { code: string; message: string; details?: {reason:string} } {
  if (error instanceof AudioCodeError) {
    const reason = error.details?.reason;
    return { code: error.code, message: error.message,
      ...(error.code === "RESOURCE_LIMIT" && typeof reason === "string" ? {details:{reason}} : {}) };
  }
  return { code: "DEV_SERVER_ERROR", message: error instanceof Error ? error.message : String(error) };
}

export async function bodyJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(request.headers["content-length"] ?? 0);
  if (!Number.isFinite(declared) || declared > MAX_BODY_BYTES) {
    throw new AudioCodeError("RESOURCE_LIMIT", "dev request body exceeds 16 KiB");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > MAX_BODY_BYTES) throw new AudioCodeError("RESOURCE_LIMIT", "dev request body exceeds 16 KiB");
    chunks.push(buffer);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("object required");
    return value as Record<string, unknown>;
  } catch {
    throw new AudioCodeError("INVALID_DEV_REQUEST", "dev request body must be a JSON object");
  }
}

export function cookie(request: IncomingMessage, name: string): string | undefined {
  for (const item of (request.headers.cookie ?? "").split(";")) {
    const [key, ...rest] = item.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

export function browserAssetPath(name: string): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "companion", name);
}

export function openBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  const child = spawn(command, args, { detached: true, stdio: "ignore" });
  child.once("error", (error) => console.error(JSON.stringify({
    ok: false,
    error: { code: "BROWSER_OPEN_FAILED", message: error.message },
  })));
  child.once("exit", (code) => {
    if (code !== null && code !== 0) console.error(JSON.stringify({
      ok: false,
      error: { code: "BROWSER_OPEN_FAILED", message: `browser opener exited with code ${code}; use dev-attach for a fresh URL and open it in a visible browser` },
    }));
  });
  child.unref();
}

async function verifiedArtifactMetadata(path: string, artifactRoot: string): Promise<{ readonly file: string; readonly byteLength: number }> {
  const value = await lstat(path);
  if (!value.isFile() || value.isSymbolicLink()) throw new AudioCodeError("INVALID_ARTIFACT", "audio artifact is not a regular file");
  const [file, root] = await Promise.all([realpath(path), realpath(artifactRoot)]);
  const fromRoot = relative(root, file);
  if (fromRoot.startsWith("..") || isAbsolute(fromRoot)) {
    throw new AudioCodeError("INVALID_ARTIFACT", "audio artifact escapes the session artifact root");
  }
  return { file, byteLength: value.size };
}

async function verifiedArtifact(path: string, artifactRoot: string): Promise<Buffer> {
  const { file } = await verifiedArtifactMetadata(path, artifactRoot);
  return readFile(file);
}

function playbackClientId(body: Record<string, unknown>): string {
  if (body.clientId === undefined) return "legacy-client";
  if (typeof body.clientId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(body.clientId)) {
    throw new AudioCodeError("INVALID_DEV_REQUEST", "clientId must contain 1 through 64 URL-safe characters");
  }
  return body.clientId;
}

function revisionFrom(generation: number, evaluated: EvaluatedProject, previewNotes = false): Revision {
  return Object.freeze({
    id: `revision-${generation}`,
    previewNotes,
    provenancePath: evaluated.provenancePath,
    generation,
    projectHash: evaluated.prepared.projectHash,
    prepared: Object.freeze({ ...evaluated.prepared }),
    plan: Object.freeze({ ...evaluated.plan }),
    diagnostics: Object.freeze([...evaluated.build.diagnostics]),
    watchFiles: Object.freeze([...evaluated.watchFiles]),
  });
}

export interface EmbeddedProjectOptions extends DevServerOptions {
  readonly mixMemory?:ProjectMixMemory;
  readonly listenerId: string;
  readonly signal?: AbortSignal;
  readonly evaluate?: typeof evaluateProject;
  readonly initialPrepared?: EvaluatedProject;
  readonly onTake?: (startedAt: number) => void;
}
export interface EmbeddedProject extends DevServer {
  dispatch(request: IncomingMessage, response: ServerResponse): Promise<void>;
  snapshot(): Readonly<DevState>;
}
export async function startDevServer(options: DevServerOptions): Promise<DevServer> {
  return startProject(options);
}
export async function startEmbeddedProject(options: EmbeddedProjectOptions): Promise<EmbeddedProject> {
  return startProject(options, options);
}
async function startProject(options: DevServerOptions, embedded?: EmbeddedProjectOptions): Promise<EmbeddedProject> {
  const excerptHandleLimit = embedded ? 16 : MAX_EXCERPT_HANDLES;
  const excerptByteLimit = embedded ? 16 * 1024 * 1024 : MAX_EXCERPT_BYTES;
  const evaluator = new EvaluationSession();
  const evaluate:typeof evaluateProject = (path,roots,signal,preview) =>
    (embedded?.evaluate ?? evaluateProject)(path,roots,signal,preview,evaluator);
  const clientIdFor = (body: Record<string, unknown>) => embedded?.listenerId ?? playbackClientId(body);
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new AudioCodeError("INVALID_COMMAND", "--port must be an integer from 0 through 65535");
  }
  const projectPath = resolve(options.projectPath);
  const watchRoots = options.watchRoots ?? [];
  const initial = embedded?.initialPrepared ?? await evaluate(projectPath, watchRoots, embedded?.signal);
  const first = revisionFrom(1, initial);
  let canvasBusy = false;
  const history = new CanvasHistory();
  // Retain one prior authored take and the current audition. Gestures are
  // revisions of the same take, and never advance the displayed number.
  let authored = initial, audition = initial;
  let previous: EvaluatedProject | undefined, incoming: EvaluatedProject | undefined;
  const bootstrap = randomBytes(32).toString("base64url");
  const credential = randomBytes(32).toString("base64url");
  let bootstrapAvailable = true;
  let expectedHost = "";
  let origin = "";
  let generation = 1;
  let latest = first;
  let evaluationController: AbortController | undefined;
  let metadataController: AbortController | undefined;
  const metadataReader = new MetadataReader();
  let scopeController: AbortController | undefined;
  let closed = false;
  let excerptBytes = 0;
  let largestNativeResponseBytes = 0;
  const activeRenders = new Map<string, ActiveRender>();
  const renderWorkers = new Set<ActiveRender>();
  const nativeSessions = new Map<string, NativeSessionSlot>();
  const mixBank=new MixMemoryBank();
  const mixMemory=(clientId:string)=>embedded?.mixMemory??mixBank.project(clientId);
  const mixPending=new Map<string,{done:Promise<void>;controller:AbortController}>();
  const ownedNativeSessions = new Set<NativeDevSession>();
  const unsupportedNativeSessions = new Set<string>();
  const playbackDurationFrames = new Map<string, number>();
  const revisions = new Map<string, Revision>([[first.id, first]]);
  const excerpts = new Map<string, ExcerptRecord>();
  const eventClients = new Set<ServerResponse>();
  const state: DevState = {
    take: 1,
    ...(initial.songTitle && {songTitle:initial.songTitle}),
    ...(initial.takeNote && {takeNote:initial.takeNote}),
    ...(initial.canvas && {canvas: openCanvas(initial.canvas, first.projectHash)}),
    protocol: "excerpt-player-v22",
    projectPath,
    projectHash: first.projectHash,
    revision: first.id,
    generation,
    target: "master",
    sampleRate: first.plan.sampleRate,
    channels: 2,
    durationFrames: first.plan.sourceDurationFrames,
    durationSeconds: first.plan.sourceDurationSeconds,
    targetLatencyFrames: first.plan.targetLatencyFrames,
    buildStatus: "ready",
    renderStatus: "idle",
    renderRevision: null,
    requestId: null,
    buildError: null,
    error: null,
    diagnostics: first.diagnostics,
    changedFiles: [],
    semanticNoop: false,
    initialPlaybackMode: "exact",
    playbackProfiles: Object.freeze({ exact: EXACT_PLAYBACK_PROFILE, fast: FAST_PLAYBACK_PROFILE, interactive: INTERACTIVE_PLAYBACK_PROFILE }),
    limitation: "Exact preserves ordinary v1 rendering. Fast uses approximate mastering. Interactive adds indexed seeking and approximate transport state with small buffers; prospective candidates prepare during playback.",
    sequence: 0,
    resourceCaps: Object.freeze({
      eventClients: MAX_EVENT_CLIENTS,
      playbackClients: MAX_PLAYBACK_CLIENTS,
      activeRenders: MAX_ACTIVE_RENDERS,
      revisions: MAX_REVISIONS,
      excerptHandles: excerptHandleLimit,
      excerptBytes: excerptByteLimit,
      nativeStateBytesPerClient: MAX_NATIVE_STATE_BYTES_PER_CLIENT,
      nativeResponseBytes: MAX_NATIVE_RESPONSE_BYTES,
      durationEntries: MAX_REVISIONS * 2,
      unsupportedEntries: MAX_REVISIONS * 2,
    }),
    resourceUsage: {
      eventClients: 0,
      playbackClients: 0,
      activeRenders: 0,
      revisions: 1,
      excerptHandles: 0,
      excerptBytes: 0,
      nativeStateBytes: 0,
      largestNativeResponseBytes: 0,
      durationEntries: 0,
      unsupportedEntries: 0,
      highWater: {
        eventClients: 0,
        playbackClients: 0,
        activeRenders: 0,
        revisions: 1,
        excerptHandles: 0,
        excerptBytes: 0,
        nativeStateBytes: 0,
        largestNativeResponseBytes: 0,
        durationEntries: 0,
        unsupportedEntries: 0,
      },
    },
  };

  const refreshResourceUsage = (): void => {
    const nativeStateBytes = [...nativeSessions.values()]
      .reduce((sum, session) => sum + session.value.opened.effectStateBytesBound, 0);
    const usage = {
      eventClients: eventClients.size,
      playbackClients: nativeSessions.size,
      activeRenders: renderWorkers.size,
      revisions: revisions.size,
      excerptHandles: excerpts.size,
      excerptBytes,
      nativeStateBytes,
      largestNativeResponseBytes,
      durationEntries: playbackDurationFrames.size,
      unsupportedEntries: unsupportedNativeSessions.size,
    };
    const highWater = state.resourceUsage.highWater;
    for (const key of Object.keys(usage) as Array<keyof typeof usage>) {
      highWater[key] = Math.max(highWater[key], usage[key]);
    }
    state.resourceUsage = { ...usage, highWater: { ...highWater } };
  };
  const sendState = (): void => {
    refreshResourceUsage();
    state.sequence += 1;
    const payload = `id: ${state.sequence}\nevent: state\ndata: ${JSON.stringify(state)}\n\n`;
    for (const client of eventClients) client.write(payload);
  };
  const watcher = new DevFileWatcher((paths) => { beginRebuild(paths); });

  const closeNativeSession = (clientId?: string, expected?: NativeDevSession): void => {
    if (clientId === undefined) {
      for (const session of nativeSessions.values()) void session.value.close().finally(() => ownedNativeSessions.delete(session.value));
      nativeSessions.clear();
      return;
    }
    const session = nativeSessions.get(clientId);
    if (!session || (expected && session.value !== expected)) return;
    nativeSessions.delete(clientId);
    void session.value.close().finally(() => ownedNativeSessions.delete(session.value));
  };

  let openingNative=0;
  const restoreNotices=new WeakMap<NativeDevSession,readonly RemovedMixTarget[]>();
  const openNative = async (revision:Revision,playbackMode:PlaybackMode,selectedProfile:PlaybackProfile,clientId?:string):Promise<NativeDevSession> => {
    if(playbackMode==='interactive'&&clientId!==undefined)mixMemory(clientId).admit([]);
    if(ownedNativeSessions.size+openingNative>=MAX_PLAYBACK_CLIENTS)throw new AudioCodeError('RESOURCE_LIMIT','native playback ownership exceeds eight clients');
    openingNative++;
    let owner:NativeDevSession;
    try {owner=await NativeDevSession.open(revision.prepared,revision.plan.sampleRate,playbackMode,selectedProfile);ownedNativeSessions.add(owner);}
    finally {openingNative--;}
    try {
      if(closed)throw new AudioCodeError('CANCELLED','project owner was released');
      if(owner.opened.sourceDurationFrames!==revision.plan.sourceDurationFrames||owner.opened.sampleRate!==revision.plan.sampleRate
        ||owner.opened.playbackMode!==playbackMode||owner.opened.playbackProfile!==selectedProfile)throw new AudioCodeError('INVALID_SESSION_FRAME','native session plan differs from the prepared revision');
      const saved=clientId===undefined?undefined:mixMemory(clientId).read();
      if(playbackMode==='interactive'&&saved&&saved.state.generation>0){
        const restored=await owner.restoreMix(revision.projectHash,saved.state);
        if(closed)throw new AudioCodeError('CANCELLED','project owner was released');
        restoreNotices.set(owner,restored.removedMixTargets);
      }
      return owner;
    } catch(error) {owner.kill();ownedNativeSessions.delete(owner);throw error;}
  };
  const rememberMix=(clientId:string,owner:NativeDevSession,removed:readonly RemovedMixTarget[]=restoreNotices.get(owner)??[],clearNotices=false)=>{
    if(owner.opened.mixState)mixMemory(clientId).accept(owner.opened.projectHash,owner.opened.mixState,removed,clearNotices);
  };

  const nativeExcerpt = async (
    revision: Revision,
    startSeconds: number,
    endSeconds: number,
    signal: AbortSignal,
    playbackMode: PlaybackMode,
    selectedProfile: PlaybackProfile,
    clientId: string,
    transportEpoch: number,
    applyGeneration?: number,
    applicationFrame?: number,
  ): Promise<(NativeSessionAudio & {revisionApplication?: import("./native-session.js").NativeRevisionApplied}) | undefined> => {
    const sessionKey = `${revision.id}\u0000${playbackMode}\u0000${selectedProfile}`;
    if (unsupportedNativeSessions.has(sessionKey)) {
      if (playbackMode !== "exact") {
        throw new AudioCodeError(playbackMode === "interactive" ? "UNSUPPORTED_INTERACTIVE_AUDITION" : "UNSUPPORTED_FAST_AUDITION", "Selected audition mode is unavailable for this project route");
      }
      return undefined;
    }
    let clientSession = nativeSessions.get(clientId);
    let revisionApplication: import("./native-session.js").NativeRevisionApplied | undefined;
    if (applyGeneration !== undefined) {
      if (playbackMode !== "interactive" || clientSession?.playbackMode !== "interactive"
        || clientSession.candidate?.revision !== revision.id || clientSession.candidate.generation !== applyGeneration
        || latest.id !== revision.id || state.buildStatus !== "ready") {
        throw new AudioCodeError("STALE_REVISION", "revision candidate is unavailable or superseded");
      }
      revisionApplication = await clientSession.value.applyRevision(applyGeneration, applicationFrame, revision.previewNotes);
      if(closed)throw new AudioCodeError('CANCELLED','project owner was released');
      rememberMix(clientId,clientSession.value,revisionApplication.removedMixTargets);
      clientSession.revision = revision.id;
      clientSession.lastApplication = {revision:revision.id, value:revisionApplication};
      delete clientSession.candidate;
      playbackDurationFrames.set(sessionKey, clientSession.value.opened.durationFrames);
      startSeconds = revisionApplication.applicationFrame / revision.plan.sampleRate;
      endSeconds = Math.min(clientSession.value.opened.durationFrames / revision.plan.sampleRate, startSeconds + (startSeconds === 0 ? .075 : .1));
    }
    if (playbackMode === "interactive" && clientSession?.playbackMode === "interactive" && clientSession.revision !== revision.id) {
      throw new AudioCodeError("REVISION_NOT_READY", "prepare and apply the Interactive revision before requesting its audio");
    }
    if (clientSession?.revision !== revision.id
      || clientSession.playbackMode !== playbackMode
      || clientSession.playbackProfile !== selectedProfile) {
      closeNativeSession(clientId);
      if (nativeSessions.size >= MAX_PLAYBACK_CLIENTS) {
        throw new AudioCodeError("RESOURCE_LIMIT", "dev session supports at most eight active playback clients");
      }
      try {
        const value = await openNative(revision,playbackMode,selectedProfile,clientId);
        if (closed || (signal.aborted && (playbackMode !== "interactive" || !activeRenders.has(clientId)))) {
          await value.close();ownedNativeSessions.delete(value);
          throw new AudioCodeError("CANCELLED", "native session open was superseded");
        }
        if (value.opened.sourceDurationFrames !== revision.plan.sourceDurationFrames
          || value.opened.sampleRate !== revision.plan.sampleRate
          || value.opened.playbackMode !== playbackMode
          || value.opened.playbackProfile !== selectedProfile) {
          value.kill();ownedNativeSessions.delete(value);
          throw new AudioCodeError("INVALID_SESSION_FRAME", "native session plan differs from the prepared revision");
        }
        ownedNativeSessions.add(value);
        nativeSessions.set(clientId, { revision: revision.id, playbackMode, playbackProfile: selectedProfile, value, transportEpoch });
        rememberMix(clientId,value);
        playbackDurationFrames.set(sessionKey, value.opened.durationFrames);
      } catch (error) {
        if (error instanceof AudioCodeError && (error.code === "UNSUPPORTED_DEV_SESSION"
          || (playbackMode !== "interactive" && error.code === "RESOURCE_LIMIT" && error.details?.reason === "session-state-limit"))) {
          unsupportedNativeSessions.add(sessionKey);
          if (playbackMode !== "exact") {
            throw new AudioCodeError(playbackMode === "interactive" ? "UNSUPPORTED_INTERACTIVE_AUDITION" : "UNSUPPORTED_FAST_AUDITION", error.message);
          }
          return undefined;
        }
        throw error;
      }
    }
    let session = nativeSessions.get(clientId);
    if (!session || session.revision !== revision.id
      || session.playbackMode !== playbackMode
      || session.playbackProfile !== selectedProfile) {
      throw new AudioCodeError("CANCELLED", "native session was superseded before advance");
    }
    playbackDurationFrames.set(sessionKey,session.value.opened.durationFrames);
    session.transportEpoch = Math.max(session.transportEpoch, transportEpoch);
    try {
      if (signal.aborted) throw new AudioCodeError("CANCELLED", "excerpt was superseded after native preparation");
      const range = await session.value.normalizeRange(startSeconds, endSeconds);
      let seek = await session.value.seekFrames(range.startFrame);
      if (session.value.opened.cursorFrame > range.startFrame) {
        closeNativeSession(clientId, session.value);
        const value = await openNative(revision,playbackMode,selectedProfile,clientId);
        if (closed || signal.aborted) {
          await value.close();ownedNativeSessions.delete(value);
          throw new AudioCodeError("CANCELLED", "native session open was superseded");
        }
        if (value.opened.sourceDurationFrames !== revision.plan.sourceDurationFrames
          || value.opened.sampleRate !== revision.plan.sampleRate
          || value.opened.playbackMode !== playbackMode
          || value.opened.playbackProfile !== selectedProfile) {
          value.kill();ownedNativeSessions.delete(value);
          throw new AudioCodeError("INVALID_SESSION_FRAME", "native session plan differs from the prepared revision");
        }
        session = { revision: revision.id, playbackMode, playbackProfile: selectedProfile, value, transportEpoch };
        ownedNativeSessions.add(value);
        nativeSessions.set(clientId, session);
        rememberMix(clientId,value);
        playbackDurationFrames.set(sessionKey, value.opened.durationFrames);
        seek = await session.value.seekFrames(range.startFrame);
      }
      if (signal.aborted) throw new AudioCodeError("CANCELLED", "excerpt seek was superseded");
      const initialization = seek.initialization ?? revisionApplication?.initialization;
      const preparationWork = {
        sourceFrames: initialization?.sourceFrames ?? 0,
        timelineFrames: initialization?.timelineFrames ?? 0,
        clipFrames: initialization?.clipFrames ?? 0,
        limiterFrames: initialization?.limiterFrames ?? 0,
        effectFrames: initialization?.effectFrames ?? 0,
        dependencyReusedFrames: 0,
        dependencyPublishedFrames: 0,
        branchReusedFrames: 0,
        branchPublishedFrames: 0,
      };
      let preparedFromFrame = initialization?.anchorFrame ?? range.startFrame;
      let preparedFrames = initialization?.warmupFrames ?? 0;
      const preFaderDependencyObjects: string[] = [];
      const routedBranchDependencies = new Map<string, {
        busId: string;
        dependencyHash: string;
        objectHashes: string[];
        reusedFrames: number;
        publishedFrames: number;
      }>();
      const accumulatePreparation = (prepared: NativeSessionAudio): void => {
        preparedFromFrame = Math.min(preparedFromFrame, prepared.processedFromFrame);
        preparedFrames += prepared.frames;
        preparationWork.sourceFrames += prepared.work.sourceFrames;
        preparationWork.timelineFrames += prepared.work.timelineFrames;
        preparationWork.clipFrames += prepared.work.clipFrames;
        preparationWork.limiterFrames += prepared.work.limiterFrames;
        preparationWork.effectFrames += prepared.work.effectFrames;
        preparationWork.dependencyReusedFrames += prepared.work.dependencyReusedFrames;
        preparationWork.dependencyPublishedFrames += prepared.work.dependencyPublishedFrames;
        preparationWork.branchReusedFrames += prepared.work.branchReusedFrames;
        preparationWork.branchPublishedFrames += prepared.work.branchPublishedFrames;
        preFaderDependencyObjects.push(...prepared.preFaderDependencyObjects);
        for (const branch of prepared.routedBranchDependencies) {
          const prior = routedBranchDependencies.get(branch.busId);
          if (prior && prior.dependencyHash !== branch.dependencyHash) {
            throw new AudioCodeError(
              "INVALID_SESSION_FRAME",
              "native preparation changed a routed branch dependency within one session",
            );
          }
          const aggregate = prior ?? {
            busId: branch.busId,
            dependencyHash: branch.dependencyHash,
            objectHashes: [],
            reusedFrames: 0,
            publishedFrames: 0,
          };
          aggregate.objectHashes.push(...(branch.objectHashes ?? []));
          aggregate.reusedFrames += branch.reusedFrames ?? 0;
          aggregate.publishedFrames += branch.publishedFrames ?? 0;
          routedBranchDependencies.set(branch.busId, aggregate);
        }
      };
      while (session.value.opened.cursorFrame < range.startFrame) {
        const cursor = session.value.opened.cursorFrame;
        const next = Math.min(range.startFrame, cursor + session.value.opened.maxAdvanceFrames);
        accumulatePreparation(await session.value.advanceFrames(cursor, next, signal));
      }
      const audio = await session.value.advanceFrames(range.startFrame, range.endFrame, signal);
      accumulatePreparation(audio);
      return {
        ...(revisionApplication ? {revisionApplication} : {}),
        ...audio,
        processedFromFrame: preparedFrames === audio.frames
          ? audio.processedFromFrame
          : preparedFromFrame,
        work: {
          ...audio.work,
          sourceFrames: preparationWork.sourceFrames,
          timelineFrames: preparationWork.timelineFrames,
          clipFrames: preparationWork.clipFrames,
          limiterFrames: preparationWork.limiterFrames,
          effectFrames: preparationWork.effectFrames,
          dependencyReusedFrames: preparationWork.dependencyReusedFrames,
          dependencyPublishedFrames: preparationWork.dependencyPublishedFrames,
          branchReusedFrames: preparationWork.branchReusedFrames,
          branchPublishedFrames: preparationWork.branchPublishedFrames,
        },
        preFaderDependencyObjects,
        routedBranchDependencies: [...routedBranchDependencies.values()],
        ...(seek.restoredFrame === null ? {} : {
          restoredFromFrame: seek.restoredFrame,
          checkpointHash: seek.checkpointHash!,
          checkpointStateBytes: seek.checkpointStateBytes,
        }),
      };
    } catch (error) {
      if (error instanceof AudioCodeError && error.code === "SESSION_DISCONTINUITY") {
        closeNativeSession(clientId, session.value);
        if (playbackMode !== "exact") {
          throw new AudioCodeError(playbackMode === "interactive" ? "INTERACTIVE_AUDITION_DISCONTINUITY" : "FAST_AUDITION_DISCONTINUITY", "Audition state could not reach the requested playhead");
        }
        return undefined;
      }
      if (!(playbackMode === "interactive" && error instanceof AudioCodeError && error.code === "CANCELLED")) closeNativeSession(clientId, session.value);
      throw error;
    }
  };

  const publicExcerpt = (record: ExcerptRecord, handle: string, cached = record.cached): Record<string, unknown> => ({
    revision: record.revision,
    transportEpoch: record.transportEpoch,
    startFrame: record.startFrame,
    endFrame: record.endFrame,
    frames: record.frames,
    sampleRate: record.sampleRate,
    channels: record.channels,
    contentHash: record.contentHash,
    cached,
    backend: record.backend,
    playbackMode: record.playbackMode,
    playbackProfile: record.playbackProfile,
    ...(record.profileHash === undefined ? {} : { profileHash: record.profileHash }),
    ...(record.engineProfileHash === undefined ? {} : { engineProfileHash: record.engineProfileHash }),
    ...(record.processedFromFrame === undefined ? {} : { processedFromFrame: record.processedFromFrame }),
    ...(record.processedToFrame === undefined ? {} : { processedToFrame: record.processedToFrame }),
    ...(record.work === undefined ? {} : { work: record.work }),
    ...(record.restoredFromFrame === undefined ? {} : { restoredFromFrame: record.restoredFromFrame }),
    ...(record.checkpointHash === undefined ? {} : { checkpointHash: record.checkpointHash }),
    ...(record.checkpointStateBytes === undefined ? {} : { checkpointStateBytes: record.checkpointStateBytes }),
    ...(record.preFaderDependencyHash === undefined ? {} : { preFaderDependencyHash: record.preFaderDependencyHash }),
    ...(record.preFaderDependencyObjects === undefined ? {} : { preFaderDependencyObjects: record.preFaderDependencyObjects }),
    ...(record.routedBranchDependencies === undefined ? {} : { routedBranchDependencies: record.routedBranchDependencies }),
    handle,
    url: `/api/audio/${handle}`,
    accuracy: record.accuracy,
    takeId: record.takeId ?? null,
    transportPolicy: record.transportPolicy ?? null,
    playbackDurationFrames: record.playbackDurationFrames,
  });

  const removeExcerpt = (handle: string): void => {
    const record = excerpts.get(handle);
    if (!record) return;
    excerpts.delete(handle);
    excerptBytes -= record.byteLength;
  };

  const retainExcerpt = (handle: string, record: ExcerptRecord): void => {
    if (record.byteLength > excerptByteLimit) {
      throw new AudioCodeError("RESOURCE_LIMIT", "excerpt artifact exceeds the 128 MiB session retention limit");
    }
    excerpts.set(handle, record);
    excerptBytes += record.byteLength;
    while (excerpts.size > excerptHandleLimit || excerptBytes > excerptByteLimit) {
      removeExcerpt(excerpts.keys().next().value!);
    }
    refreshResourceUsage();
  };

  const evictRevision = (revisionId: string): void => {
    revisions.delete(revisionId);
    for (const key of unsupportedNativeSessions) {
      if (key.startsWith(`${revisionId}\u0000`)) unsupportedNativeSessions.delete(key);
    }
    for (const key of playbackDurationFrames.keys()) {
      if (key.startsWith(`${revisionId}\u0000`)) playbackDurationFrames.delete(key);
    }
    for (const [handle, record] of excerpts) {
      if (record.revision === revisionId) removeExcerpt(handle);
    }
    for (const [clientId, session] of nativeSessions) {
      if (session.revision === revisionId) closeNativeSession(clientId, session.value);
    }
    for (const [clientId, slot] of activeRenders) {
      if (slot.revision === revisionId) {
        slot.controller.abort();
        activeRenders.delete(clientId);
      }
    }
  };

  const applyRevision = async (nextGeneration: number, evaluated: EvaluatedProject, preview?: CanvasSnapshot, compare?: boolean | string): Promise<void> => {
    if (!preview && compare === undefined) await watcher.replace(evaluated.watchFiles);
    if (closed || nextGeneration !== generation) return;
    const publishCanvas = () => {
      if (compare !== undefined) {
        state.comparing = !!compare;
        if (typeof compare === "string") state.historyId = compare;
        else delete state.historyId;
        return;
      }
      if (preview) {
        audition = evaluated;
        state.canvas = preview;
        history.preview(evaluated, state.take, preview);
        return;
      }
      const changed = authored.prepared.projectHash !== evaluated.prepared.projectHash;
      history.replace(authored, audition, state.take, state.canvas, changed);
      const items = history.items;
      if (items.length) state.canvasHistory = items;
      delete state.historyId;
      audition = evaluated;
      if (changed) {
        previous = authored;
        state.previous = true;
        state.take++;
      }
      authored = evaluated;
      incoming = undefined;
      delete state.incoming;
      delete state.comparing;
      if (evaluated.songTitle) state.songTitle = evaluated.songTitle; else delete state.songTitle;
      if (evaluated.takeNote) state.takeNote = evaluated.takeNote; else delete state.takeNote;
      if (evaluated.canvas) state.canvas = openCanvas(evaluated.canvas, evaluated.prepared.projectHash);
      else delete state.canvas;
    };
    if (evaluated.prepared.projectHash === latest.projectHash) {
      // Display provenance can change while canonical audio remains identical.
      // Refresh it without changing the audio revision or its native owner.
      latest = Object.freeze({ ...latest, provenancePath: evaluated.provenancePath,
        watchFiles: Object.freeze([...evaluated.watchFiles]) });
      revisions.set(latest.id, latest);
      state.generation = nextGeneration;
      state.buildStatus = "ready";
      state.buildError = null;
      state.diagnostics = evaluated.build.diagnostics;
      publishCanvas();
      state.semanticNoop = true;
      sendState();
      return;
    }
    const next = revisionFrom(nextGeneration, evaluated, preview !== undefined);
    revisions.set(next.id, next);
    while (revisions.size > MAX_REVISIONS) {
      const disposable = [...revisions.keys()].find(id => id !== next.id
        && ![...nativeSessions.values()].some(slot => slot.revision === id || slot.candidate?.revision === id)
        && ![...activeRenders.values()].some(slot => slot.revision === id));
      if (!disposable) {
        revisions.delete(next.id);
        throw new AudioCodeError("RESOURCE_LIMIT", "all retained revisions belong to active playback or candidates");
      }
      evictRevision(disposable);
    }
    scopeController?.abort();
    latest = next;
    publishCanvas();
    state.projectHash = next.projectHash;
    state.revision = next.id;
    state.generation = nextGeneration;
    state.sampleRate = next.plan.sampleRate;
    state.durationFrames = next.plan.sourceDurationFrames;
    state.durationSeconds = next.plan.sourceDurationSeconds;
    state.targetLatencyFrames = next.plan.targetLatencyFrames;
    state.buildStatus = "ready";
    state.buildError = null;
    state.diagnostics = next.diagnostics;
    state.semanticNoop = false;
    sendState();
  };

  function beginRebuild(paths: readonly string[]): number {
    if (closed) return generation;
    const startedAt = performance.now();
    evaluator.close();
    evaluator.onPublished = undefined;
    incoming = undefined;
    delete state.incoming;
    const nextGeneration = ++generation;
    evaluationController?.abort();
    for (const [clientId, slot] of activeRenders) {
      if (slot.playbackMode !== "interactive") {
        slot.controller.abort(); activeRenders.delete(clientId);
      }
    }
    for (const [clientId, slot] of nativeSessions) {
      if (slot.playbackMode !== "interactive") closeNativeSession(clientId);
    }
    const controller = new AbortController();
    evaluationController = controller;
    state.generation = nextGeneration;
    state.buildStatus = "building";
    state.buildError = null;
    state.changedFiles = Object.freeze([...paths]);
    state.semanticNoop = false;
    sendState();
    void evaluate(projectPath, watchRoots, controller.signal).then(async (evaluated) => {
      if (closed || controller.signal.aborted || nextGeneration !== generation) return;
      evaluationController = undefined;
      const changed = authored.prepared.projectHash !== evaluated.prepared.projectHash;
      // Never replace a decision in progress or start playing a new take
      // over a finished round. Keep watching the newest source while waiting.
      if (state.comparing || state.canvas && (Object.keys(state.canvas.kept).length ||
          stableStringify(state.canvas.initial) !== stableStringify(state.canvas.values))) {
        await watcher.replace(evaluated.watchFiles);
        if (closed || nextGeneration !== generation) return;
        incoming = evaluated;
        state.incoming = evaluated.takeNote ?? "";
        state.buildStatus = "ready";
        sendState();
      } else await applyRevision(nextGeneration, evaluated);
      if (changed && !closed && nextGeneration === generation) embedded?.onTake?.(startedAt);
    }).catch((error: unknown) => {
      if (closed || controller.signal.aborted || nextGeneration !== generation) return;
      evaluationController = undefined;
      const failure = errorValue(error);
      state.buildStatus = "error";
      state.buildError = failure;
      state.semanticNoop = false;
      sendState();
    });
    return nextGeneration;
  }

  await watcher.replace(first.watchFiles);

  const dispatch = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      if (!embedded && request.headers.host !== expectedHost) {
        json(response, 403, { ok: false, error: { code: "INVALID_HOST", message: "request Host does not match this dev session" } });
        return;
      }
      const url = new URL(request.url ?? "/", origin || "http://127.0.0.1");
      const isApi = url.pathname.startsWith("/api/");
      if (isApi && !embedded) {
        const requestOrigin = request.headers.origin;
        const sameSiteFetch = request.headers["sec-fetch-site"] === "same-origin";
        if (requestOrigin !== origin && !(requestOrigin === undefined && sameSiteFetch)) {
          json(response, 403, { ok: false, error: { code: "INVALID_ORIGIN", message: "cross-origin dev request rejected" } });
          return;
        }
      }
      if (request.method === "POST" && url.pathname === "/api/bootstrap") {
        const body = await bodyJson(request);
        if (!bootstrapAvailable || body.capability !== bootstrap) {
          json(response, 403, { ok: false, error: { code: "INVALID_CAPABILITY", message: "bootstrap capability is invalid or already used" } });
          return;
        }
        bootstrapAvailable = false;
        json(response, 200, { ok: true }, {
          "Set-Cookie": `${sessionCookieName(origin)}=${credential}; HttpOnly; SameSite=Strict; Path=/`,
        });
        return;
      }
      if (!embedded && isApi && cookie(request, sessionCookieName(origin)) !== credential) {
        json(response, 401, { ok: false, error: { code: "UNAUTHORIZED", message: "dev session credential required" } });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/canvas/ack") {
        const session = url.searchParams.get("session");
        const saved = state.canvas?.variations?.some(item => item.receipt === session) ||
          (state.canvas?.phase === "finished" && state.canvas.session === session);
        json(response, 200, {received: !!session && !!saved && hasAcknowledgement(projectPath,session)});
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/canvas/take") {
        const {action,generation:expected,id} = await bodyJson(request);
        const archived = action === "history" && !incoming ? history.find(id) : undefined;
        const next = archived?.project ?? (action === "open" ? incoming : action === "previous" ? previous :
          action === "current" && state.comparing ? audition : undefined);
        if (!next || canvasBusy || expected !== state.generation || state.buildStatus !== "ready")
          throw new AudioCodeError("UNKNOWN_REVISION", "Take unavailable");
        canvasBusy = true;
        try {
          await applyRevision(++generation,next,undefined,action === "open" ? undefined : (archived?.item.id ?? (action === "previous")));
          json(response,200,{ok:true});
        } finally { canvasBusy = false; }
        return;
      }
      if (request.method === "POST" && (url.pathname === "/api/canvas/preview" || url.pathname === "/api/canvas/keep")) {
        const body = await bodyJson(request);
        const snapshot = state.canvas;
        const current = () => !closed && snapshot === state.canvas && state.buildStatus === "ready"
          && body.generation === state.generation && body.session === snapshot?.session;
        if (!snapshot || canvasBusy || state.comparing || !current()) throw new AudioCodeError("UNKNOWN_REVISION", "Canvas changed or busy");
        canvasBusy = true;
        try {
          if (url.pathname === "/api/canvas/keep") {
            const updated = await keepChoice(projectPath, snapshot, body, state, current);
            if (!current()) throw new AudioCodeError("UNKNOWN_REVISION", "Canvas was replaced");
            if (body.action === "capture") history.capture(audition, state.take, updated);
            state.canvas = updated;
            sendState();
          } else {
            if (incoming) throw new AudioCodeError("UNKNOWN_REVISION", "Open the new take to make more edits");
            const values = body.values;
            if (!validValues(snapshot.controls, values)) throw new AudioCodeError("INVALID_CANVAS", "Unsupported preview values");
            // Keep the last working take until evaluation succeeds. A source
            // save preempts this child and always wins, even on a semantic no-op.
            const controller = new AbortController();
            evaluationController = controller;
            // Prepare only this listener's idle Interactive candidate slot.
            // Reserve a monotonic generation even if validation later fails.
            const nextGeneration = ++generation;
            const owner = embedded && nativeSessions.get(embedded.listenerId);
            let preparation: Promise<void> | undefined;
            let pendingHash: string | undefined;
            evaluator.onPublished = prepared => {
              if (preparation || !owner || !current() || controller.signal.aborted ||
                  owner.playbackMode !== "interactive" || owner.candidate || owner.revision !== latest.id ||
                  prepared.projectHash === latest.projectHash || prepared.projectRoot !== latest.prepared.projectRoot ||
                  prepared.artifactRoot !== latest.prepared.artifactRoot) return;
              pendingHash = prepared.projectHash;
              preparation = owner.value.prepareRevision(prepared, nextGeneration).catch(() => {pendingHash = undefined;});
            };
            const cancel = () => { if (!response.writableEnded) controller.abort(); };
            response.once("close", cancel);
            try {
              const next = await evaluate(projectPath, watchRoots, controller.signal, values);
              if (preparation) await preparation;
              if (!current() || controller.signal.aborted || !next.canvas ||
                stableStringify(next.canvas) !== stableStringify(canvasSpec(snapshot))) {
                throw new AudioCodeError("UNKNOWN_REVISION", "Canvas was replaced");
              }
              if (owner && pendingHash === next.prepared.projectHash) {
                owner.candidate = {revision:"revision-" + nextGeneration, generation:nextGeneration};
              }
              await applyRevision(nextGeneration, next, {...snapshot, values});
            } finally {
              response.off("close", cancel);
              if (evaluationController === controller) {
                evaluator.onPublished = undefined;
                evaluationController = undefined;
              }
            }
          }
          json(response, 200, {ok:true, generation:state.generation, canvas:state.canvas});
        } finally { canvasBusy = false; }
        return;
      }
      const metadataMatch = /^\/api\/metadata\/(parts|timeline|notes|grid|waveform|scope)$/.exec(url.pathname);
      if (request.method === "POST" && metadataMatch) {
        const body = await bodyJson(request);
        const revision = typeof body.revision === "string" ? revisions.get(body.revision) : undefined;
        if (!revision) throw new AudioCodeError("UNKNOWN_REVISION", "metadata revision is no longer retained");
        // An optional projection must not block arrangement or note reads.
        const scope = metadataMatch[1] === "scope";
        if (scope ? scopeController : metadataController) throw new AudioCodeError("RESOURCE_LIMIT", "one query of this class may run per selected project");
        if (body.query === null || typeof body.query !== "object" || Array.isArray(body.query)) throw new AudioCodeError("INVALID_COMPANION_QUERY", "metadata query must be an object");
        const controller = new AbortController();
        if (scope) scopeController = controller;
        else metadataController = controller;
        const disconnected = (): void => { if (!response.writableEnded) controller.abort(); };
        response.once("close", disconnected);
        try {
          const query = body.query as Record<string, unknown>;
          let data: unknown;
          if (scope) {
            if (revision !== latest || !state.canvas || state.comparing) throw new AudioCodeError("UNKNOWN_REVISION","Canvas revision was replaced");
            let owner: NativeDevSession | undefined;
            const timeout = setTimeout(()=>controller.abort(), 5000);
            try {
              data = await inspectSignal(query, state.canvas.layout, revision.plan.sourceDurationFrames, revision.plan.sampleRate,
                async () => owner = await openNative(revision,"interactive",INTERACTIVE_PLAYBACK_PROFILE), controller.signal);
              if (revision !== latest || controller.signal.aborted) throw new AudioCodeError("CANCELLED","Canvas audio was replaced");
            } finally {
              clearTimeout(timeout);
              if (owner) ownedNativeSessions.delete(owner);
            }
          } else {
            data = await queryMetadata(metadataMatch[1] as MetadataKind, revision.prepared,
              revision.provenancePath, revision.plan.sampleRate, query, controller.signal, metadataReader);
          }
          if (closed || revisions.get(revision.id) !== revision) throw new AudioCodeError("CANCELLED", "metadata revision was replaced");
          json(response, 200, {ok: true, revision: revision.id, projectHash: revision.projectHash, data});
        } finally {
          response.off("close", disconnected);
          if (scopeController === controller) scopeController = undefined;
          if (metadataController === controller) metadataController = undefined;
        }
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/state") {
        refreshResourceUsage();
        json(response, 200, { ok: true, state });
        return;
      }
      if (request.method === "GET" && url.pathname === "/api/events") {
        if (eventClients.size >= MAX_EVENT_CLIENTS) {
          json(response, 429, { ok: false, error: { code: "RESOURCE_LIMIT", message: "dev session supports at most eight event clients" } });
          return;
        }
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
        eventClients.add(response);
        response.write(`id: ${state.sequence}\nevent: state\ndata: ${JSON.stringify(state)}\n\n`);
        request.on("close", () => eventClients.delete(response));
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/rebuild") {
        await bodyJson(request);
        const acceptedGeneration = beginRebuild([projectPath]);
        json(response, 202, { ok: true, generation: acceptedGeneration });
        return;
      }
      if(request.method==='POST'&&url.pathname==='/api/mix'){
        const body=await bodyJson(request),clientId=clientIdFor(body);
        if(body.action!=='state'&&body.action!=='apply')throw new AudioCodeError('INVALID_DEV_REQUEST','mix action must be state or apply');
        if(body.replaceUnplayedOwner!==undefined&&typeof body.replaceUnplayedOwner!=='boolean')throw new AudioCodeError('INVALID_DEV_REQUEST','replaceUnplayedOwner must be boolean');
        if(body.revision!==latest.id||body.projectHash!==latest.projectHash||state.buildStatus!=='ready')throw new AudioCodeError('STALE_MIX','mix must address the current ready revision');
        const revision=latest,adjustments=body.action==='apply'?validateAdjustments(body.adjustments):null;
        if(adjustments&&(!Number.isSafeInteger(body.expectedGeneration)||Number(body.expectedGeneration)<0))throw new AudioCodeError('INVALID_MIX','mix requires an acknowledged generation');
        if(mixPending.size>=MAX_PLAYBACK_CLIENTS||mixPending.has(clientId))throw new AudioCodeError('RESOURCE_LIMIT','one mix request may run per listener');
        if(adjustments)mixMemory(clientId).admit(adjustments);
        const controller=new AbortController();let finish!:()=>void;
        const done=new Promise<void>(resolve=>{finish=resolve;});mixPending.set(clientId,{done,controller});
        const current=()=>{if(closed||controller.signal.aborted||latest!==revision||state.buildStatus!=='ready')throw new AudioCodeError('STALE_MIX','mix owner or revision was replaced');};
        try {
          await activeRenders.get(clientId)?.done;current();
          let slot=nativeSessions.get(clientId);
          // Mix state can prepare an owner before the browser creates any audio
          // context. Explicitly replace only that zero-cursor Interactive owner;
          // restoration still checks exact target compatibility in native.
          if(body.action==='state'&&body.replaceUnplayedOwner===true&&slot?.playbackMode==='interactive'
            &&slot.revision!==revision.id&&slot.value.opened.cursorFrame===0){closeNativeSession(clientId);slot=undefined;}
          if(slot&&(slot.revision!==revision.id||slot.playbackMode!=='interactive'))throw new AudioCodeError('REVISION_NOT_READY','adopt the Interactive revision before changing its mix');
          if(!slot){
            if(nativeSessions.size>=MAX_PLAYBACK_CLIENTS)throw new AudioCodeError('RESOURCE_LIMIT','too many native playback owners');
            const owner=await openNative(revision,'interactive',INTERACTIVE_PLAYBACK_PROFILE,clientId);
            try {current();}catch(error){owner.kill();ownedNativeSessions.delete(owner);throw error;}
            slot={revision:revision.id,playbackMode:'interactive',playbackProfile:INTERACTIVE_PLAYBACK_PROFILE,value:owner,transportEpoch:0};
            ownedNativeSessions.add(owner);nativeSessions.set(clientId,slot);rememberMix(clientId,owner);
            playbackDurationFrames.set(`${revision.id}\u0000interactive\u0000${INTERACTIVE_PLAYBACK_PROFILE}`,owner.opened.durationFrames);
          }
          const applied=adjustments?await slot.value.applyMix(revision.projectHash,Number(body.expectedGeneration),adjustments):null;
          current();if(nativeSessions.get(clientId)!==slot)throw new AudioCodeError('STALE_MIX','native owner was replaced');
          rememberMix(clientId,slot.value,[],!!adjustments);
          json(response,200,{ok:true,revision:revision.id,projectHash:revision.projectHash,mixState:slot.value.opened.mixState,
            removedMixTargets:mixMemory(clientId).read()!.removedMixTargets,takeId:slot.value.opened.takeId,applied});
        } finally {mixPending.delete(clientId);finish();}
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/release") {
        const body = await bodyJson(request);
        const clientId = clientIdFor(body);
        mixPending.get(clientId)?.controller.abort();
        activeRenders.get(clientId)?.controller.abort();
        activeRenders.delete(clientId);
        closeNativeSession(clientId);
        json(response, 200, { ok: true });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/cancel") {
        const body = await bodyJson(request);
        const clientId = clientIdFor(body);
        const slot = activeRenders.get(clientId);
        const cancelled = slot?.requestId ?? null;
        slot?.controller.abort();
        if ((slot?.playbackMode ?? nativeSessions.get(clientId)?.playbackMode) !== "interactive") {
          if (activeRenders.get(clientId) === slot) activeRenders.delete(clientId);
          closeNativeSession(clientId);
        }
        json(response, 200, { ok: true, cancelled });
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/candidate") {
        const body = await bodyJson(request);
        const clientId = clientIdFor(body);
        await mixPending.get(clientId)?.done;
        const session = nativeSessions.get(clientId);
        const revision = typeof body.revision === "string" ? revisions.get(body.revision) : undefined;
        if (!session || session.playbackMode !== "interactive") {
          throw new AudioCodeError("NATIVE_SESSION_NOT_READY", "Interactive playback must open before candidate preparation");
        }
        // An accepted commit remains queryable after its HTTP/audio response
        // fails, including while a newer source generation is building.
        if (body.action === "status" && session.lastApplication && session.lastApplication.revision === body.revision) {
          const application = session.lastApplication.value;
          json(response, 200, {ok:true, revision:body.revision, generation:application.generation,
            status:{state:"applied", application}});
          return;
        }
        if (!revision || revision.id !== latest.id || state.buildStatus !== "ready") {
          throw new AudioCodeError("STALE_REVISION", "candidate revision is unavailable or superseded");
        }
        if (body.action === "prepare") {
          if (session.candidate?.revision !== revision.id) {
            // Pin the requested revision before awaiting metadata dispatch.
            session.candidate = {revision: revision.id, generation: revision.generation};
            try { await session.value.prepareRevision(revision.prepared, revision.generation); }
            catch (error) {
              if (session.candidate?.revision === revision.id) delete session.candidate;
              throw error;
            }
          }
        } else if (body.action !== "status") {
          throw new AudioCodeError("INVALID_DEV_REQUEST", "candidate action must be prepare or status");
        }
        if (session.candidate?.revision !== revision.id) throw new AudioCodeError("STALE_REVISION", "candidate was superseded");
        const status = await session.value.candidateStatus(revision.generation);
        json(response, 200, {ok:true, revision:revision.id, generation:revision.generation, status});
        return;
      }
      if (request.method === "POST" && url.pathname === "/api/excerpts") {
        const body = await bodyJson(request);
        const clientId = clientIdFor(body);
        await mixPending.get(clientId)?.done;
        if(closed)throw new AudioCodeError("CANCELLED","project owner was released");
        if (body.playbackMode !== "exact" && body.playbackMode !== "fast" && body.playbackMode !== "interactive") {
          throw new AudioCodeError("INVALID_PLAYBACK_MODE", "playbackMode must explicitly be exact, fast or interactive");
        }
        const playbackMode = body.playbackMode;
        // A rendered listen must use the authored offline chain, even when
        // the native Exact session could play this revision.
        const offline = body.offline === true;
        if (body.offline !== undefined && (!offline || playbackMode !== "exact")) {
          throw new AudioCodeError("INVALID_PLAYBACK_MODE", "offline listening requires an Exact render");
        }
        const selectedProfile = body.playbackProfile;
        if (selectedProfile !== EXACT_PLAYBACK_PROFILE && selectedProfile !== FAST_PLAYBACK_PROFILE && selectedProfile !== INTERACTIVE_PLAYBACK_PROFILE) {
          throw new AudioCodeError("INVALID_PLAYBACK_PROFILE", "playbackProfile must name a supported audition algorithm");
        }
        if (selectedProfile !== playbackProfile(playbackMode)) {
          throw new AudioCodeError("INVALID_PLAYBACK_PROFILE", "playback mode and audition profile are incompatible");
        }
        const revisionId = body.revision === undefined ? latest.id : body.revision;
        const transportEpoch = body.transportEpoch === undefined ? 0 : body.transportEpoch;
        if (typeof revisionId !== "string" || !revisions.has(revisionId)) {
          json(response, 200, {
            ok: false,
            revision: typeof revisionId === "string" ? revisionId : null,
            transportEpoch,
            error: {
              code: "UNKNOWN_REVISION",
              message: "excerpt revision is not retained by this dev session",
            },
          });
          return;
        }
        if (!Number.isSafeInteger(transportEpoch) || (transportEpoch as number) < 0) {
          throw new AudioCodeError("INVALID_DEV_REQUEST", "transportEpoch must be a non-negative safe integer");
        }
        const applyGeneration = body.applyGeneration;
        const applicationFrame = body.applicationFrame;
        if (applicationFrame !== undefined && (applyGeneration === undefined || !Number.isSafeInteger(applicationFrame) || (applicationFrame as number) < 0)) {
          throw new AudioCodeError("INVALID_DEV_REQUEST", "revision application frame must be a non-negative integer");
        }
        if (applyGeneration !== undefined && (!Number.isSafeInteger(applyGeneration) || (applyGeneration as number) <= 0 || playbackMode !== "interactive")) {
          throw new AudioCodeError("INVALID_DEV_REQUEST", "candidate generation must be a positive Interactive generation");
        }
        const revision = revisions.get(revisionId)!;
        const sessionKey = `${revision.id}\u0000${playbackMode}\u0000${selectedProfile}`;
        const knownDurationFrames = offline ? revision.plan.sourceDurationFrames
          : playbackDurationFrames.get(sessionKey) ?? revision.plan.sourceDurationFrames;
        const knownDurationSeconds = knownDurationFrames / revision.plan.sampleRate;
        const startSeconds = body.startSeconds;
        if (typeof startSeconds !== "number" || !Number.isFinite(startSeconds) || startSeconds < 0 || startSeconds >= knownDurationSeconds) {
          throw new AudioCodeError("INVALID_TIME_RANGE", "excerpt start must be inside the selected revision duration");
        }
        const excerptSeconds = playbackMode === "interactive" ? (startSeconds === 0 ? 0.075 : 0.1) : EXCERPT_SECONDS;
        const requestedEnd = body.endSeconds === undefined ? startSeconds + excerptSeconds : body.endSeconds;
        if (typeof requestedEnd !== "number" || !Number.isFinite(requestedEnd) || requestedEnd <= startSeconds) {
          throw new AudioCodeError("INVALID_TIME_RANGE", "excerpt end must be finite and after its start");
        }
        const endSeconds = Math.min(requestedEnd, startSeconds + excerptSeconds, knownDurationSeconds);
        const requestId = typeof body.requestId === "string" && body.requestId.length <= 128
          ? body.requestId
          : randomBytes(12).toString("base64url");
        const prior = activeRenders.get(clientId);
        const latestEpoch = Math.max(prior?.transportEpoch ?? -1, nativeSessions.get(clientId)?.transportEpoch ?? -1);
        if (playbackMode === "interactive" && (transportEpoch as number) < latestEpoch) {
          json(response,200,{ok:false,revision:revision.id,transportEpoch,error:{code:"CANCELLED",message:"transport epoch is obsolete"}});
          return;
        }
        prior?.controller.abort();
        if (prior && prior.playbackMode !== "interactive") closeNativeSession(clientId);
        if (renderWorkers.size >= MAX_ACTIVE_RENDERS) {
          throw new AudioCodeError("RESOURCE_LIMIT", "dev session supports at most eight render workers");
        }
        let finish!: () => void;
        const done = new Promise<void>(resolve => {finish = resolve;});
        const slot: ActiveRender = {
          done, finish,
          controller: new AbortController(),
          requestId,
          revision: revision.id,
          transportEpoch: transportEpoch as number,
          playbackMode,
          playbackProfile: selectedProfile,
          clientId,
        };
        activeRenders.set(clientId, slot);
        renderWorkers.add(slot);
        state.renderStatus = "rendering";
        state.renderRevision = revision.id;
        state.requestId = requestId;
        state.error = null;
        sendState();
        try {
          if (prior?.playbackMode === "interactive") await prior.done;
          if (slot.controller.signal.aborted) throw new AudioCodeError("CANCELLED", "excerpt was superseded before native dispatch");
          for (const [handle, record] of excerpts) {
            if (playbackMode !== "interactive" && record.revision === revision.id
              && (!offline || record.backend === "exact-render")
              && record.playbackMode === playbackMode
              && record.playbackProfile === selectedProfile
              && record.requestedStartSeconds === startSeconds
              && record.requestedEndSeconds === endSeconds) {
              const cachedRecord: ExcerptRecord = { ...record, transportEpoch: transportEpoch as number };
              if (offline) closeNativeSession(clientId);
              json(response, 200, {
                ok: true,
                requestId,
                revision: revision.id,
                transportEpoch,
                excerpt: publicExcerpt(cachedRecord, handle, true),
              });
              return;
            }
          }
          const sessionAudio = offline ? undefined : await nativeExcerpt(
            revision,
            startSeconds,
            endSeconds,
            slot.controller.signal,
            playbackMode,
            selectedProfile,
            clientId,
            transportEpoch as number,
            applyGeneration as number | undefined,
            applicationFrame as number | undefined,
          );
          if (sessionAudio) {
            if (activeRenders.get(clientId) !== slot || slot.controller.signal.aborted) throw new AudioCodeError("CANCELLED", "excerpt render was superseded");
            largestNativeResponseBytes = Math.max(largestNativeResponseBytes, sessionAudio.bytes.byteLength);
            const handle = randomBytes(24).toString("base64url");
            const record: ExcerptRecord = {
              bytes: sessionAudio.bytes,
              revision: revision.id,
              transportEpoch: transportEpoch as number,
              startFrame: sessionAudio.startFrame,
              endFrame: sessionAudio.endFrame,
              frames: sessionAudio.frames,
              sampleRate: sessionAudio.sampleRate,
              channels: 2,
              contentHash: sessionAudio.contentHash,
              cached: false,
              backend: "native-session",
              playbackMode,
              playbackProfile: selectedProfile,
              profileHash: sessionAudio.profileHash,
              engineProfileHash: sessionAudio.engineProfileHash,
              accuracy: playbackMode === "exact" ? "exact" : "approximate",
              takeId: sessionAudio.takeId,
              transportPolicy: sessionAudio.transportPolicy,
              processedFromFrame: sessionAudio.processedFromFrame,
              processedToFrame: sessionAudio.processedToFrame,
              work: sessionAudio.work,
              ...(sessionAudio.preFaderDependencyHash === null ? {} : {
                preFaderDependencyHash: sessionAudio.preFaderDependencyHash,
                preFaderDependencyObjects: sessionAudio.preFaderDependencyObjects,
              }),
              ...(sessionAudio.routedBranchDependencies.length === 0 ? {} : {
                routedBranchDependencies: sessionAudio.routedBranchDependencies,
              }),
              ...(sessionAudio.restoredFromFrame === undefined ? {} : {
                restoredFromFrame: sessionAudio.restoredFromFrame,
                checkpointHash: sessionAudio.checkpointHash!,
                checkpointStateBytes: sessionAudio.checkpointStateBytes!,
              }),
              requestedStartSeconds: startSeconds,
              requestedEndSeconds: endSeconds,
              playbackDurationFrames: sessionAudio.durationFrames,
              byteLength: sessionAudio.bytes.byteLength,
            };
            retainExcerpt(handle, record);
            json(response, 200, {
              ok: true,
              ...(sessionAudio.revisionApplication ? {revisionApplication: sessionAudio.revisionApplication} : {}),
              requestId,
              revision: revision.id,
              transportEpoch,
              // Interactive packets aren't reused by the server. Send their
              // meter data once, without retaining it alongside WAV handles.
              excerpt: { ...publicExcerpt(record, handle), channelPeaks: sessionAudio.channelPeaks },
            });
            return;
          }
          if (playbackMode !== "exact") {
            throw new AudioCodeError(playbackMode === "interactive" ? "UNSUPPORTED_INTERACTIVE_AUDITION" : "UNSUPPORTED_FAST_AUDITION", "Selected audition mode cannot fall back to the Exact renderer");
          }
          const result = await renderPrepared(revision.prepared, "master", {
            range: sec(startSeconds, endSeconds),
            quality: "preview",
            intent: "preview",
            sampleRate: revision.plan.sampleRate,
            encoding: "wav-f32",
            tail: "truncate",
          }, slot.controller.signal);
          if (activeRenders.get(clientId) !== slot || slot.controller.signal.aborted) throw new AudioCodeError("CANCELLED", "excerpt render was superseded");
          const manifest = JSON.parse(await readFile(result.manifestPath, "utf8")) as {
            range?: { startFrame?: unknown; endFrame?: unknown };
          };
          const startFrame = manifest.range?.startFrame;
          const endFrame = manifest.range?.endFrame;
          if (!Number.isSafeInteger(startFrame) || !Number.isSafeInteger(endFrame)
            || (endFrame as number) <= (startFrame as number)) {
            throw new AudioCodeError("INVALID_ARTIFACT", "native render manifest has an invalid frame range");
          }
          const artifact = await verifiedArtifactMetadata(result.path, revision.prepared.artifactRoot);
          const handle = randomBytes(24).toString("base64url");
          const record: ExcerptRecord = {
            path: result.path,
            artifactRoot: revision.prepared.artifactRoot,
            revision: revision.id,
            transportEpoch: transportEpoch as number,
            startFrame: startFrame as number,
            endFrame: endFrame as number,
            frames: (endFrame as number) - (startFrame as number),
            sampleRate: revision.plan.sampleRate,
            channels: 2,
            contentHash: result.encodedFileHash,
            cached: result.cached,
            backend: "exact-render",
            playbackMode,
            playbackProfile: selectedProfile,
            accuracy: "exact",
            requestedStartSeconds: startSeconds,
            requestedEndSeconds: endSeconds,
            playbackDurationFrames: revision.plan.sourceDurationFrames,
            byteLength: artifact.byteLength,
          };
          if (activeRenders.get(clientId) !== slot || slot.controller.signal.aborted) throw new AudioCodeError("CANCELLED", "excerpt render was superseded");
          retainExcerpt(handle, record);
          if (offline) closeNativeSession(clientId);
          json(response, 200, {
            ok: true,
            requestId,
            revision: revision.id,
            transportEpoch,
            excerpt: publicExcerpt(record, handle),
          });
        } catch (error) {
          // Cancelling also closes the native session during open/range/seek,
          // before advance installs its abort listener. Preserve the request's
          // cancellation outcome even if that shutdown rejects a pending command.
          const failure = slot.controller.signal.aborted
            ? { code: "CANCELLED", message: "excerpt render was superseded" }
            : errorValue(error);
          if (failure.code === "CANCELLED") {
            json(response, 200, {
              ok: false,
              revision: revision.id,
              transportEpoch,
              error: failure,
            });
            return;
          }
          if (activeRenders.get(clientId) === slot) {
            state.renderStatus = "error";
            state.error = failure;
          }
          throw error;
        } finally {
          slot.finish();
          renderWorkers.delete(slot);
          if (activeRenders.get(clientId) === slot) activeRenders.delete(clientId);
          const newestActive = [...activeRenders.values()].at(-1);
          if (newestActive) {
            state.renderStatus = "rendering";
            state.renderRevision = newestActive.revision;
            state.requestId = newestActive.requestId;
          } else if (state.renderStatus === "rendering") {
            state.renderStatus = "idle";
            state.renderRevision = null;
            state.requestId = null;
          } else {
            state.renderRevision = null;
            state.requestId = null;
          }
          sendState();
        }
        return;
      }
      const audioMatch = request.method === "GET" ? /^\/api\/audio\/([A-Za-z0-9_-]{32})$/.exec(url.pathname) : null;
      if (audioMatch) {
        const record = excerpts.get(audioMatch[1]!);
        if (!record) {
          json(response, 404, { ok: false, error: { code: "ARTIFACT_NOT_FOUND", message: "audio handle is unknown to this session" } });
          return;
        }
        const bytes = record.bytes ?? await verifiedArtifact(record.path!, record.artifactRoot!);
        response.writeHead(200, {
          "Content-Type": "audio/wav",
          "Content-Length": bytes.byteLength,
          // Interactive commands always publish fresh opaque handles. The
          // player replays its bounded decoded PCM, never those URLs. Avoid
          // feeding every short-lived WAV into the browser's disk cache.
          "Cache-Control": record.playbackMode === "interactive" ? "private, no-store" : "private, immutable, max-age=31536000",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'none'",
        });
        response.end(bytes);
        return;
      }
      // Safari can request the conventional icon even when HTML declares a data favicon.
      if (request.method === "GET" && url.pathname === "/favicon.ico") {
        response.writeHead(204, { "Cache-Control": "no-store" });
        response.end();
        return;
      }
      if (request.method === "GET" && await serveBrowserAsset(url.pathname, response)) return;
      json(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "dev route not found" } });
    } catch (error) {
      const failure = errorValue(error);
      const status = failure.code === "RESOURCE_LIMIT" ? 413
        : failure.code === "CANCELLED" || failure.code === "UNKNOWN_REVISION" ? 409
          : 400;
      json(response, status, { ok: false, error: failure });
    }
  };
  const server: Server = createServer(dispatch);

  if (!embedded) await new Promise<void>((resolveListening, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.off("listening", onListening);
      evaluator.close();
      watcher.close();
      reject(new AudioCodeError("DEV_SERVER_START_FAILED", error.code === "EADDRINUSE" ? `loopback port ${port} is already in use` : error.message));
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolveListening();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
  const address = embedded ? {port:0} : server.address();
  if (!address || typeof address === "string") throw new AudioCodeError("DEV_SERVER_START_FAILED", "loopback server did not expose a TCP address");
  expectedHost = `127.0.0.1:${address.port}`;
  origin = `http://${expectedHost}`;
  const browserUrl = `${origin}/#bootstrap=${bootstrap}`;
  if (!embedded && options.open !== false) openBrowser(browserUrl);

  return {
    url: origin,
    browserUrl,
    projectPath,
    pid: process.pid,
    port: address.port,
    plan: first.plan,
    dispatch,
    snapshot: () => { refreshResourceUsage(); return {...state}; },
    close: async () => {
      closed = true;
      for(const pending of mixPending.values())pending.controller.abort();
      metadataController?.abort();
      metadataReader.close();
      scopeController?.abort();
      evaluator.close();
      watcher.close();
      evaluationController?.abort();
      for (const slot of activeRenders.values()) slot.controller.abort();
      activeRenders.clear();
      // Owner teardown has no remaining audio consumer. Terminate immediately
      // rather than queueing shutdown behind an obsolete native command.
      for (const session of ownedNativeSessions) session.kill();
      ownedNativeSessions.clear();
      nativeSessions.clear();
      for (const client of eventClients) client.end();
      eventClients.clear();
      if (!server.listening) return;
      await new Promise<void>((resolveClosed, reject) => {
        server.close((error) => error ? reject(error) : resolveClosed());
        server.closeAllConnections?.();
      });
    },
  };
}

export async function serveBrowserAsset(pathname: string, response: ServerResponse): Promise<boolean> {
  if (pathname === "/canvas-panel.html") {
    servePanel(response);
    return true;
  }
  // Only generated Vite asset basenames are admitted; no filesystem path API.
  const asset = pathname === "/" || pathname === "/index.html" ? "index.html"
    : /^\/assets\/[A-Za-z0-9_.-]+\.(js|css|woff2?)$/.test(pathname) ? pathname.slice(1)
      : undefined;
  if (asset) {
    const type = asset.endsWith(".html") ? "text/html; charset=utf-8"
      : asset.endsWith(".css") ? "text/css; charset=utf-8"
    : asset.endsWith(".woff2") ? "font/woff2"
      : asset.endsWith(".woff") ? "font/woff" : "text/javascript; charset=utf-8";
    let bytes: Buffer;
    try { bytes = await readFile(browserAssetPath(asset)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      json(response, 404, { ok: false, error: { code: "NOT_FOUND", message: "dev asset not found" } });
      return true;
    }
    response.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; media-src 'self' blob:; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
    });
    response.end(bytes);
    return true;
  }
  return false;
}
