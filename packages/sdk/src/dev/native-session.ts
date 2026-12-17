import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  nativeEnginePath,
  writePreparedRenderOptions,
  type PreparedProject,
} from "../runtime.js";
import { AudioCodeError } from "../units.js";

import {validateAdjustments,validateMixState,validateRemovedMixTargets,sameAdjustments,mixKey,mixHashValid,
  type MixAdjustment,type MixKind,type NativeMixApplied,type NativeMixState,type RemovedMixTarget} from './mix.js';

const PROTOCOL = "native-dev-session-v19";
export const EXACT_PLAYBACK_PROFILE = "exact-playback-v1";
export const FAST_PLAYBACK_PROFILE = "limiter-envelope-audition-v1";
export const INTERACTIVE_PLAYBACK_PROFILE = "interactive-audition-v3";
export const INTERACTIVE_TRANSPORT_POLICY = "interactive-reset-v3";
export type PlaybackMode = "exact" | "fast" | "interactive";
export type PlaybackProfile = typeof EXACT_PLAYBACK_PROFILE | typeof FAST_PLAYBACK_PROFILE | typeof INTERACTIVE_PLAYBACK_PROFILE;
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_PAYLOAD_BYTES = 1024 * 1024;

export interface RoutedBranchDependency {
  readonly busId: string;
  readonly dependencyHash: string;
  readonly intervalFrames?: number;
  readonly objectHashes?: readonly string[];
  readonly reusedFrames?: number;
  readonly publishedFrames?: number;
}

interface NativeFrame {
  readonly header: Record<string, unknown>;
  readonly payload: Buffer;
}

export interface NativeSessionOpened {
  readonly mixState: NativeMixState | null;
  readonly projectHash: string;
  readonly profileHash: string;
  readonly engineProfileHash: string;
  readonly takeId: string | null;
  readonly transportPolicy: typeof INTERACTIVE_TRANSPORT_POLICY | null;
  readonly playbackMode: PlaybackMode;
  readonly playbackProfile: PlaybackProfile;
  readonly sampleRate: number;
  readonly channels: 2;
  readonly sourceDurationFrames: number;
  readonly durationFrames: number;
  readonly cursorFrame: number;
  readonly capability: "standalone-graph-v2" | "playable-timeline-v1" | "arrangement-timeline-v1";
  readonly maxAdvanceFrames: number;
  readonly firstAdvanceFrames: number;
  readonly routeLatencyFrames: number;
  readonly routeTailFrames: number;
  readonly effectStateBytesBound: number;
  readonly completeStateBytesBound: number;
  readonly effectWorkspaceBytesBound: number;
  readonly preparationBytesBound: number;
  readonly pendingPcmBytesBound: number;
  readonly preparedPcmBytes: number;
  readonly preparedKernelBytes: number;
  readonly preFaderDependencyHash: string | null;
  readonly preFaderIntervalFrames: number | null;
  readonly routedBranchDependencies: readonly RoutedBranchDependency[];
}

export interface NativeSessionAudio {
  /** Stereo sample peaks in dBFS, one per 20 ms bin intersecting this packet.
   * Interactive only. Omitted targets are below the display floor. */
  readonly channelPeaks?: readonly (readonly [MixKind, string, readonly number[]])[];
  /** Opt-in process diagnostics; never part of audio or checkpoint identity. */
  readonly executionAudit?: {
    readonly version: "execution-audit-v1";
    readonly work: {
      readonly peakPlayableVoices: number;
      readonly peakGhostVoices: number;
      readonly scopeMs: Readonly<Record<string, number>>;
    };
    readonly peakRssBytes: number | null;
  } | null;
  readonly startFrame: number;
  readonly endFrame: number;
  readonly frames: number;
  readonly processedFromFrame: number;
  readonly processedToFrame: number;
  readonly cursorFrame: number;
  readonly sampleRate: number;
  readonly channels: 2;
  readonly sourceDurationFrames: number;
  readonly durationFrames: number;
  readonly encoding: "wav-f32";
  readonly contentHash: string;
  readonly profileHash: string;
  readonly engineProfileHash: string;
  readonly takeId: string | null;
  readonly transportPolicy: typeof INTERACTIVE_TRANSPORT_POLICY | null;
  readonly playbackMode: PlaybackMode;
  readonly playbackProfile: PlaybackProfile;
  readonly work: {
    readonly sourceFrames: number;
    readonly timelineFrames: number;
    readonly clipFrames: number;
    readonly limiterFrames: number;
    readonly limiterRetainedFrames: number;
    readonly effectFrames: number;
    readonly effectRetainedFrames: number;
    readonly effectStateBytesBound: number;
    readonly dependencyReusedFrames: number;
    readonly dependencyPublishedFrames: number;
    readonly branchReusedFrames: number;
    readonly branchPublishedFrames: number;
  };
  readonly preFaderDependencyHash: string | null;
  readonly preFaderDependencyObjects: readonly string[];
  readonly routedBranchDependencies: readonly RoutedBranchDependency[];
  readonly bytes: Buffer;
  readonly restoredFromFrame?: number;
  readonly checkpointHash?: string;
  readonly checkpointStateBytes?: number;
}

export interface NativeSessionRange {
  readonly startFrame: number;
  readonly endFrame: number;
  readonly frames: number;
  readonly sampleRate: number;
  readonly durationFrames: number;
  readonly cursorFrame: number;
}

export interface InteractiveInitialization {
  readonly anchorFrame: number;
  readonly destinationFrame: number;
  readonly warmupFrames: number;
  readonly lookaheadFrames: number;
  readonly sourceFrames: number;
  readonly timelineFrames: number;
  readonly clipFrames: number;
  readonly limiterFrames: number;
  readonly effectFrames: number;
  readonly indexNodesVisited: number;
}

export interface NativeSessionSeek {
  readonly takeId: string | null;
  readonly transportPolicy: string | null;
  readonly initialization: InteractiveInitialization | null;
  readonly targetFrame: number;
  readonly cursorFrame: number;
  readonly restoredFrame: number | null;
  readonly checkpointHash: string | null;
  readonly checkpointStateBytes: number;
  readonly preFaderDependencyHash: string | null;
  readonly preFaderDependencyObjects: readonly string[];
}

export type NativeCandidateStatus = {readonly state: "preparing"}
  | {readonly state: "ready"; readonly candidate: NativeSessionOpened}
  | {readonly state: "failed"; readonly error: {readonly code: string; readonly message: string; readonly details?: Record<string,unknown> | null}};

export interface NativeRevisionApplied {
  readonly mixState:NativeMixState;
  readonly removedMixTargets:readonly RemovedMixTarget[];
  readonly generation: number;
  readonly classification: "no-op" | "parameters" | "fader" | "notes" | "timeline" | "initialize-group";
  readonly applicationFrame: number;
  readonly previousCursorFrame: number;
  readonly transportRebased: boolean;
  readonly retainedVoices: number;
  readonly retiredVoices: number;
  readonly eventPolicy: "retain-unique-bindings-retire-changed-no-retroactive-noteons-v1";
  readonly session: NativeSessionOpened;
  readonly initialization: InteractiveInitialization | null;
}

function frameBytes(header: Record<string, unknown>): Buffer {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  if (json.byteLength === 0 || json.byteLength > MAX_HEADER_BYTES) {
    throw new AudioCodeError("RESOURCE_LIMIT", "native session command exceeds 64 KiB");
  }
  const frame = Buffer.allocUnsafe(8 + json.byteLength);
  frame.writeUInt32BE(json.byteLength, 0);
  json.copy(frame, 4);
  frame.writeUInt32BE(0, 4 + json.byteLength);
  return frame;
}

function sessionFailure(header: Record<string, unknown>): AudioCodeError {
  const error = header.error && typeof header.error === "object"
    ? header.error as Record<string, unknown>
    : {};
  return new AudioCodeError(
    typeof error.code === "string" ? error.code : "NATIVE_SESSION_ERROR",
    typeof error.message === "string" ? error.message : "native session request failed",
    error.details && typeof error.details === "object" ? error.details as Record<string,unknown> : undefined,
  );
}

function validateOpened(first: NativeFrame, projectHash: string, sampleRate: number,
  playbackMode: PlaybackMode, playbackProfile: PlaybackProfile): NativeSessionOpened {
    const opened = first.header as unknown as NativeSessionOpened;
    const validTake = playbackMode === "interactive"
      ? opened.transportPolicy === INTERACTIVE_TRANSPORT_POLICY && typeof opened.takeId === "string" && /^sha256:[0-9a-f]{64}$/.test(opened.takeId)
      : opened.transportPolicy === null && opened.takeId === null;
    if (!validTake || !Number.isSafeInteger(opened.firstAdvanceFrames) || opened.firstAdvanceFrames <= 0 || opened.firstAdvanceFrames > opened.maxAdvanceFrames
      || first.payload.byteLength !== 0 || opened.projectHash !== projectHash
      || opened.sampleRate !== sampleRate || opened.channels !== 2
      || !Number.isSafeInteger(opened.cursorFrame) || opened.cursorFrame < 0 || opened.cursorFrame > opened.durationFrames
      || opened.playbackMode !== playbackMode || opened.playbackProfile !== playbackProfile
      || typeof opened.profileHash !== "string" || typeof opened.engineProfileHash !== "string"
      || !Number.isSafeInteger(opened.sourceDurationFrames) || opened.sourceDurationFrames <= 0
      || !Number.isSafeInteger(opened.durationFrames) || opened.durationFrames < opened.sourceDurationFrames
      || !["standalone-graph-v2", "playable-timeline-v1", "arrangement-timeline-v1"].includes(opened.capability)
      || !Number.isSafeInteger(opened.maxAdvanceFrames) || opened.maxAdvanceFrames <= 0
      || !Number.isSafeInteger(opened.routeLatencyFrames) || opened.routeLatencyFrames < 0
      || !Number.isSafeInteger(opened.routeTailFrames) || opened.routeTailFrames < 0
      || !Number.isSafeInteger(opened.effectStateBytesBound) || opened.effectStateBytesBound < 0
      || !Number.isSafeInteger(opened.completeStateBytesBound)
      || opened.completeStateBytesBound < opened.effectStateBytesBound
      || opened.completeStateBytesBound > 16 * 1024 * 1024
      || !Number.isSafeInteger(opened.pendingPcmBytesBound) || opened.pendingPcmBytesBound < 0 || (playbackMode === "interactive" && opened.pendingPcmBytesBound > 16 * 1024 * 1024)
      || !Number.isSafeInteger(opened.preparationBytesBound) || opened.preparationBytesBound < 0 || opened.preparationBytesBound > 64 * 1024 * 1024
      || !Number.isSafeInteger(opened.effectWorkspaceBytesBound) || opened.effectWorkspaceBytesBound < 0 || opened.effectWorkspaceBytesBound > 64 * 1024 * 1024
      || !Number.isSafeInteger(opened.preparedPcmBytes) || opened.preparedPcmBytes < 0 || opened.preparedPcmBytes > 512 * 1024 * 1024
      || !Number.isSafeInteger(opened.preparedKernelBytes) || opened.preparedKernelBytes < 0 || opened.preparedKernelBytes > 64 * 1024 * 1024
      || !(opened.preFaderDependencyHash === null || /^sha256:[0-9a-f]{64}$/.test(opened.preFaderDependencyHash))
      || !(opened.preFaderIntervalFrames === null || (Number.isSafeInteger(opened.preFaderIntervalFrames) && opened.preFaderIntervalFrames === sampleRate))
      || (opened.preFaderDependencyHash === null) !== (opened.preFaderIntervalFrames === null)
      || !Array.isArray(opened.routedBranchDependencies)
      || opened.routedBranchDependencies.length > 2
      || opened.routedBranchDependencies.some((branch) =>
        typeof branch.busId !== "string" || branch.busId.length === 0
        || !/^sha256:[0-9a-f]{64}$/.test(branch.dependencyHash)
        || branch.intervalFrames !== sampleRate)) {
      throw new AudioCodeError("INVALID_SESSION_FRAME", "native session opened with invalid metadata");
    }
    const mixState=playbackMode==='interactive'?validateMixState(opened.mixState):null;
    if(playbackMode!=='interactive'&&opened.mixState!==null)throw new AudioCodeError('INVALID_SESSION_FRAME','ordinary playback cannot carry a temporary mix');
    return Object.freeze({...opened,mixState});
}

export class NativeDevSession {
  readonly #child: ChildProcessWithoutNullStreams;
  #opened: NativeSessionOpened | undefined;
  #buffer = Buffer.alloc(0);
  #stderr = "";
  #frames: NativeFrame[] = [];
  #waiters: Array<{ resolve(frame: NativeFrame): void; reject(error: Error): void }> = [];
  #closed = false;
  #commands: Promise<unknown> = Promise.resolve();
  #candidate: { generation: number; projectHash: string } | undefined;

  #serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.#commands.then(work);
    this.#commands = result.catch(() => {});
    return result;
  }


  private constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
  }

  get opened(): NativeSessionOpened {
    if (!this.#opened) throw new AudioCodeError("NATIVE_SESSION_NOT_READY", "native session has not opened");
    return this.#opened;
  }

  static async open(
    prepared: PreparedProject,
    sampleRate: 44_100 | 48_000 | 96_000 = 48_000,
    playbackMode: PlaybackMode = "exact",
    playbackProfile: PlaybackProfile = playbackMode === "exact" ? EXACT_PLAYBACK_PROFILE : playbackMode === "fast" ? FAST_PLAYBACK_PROFILE : INTERACTIVE_PLAYBACK_PROFILE,
  ): Promise<NativeDevSession> {
    if ((playbackMode === "exact" && playbackProfile !== EXACT_PLAYBACK_PROFILE)
      || (playbackMode === "fast" && playbackProfile !== FAST_PLAYBACK_PROFILE)
      || (playbackMode === "interactive" && playbackProfile !== INTERACTIVE_PLAYBACK_PROFILE)) {
      throw new AudioCodeError("INVALID_PLAYBACK_PROFILE", "playback mode and audition profile are incompatible");
    }
    const optionsPath = await writePreparedRenderOptions(prepared, {
      range: "all",
      quality: "preview",
      intent: "preview",
      sampleRate,
      encoding: "wav-f32",
      tail: playbackMode === "exact" ? "truncate" : "auto",
    });
    const child = spawn(nativeEnginePath(), [
      "dev-session",
      "--ir", prepared.irPath,
      "--target", "master",
      "--project-root", prepared.projectRoot,
      "--artifact-root", prepared.artifactRoot,
      "--options", optionsPath,
      "--playback-mode", playbackMode,
      "--playback-profile", playbackProfile,
    ], { stdio: "pipe" });
    const placeholder = new NativeDevSession(child);
    placeholder.#attach();
    const first = await placeholder.#next(5_000);
    if (first.header.ok !== true || first.header.protocol !== PROTOCOL || first.header.type !== "opened") {
      placeholder.kill();
      throw sessionFailure(first.header);
    }
    let opened: NativeSessionOpened;
    try { opened = validateOpened(first, prepared.projectHash, sampleRate, playbackMode, playbackProfile); }
    catch (error) { placeholder.kill(); throw error; }
    placeholder.#opened = Object.freeze(opened);
    return placeholder;
  }

  #attach(): void {
    this.#child.stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code !== "EPIPE") this.kill(error);
    });
    this.#child.stderr.setEncoding("utf8");
    this.#child.stderr.on("data", (chunk: string) => {
      this.#stderr = `${this.#stderr}${chunk}`.slice(-MAX_HEADER_BYTES);
    });
    this.#child.stdout.on("data", (chunk: Buffer) => {
      this.#buffer = Buffer.concat([this.#buffer, chunk]);
      try {
        this.#parse();
      } catch (error) {
        this.kill(error instanceof Error ? error : new Error(String(error)));
      }
    });
    this.#child.once("error", (error) => this.kill(error));
    this.#child.once("exit", (code, signal) => {
      this.#closed = true;
      const detail = this.#stderr.trim();
      let failure: Error = new AudioCodeError(
        "NATIVE_SESSION_CLOSED",
        detail || `native session exited with ${code ?? signal ?? "unknown status"}`,
      );
      if (detail) {
        try {
          const parsed = JSON.parse(detail) as { error?: { code?: string; message?: string; details?: Record<string, unknown> } };
          if (parsed.error) failure = new AudioCodeError(
            parsed.error.code ?? "NATIVE_SESSION_ERROR",
            parsed.error.message ?? detail,
            parsed.error.details,
          );
        } catch {}
      }
      for (const waiter of this.#waiters.splice(0)) waiter.reject(failure);
    });
  }

  #parse(): void {
    while (this.#buffer.byteLength >= 8) {
      const headerBytes = this.#buffer.readUInt32BE(0);
      if (headerBytes === 0 || headerBytes > MAX_HEADER_BYTES) {
        throw new AudioCodeError("INVALID_SESSION_FRAME", "native session response header is invalid");
      }
      if (this.#buffer.byteLength < 4 + headerBytes + 4) return;
      const payloadBytes = this.#buffer.readUInt32BE(4 + headerBytes);
      if (payloadBytes > MAX_PAYLOAD_BYTES) {
        throw new AudioCodeError("RESOURCE_LIMIT", "native session response payload exceeds 1 MiB");
      }
      const total = 8 + headerBytes + payloadBytes;
      if (this.#buffer.byteLength < total) return;
      const header = JSON.parse(this.#buffer.subarray(4, 4 + headerBytes).toString("utf8")) as Record<string, unknown>;
      const payload = Buffer.from(this.#buffer.subarray(8 + headerBytes, total));
      this.#buffer = this.#buffer.subarray(total);
      const waiter = this.#waiters.shift();
      if (waiter) waiter.resolve({ header, payload });
      else this.#frames.push({ header, payload });
    }
  }

  #send(header: Record<string, unknown>): void {
    if (this.#closed || !this.#child.stdin.writable) {
      throw new AudioCodeError("NATIVE_SESSION_CLOSED", "native session is closed");
    }
    this.#child.stdin.write(frameBytes(header));
  }

  #next(timeoutMs = 2_000): Promise<NativeFrame> {
    const queued = this.#frames.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolveFrame, rejectFrame) => {
      const waiter = {
        resolve: (frame: NativeFrame): void => { clearTimeout(timer); resolveFrame(frame); },
        reject: (error: Error): void => { clearTimeout(timer); rejectFrame(error); },
      };
      const timer = setTimeout(() => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        rejectFrame(new AudioCodeError("NATIVE_SESSION_TIMEOUT", "native session response timed out"));
      }, timeoutMs);
      this.#waiters.push(waiter);
    });
  }

  async applyMix(projectHash:string, expectedGeneration:number, adjustments:readonly MixAdjustment[]):Promise<NativeMixApplied> {
    const requested=validateAdjustments(adjustments);
    if(!Number.isSafeInteger(expectedGeneration)||expectedGeneration<0||expectedGeneration>=Number.MAX_SAFE_INTEGER)throw new AudioCodeError('INVALID_MIX','mix generation exceeds bounds');
    return this.#serial(async()=>{
      if(this.opened.playbackMode!=='interactive'||!this.opened.mixState)throw new AudioCodeError('UNSUPPORTED_MIX_MODE','temporary mix requires Interactive playback');
      if(projectHash!==this.opened.projectHash||expectedGeneration!==this.opened.mixState.generation)throw new AudioCodeError('STALE_MIX','mix project or generation is stale');
      try {
        const frame=await this.#revisionCommand('apply-mix','mix-applied',{projectHash,expectedGeneration,generation:expectedGeneration+1,adjustments:requested});
        const value=frame.header.applied as NativeMixApplied|undefined;
        if(!value||value.projectHash!==projectHash||value.mixGeneration!==expectedGeneration+1||!mixHashValid(value.mixHash)||!mixHashValid(value.takeId)
          ||value.applicationFrame!==this.opened.cursorFrame||!Number.isSafeInteger(value.processingFrame)||value.processingFrame<value.applicationFrame
          ||value.processingFrame>value.applicationFrame+this.opened.routeLatencyFrames
          ||value.transitionFrames!==((value.processingFrame===0&&value.applicationFrame===0)?0:Math.ceil(this.opened.sampleRate*3/1000))
          ||value.downstreamLatencyFrames!==this.opened.routeLatencyFrames||value.takeId===this.opened.takeId)throw new AudioCodeError('INVALID_SESSION_FRAME','native mix acknowledgement is invalid');
        const mixState=validateMixState(value.mixState);
        if(mixState.generation!==value.mixGeneration||mixState.hash!==value.mixHash||mixState.graphIdentity!==this.opened.mixState.graphIdentity||!sameAdjustments(mixState.adjustments,requested.filter(item=>item.trimDb!==0||item.mute||item.solo)))throw new AudioCodeError('INVALID_SESSION_FRAME','native mix acknowledgement differs from the requested snapshot');
        this.#opened=Object.freeze({...this.opened,takeId:value.takeId,mixState});
        return Object.freeze({...value,mixState});
      } catch(error) {
        // A native refusal leaves the owner intact. An uncertain/malformed
        // acknowledgement cannot leave the bridge using a stale audio take.
        if(!(error instanceof AudioCodeError)||!['STALE_MIX','INVALID_MIX','UNKNOWN_MIX_TARGET','UNSUPPORTED_MIX_MODE','RESOURCE_LIMIT'].includes(error.code))this.kill(error instanceof Error?error:new Error(String(error)));
        throw error;
      }
    });
  }

  /** Restore only coordinator-owned state; never browser persistence. */
  async restoreMix(projectHash:string, snapshot:NativeMixState):Promise<NativeMixApplied & {readonly removedMixTargets:readonly RemovedMixTarget[]}> {
    const saved=validateMixState(snapshot);
    if(saved.generation===0)throw new AudioCodeError('INVALID_MIX','restore requires an acknowledged mix generation');
    return this.#serial(async()=>{
      const prior=this.opened;
      if(prior.playbackMode!=='interactive'||!prior.mixState)throw new AudioCodeError('UNSUPPORTED_MIX_MODE','temporary mix requires Interactive playback');
      if(projectHash!==prior.projectHash||prior.mixState.generation!==0||prior.cursorFrame!==0)throw new AudioCodeError('STALE_MIX','restore requires a fresh owner of the selected project');
      try {
        const frame=await this.#revisionCommand('restore-mix','mix-restored',{projectHash,generation:saved.generation,graphIdentity:saved.graphIdentity,adjustments:saved.adjustments});
        const value=frame.header.applied as (NativeMixApplied & {removedMixTargets:unknown})|undefined;
        if(!value||value.projectHash!==projectHash||value.mixGeneration!==saved.generation||!mixHashValid(value.mixHash)||!mixHashValid(value.takeId)
          ||value.takeId===prior.takeId||value.applicationFrame!==0||value.processingFrame!==0||value.transitionFrames!==0
          ||value.downstreamLatencyFrames!==prior.routeLatencyFrames)throw new AudioCodeError('INVALID_SESSION_FRAME','native restore acknowledgement is invalid');
        const mixState=validateMixState(value.mixState),removedMixTargets=validateRemovedMixTargets(value.removedMixTargets);
        const removed=new Set(removedMixTargets.map(mixKey));
        if(mixState.generation!==saved.generation||mixState.hash!==value.mixHash||mixState.graphIdentity!==prior.mixState.graphIdentity
          ||removedMixTargets.some(item=>!saved.adjustments.some(old=>mixKey(old)===mixKey(item))||(item.reason==='incompatible'&&item.kind!=='graph'))
          ||!sameAdjustments(mixState.adjustments,saved.adjustments.filter(item=>!removed.has(mixKey(item)))))throw new AudioCodeError('INVALID_SESSION_FRAME','native restore reconciliation is invalid');
        this.#opened=Object.freeze({...prior,takeId:value.takeId,mixState});
        return Object.freeze({...value,mixState,removedMixTargets});
      } catch(error) {
        if(!(error instanceof AudioCodeError)||!['STALE_MIX','INVALID_MIX','UNSUPPORTED_MIX_MODE','RESOURCE_LIMIT'].includes(error.code))this.kill(error instanceof Error?error:new Error(String(error)));
        throw error;
      }
    });
  }

  prepareRevision(prepared: PreparedProject, generation: number): Promise<void> {
    return this.#serial(async () => {
      if (this.opened.playbackMode !== "interactive" || !Number.isSafeInteger(generation) || generation <= 0) {
        throw new AudioCodeError("INVALID_REVISION", "revision preparation requires Interactive playback and a positive generation");
      }
      const options = await writePreparedRenderOptions(prepared, {range: "all", quality: "preview",
        intent: "preview", sampleRate: this.opened.sampleRate as 44_100 | 48_000 | 96_000,
        encoding: "wav-f32", tail: "auto"});
      await this.#revisionCommand("prepare-revision", "revision-queued", {
        generation, projectHash: prepared.projectHash, ir: prepared.irPath, options, target: "master",
      });
      this.#candidate = {generation, projectHash: prepared.projectHash};
    });
  }

  candidateStatus(generation: number): Promise<NativeCandidateStatus> {
    return this.#serial(async () => {
      const frame = await this.#revisionCommand("candidate-status", "candidate-status", {generation});
      const status = frame.header.status as NativeCandidateStatus;
      if (!status || !["ready", "preparing", "failed"].includes(status.state)) {
        throw new AudioCodeError("INVALID_SESSION_FRAME", "candidate status is invalid");
      }
      if (status.state === "ready") {
        const expected = this.#candidate;
        if (expected?.generation !== generation) throw new AudioCodeError("STALE_REVISION", "candidate was superseded");
        validateOpened({header: status.candidate as unknown as Record<string, unknown>, payload: Buffer.alloc(0)},
          expected.projectHash, this.opened.sampleRate, this.opened.playbackMode, this.opened.playbackProfile);
      } else if (status.state === "failed" && (!status.error || typeof status.error.code !== "string" || typeof status.error.message !== "string")) {
        throw new AudioCodeError("INVALID_SESSION_FRAME", "candidate failure is invalid");
      }
      return Object.freeze(status);
    });
  }

  applyRevision(generation: number, applicationFrame?: number, previewNotes = false): Promise<NativeRevisionApplied> {
    return this.#serial(async () => {
      const expected = this.#candidate;
      if (expected?.generation !== generation) throw new AudioCodeError("STALE_REVISION", "candidate was superseded");
      if (applicationFrame !== undefined && (!Number.isSafeInteger(applicationFrame) || applicationFrame < 0)) {
        throw new AudioCodeError("INVALID_TIME_RANGE", "revision application frame is invalid");
      }
      const frame = await this.#revisionCommand("apply-revision", "revision-applied", {
        generation, applicationFrame, ...(previewNotes ? {previewNotes:true} : {}),
      });
      try {
      const applied = frame.header.applied as NativeRevisionApplied;
      if (!applied || applied.generation !== generation || applied.applicationFrame !== (applicationFrame ?? this.opened.cursorFrame)
        || applied.previousCursorFrame !== this.opened.cursorFrame
        || applied.transportRebased !== (applied.applicationFrame !== this.opened.cursorFrame)
        || !["no-op", "parameters", "fader", "notes", "timeline", "initialize-group"].includes(applied.classification) || !applied.session
        || !Number.isSafeInteger(applied.retainedVoices) || applied.retainedVoices < 0
        || !Number.isSafeInteger(applied.retiredVoices) || applied.retiredVoices < 0
        || applied.eventPolicy !== "retain-unique-bindings-retire-changed-no-retroactive-noteons-v1") {
        throw new AudioCodeError("INVALID_SESSION_FRAME", "revision application is invalid");
      }
      const opened = validateOpened({header: applied.session as unknown as Record<string, unknown>, payload: Buffer.alloc(0)},
        expected.projectHash, this.opened.sampleRate, this.opened.playbackMode, this.opened.playbackProfile);
      if (opened.cursorFrame !== applied.applicationFrame || opened.profileHash !== this.opened.profileHash
        || (applied.classification === "no-op" && opened.takeId !== this.opened.takeId)) {
        throw new AudioCodeError("INVALID_SESSION_FRAME", "revision application changed incompatible session metadata");
      }
      const mixState=validateMixState(applied.mixState);
      const removedMixTargets=validateRemovedMixTargets(applied.removedMixTargets);
      const previous=this.opened.mixState!;
      const removed=new Set(removedMixTargets.map(mixKey));
      if(mixState.generation!==previous.generation||mixState.hash!==opened.mixState?.hash||!sameAdjustments(mixState.adjustments,opened.mixState.adjustments)
        ||removedMixTargets.some(item=>!previous.adjustments.some(old=>mixKey(old)===mixKey(item)))
        ||!sameAdjustments(mixState.adjustments,previous.adjustments.filter(item=>!removed.has(mixKey(item))))
        ||(applied.classification==='no-op'&&(removed.size>0||mixState.hash!==previous.hash))) {
        const error=new AudioCodeError('INVALID_SESSION_FRAME','native revision mix reconciliation is invalid');this.kill(error);throw error;
      }
      this.#opened = opened;
      this.#candidate = undefined;
      return Object.freeze({...applied,mixState,removedMixTargets,session:opened});
      } catch(error) { this.kill(error instanceof Error?error:new Error(String(error)));throw error; }
    });
  }

  async #revisionCommand(type: string, responseType: string, fields: Record<string, unknown>): Promise<NativeFrame> {
    const requestId = randomBytes(16).toString("base64url");
    this.#send({protocol: PROTOCOL, type, requestId, ...fields});
    const frame = await this.#next(30_000);
    if (frame.header.requestId !== requestId || frame.header.protocol !== PROTOCOL || frame.payload.byteLength !== 0) {
      throw new AudioCodeError("INVALID_SESSION_FRAME", "revision response is out of order or malformed");
    }
    if (frame.header.ok !== true) throw sessionFailure(frame.header);
    if (frame.header.type !== responseType) throw new AudioCodeError("INVALID_SESSION_FRAME", "revision response type differs");
    return frame;
  }

  normalizeRange(startSeconds: number, endSeconds: number): Promise<NativeSessionRange> {
    return this.#serial(() => this.#normalizeRange(startSeconds, endSeconds));
  }

  async #normalizeRange(startSeconds: number, endSeconds: number): Promise<NativeSessionRange> {
    if (!Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) {
      throw new AudioCodeError("INVALID_TIME_RANGE", "native session range must be finite");
    }
    const requestId = randomBytes(16).toString("base64url");
    this.#send({ protocol: PROTOCOL, type: "normalize-range", requestId, startSeconds, endSeconds });
    const frame = await this.#next();
    if (frame.header.requestId !== requestId) {
      throw new AudioCodeError("INVALID_SESSION_FRAME", "native session response request ID is out of order");
    }
    if (frame.header.ok !== true) throw sessionFailure(frame.header);
    const value = frame.header as unknown as NativeSessionRange;
    if (frame.payload.byteLength !== 0 || frame.header.type !== "range-normalized"
      || !Number.isSafeInteger(value.startFrame) || value.startFrame < 0
      || !Number.isSafeInteger(value.endFrame) || value.endFrame <= value.startFrame
      || value.frames !== value.endFrame - value.startFrame
      || value.sampleRate !== this.opened.sampleRate
      || value.durationFrames !== this.opened.durationFrames
      || !Number.isSafeInteger(value.cursorFrame) || value.cursorFrame !== this.opened.cursorFrame) {
      throw new AudioCodeError("INVALID_SESSION_FRAME", "native session normalized an invalid range");
    }
    return Object.freeze(value);
  }

  advanceFrames(startFrame: number, endFrame: number, signal?: AbortSignal): Promise<NativeSessionAudio> {
    return this.#serial(() => this.#advanceFrames(startFrame, endFrame, signal));
  }

  async #advanceFrames(startFrame: number, endFrame: number, signal?: AbortSignal): Promise<NativeSessionAudio> {
    if (!Number.isSafeInteger(startFrame) || startFrame < 0
      || !Number.isSafeInteger(endFrame) || endFrame <= startFrame) {
      throw new AudioCodeError("INVALID_TIME_RANGE", "native session frame range is invalid");
    }
    const requestId = randomBytes(16).toString("base64url");
    let aborted = signal?.aborted ?? false;
    const cancel = (): void => {
      aborted = true;
      // Interactive commands are bounded; drain the one in-flight response so
      // a superseding seek can reuse its prepared native process safely.
      if (this.opened.playbackMode === "interactive") return;
      try {
        this.#send({
          protocol: PROTOCOL,
          type: "cancel",
          requestId: randomBytes(16).toString("base64url"),
          targetRequestId: requestId,
        });
      } catch {}
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      this.#send({ protocol: PROTOCOL, type: "advance", requestId, startFrame, endFrame });
      if (aborted) cancel();
      const frame = await this.#next(30_000);
      if (frame.header.requestId !== requestId) {
        throw new AudioCodeError("INVALID_SESSION_FRAME", "native session response request ID is out of order");
      }
      if (aborted && this.opened.playbackMode !== "interactive") throw new AudioCodeError("CANCELLED", "native session advance was superseded");
      if (frame.header.ok !== true) throw sessionFailure(frame.header);
      const value = frame.header as unknown as Omit<NativeSessionAudio, "bytes"> & { payloadBytes: number };
      const actualHash = `sha256:${createHash("sha256").update(frame.payload).digest("hex")}`;
      const audit = value.executionAudit;
      if (audit !== undefined && audit !== null && (typeof audit !== "object"
        || audit.version !== "execution-audit-v1" || !audit.work
        || !Number.isSafeInteger(audit.work.peakPlayableVoices) || audit.work.peakPlayableVoices < 0
        || !Number.isSafeInteger(audit.work.peakGhostVoices) || audit.work.peakGhostVoices < 0
        || !audit.work.scopeMs || typeof audit.work.scopeMs !== "object" || Array.isArray(audit.work.scopeMs)
        || Object.values(audit.work.scopeMs).some((ms) => !Number.isFinite(ms) || ms < 0)
        || (audit.peakRssBytes !== null && (!Number.isSafeInteger(audit.peakRssBytes) || audit.peakRssBytes < 0)))) {
        throw new AudioCodeError("INVALID_SESSION_FRAME", "native session audit metadata is invalid");
      }
      if (!Number.isSafeInteger(value.startFrame) || !Number.isSafeInteger(value.endFrame)
        || value.endFrame <= value.startFrame || value.frames !== value.endFrame - value.startFrame
        || value.payloadBytes !== frame.payload.byteLength
        || value.contentHash !== actualHash || value.encoding !== "wav-f32"
        || value.takeId !== this.opened.takeId || value.transportPolicy !== this.opened.transportPolicy
        || value.playbackMode !== this.opened.playbackMode
        || value.playbackProfile !== this.opened.playbackProfile
        || value.sourceDurationFrames !== this.opened.sourceDurationFrames
        || value.durationFrames !== this.opened.durationFrames
        || value.profileHash !== this.opened.profileHash
        || value.engineProfileHash !== this.opened.engineProfileHash
        || !value.work || !Number.isSafeInteger(value.work.sourceFrames)
        || !Number.isSafeInteger(value.work.timelineFrames)
        || !Number.isSafeInteger(value.work.clipFrames)
        || !Number.isSafeInteger(value.work.limiterFrames)
        || !Number.isSafeInteger(value.work.limiterRetainedFrames)
        || !Number.isSafeInteger(value.work.effectFrames)
        || !Number.isSafeInteger(value.work.effectRetainedFrames)
        || !Number.isSafeInteger(value.work.effectStateBytesBound)
        || !Number.isSafeInteger(value.work.dependencyReusedFrames)
        || !Number.isSafeInteger(value.work.dependencyPublishedFrames)
        || !Number.isSafeInteger(value.work.branchReusedFrames)
        || !Number.isSafeInteger(value.work.branchPublishedFrames)
        || !(value.preFaderDependencyHash === null || /^sha256:[0-9a-f]{64}$/.test(value.preFaderDependencyHash))
        || !Array.isArray(value.preFaderDependencyObjects)
        || value.preFaderDependencyObjects.length > 3
        || value.preFaderDependencyObjects.some((hash) => !/^sha256:[0-9a-f]{64}$/.test(hash))
        || value.preFaderDependencyHash !== this.opened.preFaderDependencyHash
        || (value.preFaderDependencyObjects.length === 0) !== (value.work.dependencyReusedFrames === 0)
        || ![0, value.frames].includes(value.work.dependencyReusedFrames)
        || !Array.isArray(value.routedBranchDependencies)
        || value.routedBranchDependencies.length > 2
        || value.routedBranchDependencies.some((branch) => {
          const opened = this.opened.routedBranchDependencies.find((entry) => entry.busId === branch.busId);
          return !opened || opened.dependencyHash !== branch.dependencyHash
            || !Array.isArray(branch.objectHashes) || branch.objectHashes.length > 3
            || branch.objectHashes.some((hash: string) => !/^sha256:[0-9a-f]{64}$/.test(hash))
            || !Number.isSafeInteger(branch.reusedFrames) || ![0, value.frames].includes(branch.reusedFrames!)
            || !Number.isSafeInteger(branch.publishedFrames) || branch.publishedFrames! < 0;
        })
        || value.work.branchReusedFrames !== value.routedBranchDependencies.reduce((sum, branch) => sum + (branch.reusedFrames ?? 0), 0)
        || value.work.branchPublishedFrames !== value.routedBranchDependencies.reduce((sum, branch) => sum + (branch.publishedFrames ?? 0), 0)) {
        throw new AudioCodeError("INVALID_SESSION_FRAME", "native session audio metadata does not match its payload");
      }
      this.#opened = Object.freeze({ ...this.opened, cursorFrame: value.cursorFrame });
      if (aborted) throw new AudioCodeError("CANCELLED", "native session advance was superseded");
      return Object.freeze({ ...value, bytes: frame.payload });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  seekFrames(targetFrame: number): Promise<NativeSessionSeek> {
    return this.#serial(() => this.#seekFrames(targetFrame));
  }

  async #seekFrames(targetFrame: number): Promise<NativeSessionSeek> {
    if (!Number.isSafeInteger(targetFrame) || targetFrame < 0 || targetFrame > this.opened.durationFrames) {
      throw new AudioCodeError("INVALID_TIME_RANGE", "native session seek frame is invalid");
    }
    const requestId = randomBytes(16).toString("base64url");
    this.#send({ protocol: PROTOCOL, type: "seek", requestId, targetFrame });
    const frame = await this.#next(30_000);
    if (frame.header.requestId !== requestId) {
      throw new AudioCodeError("INVALID_SESSION_FRAME", "native session response request ID is out of order");
    }
    if (frame.header.ok !== true) throw sessionFailure(frame.header);
    const value = frame.header as unknown as NativeSessionSeek;
    const restored = value.restoredFrame;
    const init = value.initialization;
    const validTake = this.opened.playbackMode === "interactive"
      ? value.transportPolicy === INTERACTIVE_TRANSPORT_POLICY && typeof value.takeId === "string" && /^sha256:[0-9a-f]{64}$/.test(value.takeId)
      : value.transportPolicy === null && value.takeId === null && init === null;
    const validInit = init === null || (this.opened.playbackMode === "interactive"
      && Object.values(init).every(n => Number.isSafeInteger(n) && n >= 0)
      && init.destinationFrame === targetFrame
      && init.anchorFrame === Math.max(0, targetFrame - Math.floor(this.opened.sampleRate / 4))
      && init.warmupFrames === targetFrame - init.anchorFrame
      && init.lookaheadFrames === this.opened.routeLatencyFrames
      && init.sourceFrames <= init.warmupFrames + init.lookaheadFrames);
    if (!validTake || !validInit || frame.payload.byteLength !== 0 || frame.header.type !== "seeked"
      || value.targetFrame !== targetFrame
      || !Number.isSafeInteger(value.cursorFrame) || value.cursorFrame < 0 || value.cursorFrame > targetFrame
      || !(restored === null || (Number.isSafeInteger(restored) && restored > 0 && restored === value.cursorFrame))
      || !(value.checkpointHash === null || /^sha256:[0-9a-f]{64}$/.test(value.checkpointHash))
      || (restored === null) !== (value.checkpointHash === null)
      || !Number.isSafeInteger(value.checkpointStateBytes) || value.checkpointStateBytes < 0
      || value.checkpointStateBytes > 16 * 1024 * 1024
      || (restored === null) !== (value.checkpointStateBytes === 0)
      || !(value.preFaderDependencyHash === null || /^sha256:[0-9a-f]{64}$/.test(value.preFaderDependencyHash))
      || !Array.isArray(value.preFaderDependencyObjects)
      || value.preFaderDependencyObjects.length > 1
      || value.preFaderDependencyObjects.some((hash) => !/^sha256:[0-9a-f]{64}$/.test(hash))
      || (value.preFaderDependencyHash === null) !== (value.preFaderDependencyObjects.length === 0)
      || (value.preFaderDependencyHash !== null && value.preFaderDependencyHash !== this.opened.preFaderDependencyHash)) {
      throw new AudioCodeError("INVALID_SESSION_FRAME", "native session returned invalid seek metadata");
    }
    this.#opened = Object.freeze({ ...this.opened, cursorFrame: value.cursorFrame, takeId: value.takeId });
    return Object.freeze(value);
  }

  advance(startSeconds: number, endSeconds: number, signal?: AbortSignal): Promise<NativeSessionAudio> {
    return this.#serial(() => this.#advance(startSeconds, endSeconds, signal));
  }

  async #advance(startSeconds: number, endSeconds: number, signal?: AbortSignal): Promise<NativeSessionAudio> {
    const range = await this.#normalizeRange(startSeconds, endSeconds);
    return this.#advanceFrames(range.startFrame, range.endFrame, signal);
  }

  close(): Promise<number | undefined> {
    return this.#serial(() => this.#close());
  }

  async #close(): Promise<number | undefined> {
    if (this.#closed) return undefined;
    const requestId = randomBytes(16).toString("base64url");
    let cursorFrame: number | undefined;
    try {
      this.#send({ protocol: PROTOCOL, type: "close", requestId });
      for (;;) {
        const frame = await this.#next(2_000);
        if (frame.header.requestId === requestId) {
          if (Number.isSafeInteger(frame.header.cursorFrame)) cursorFrame = frame.header.cursorFrame as number;
          break;
        }
      }
    } catch {
      // Process termination below is the bounded shutdown fallback.
    }
    this.kill();
    return cursorFrame;
  }

  kill(reason: Error = new AudioCodeError("NATIVE_SESSION_CLOSED", "native session was terminated")): void {
    if (!this.#closed) this.#child.kill("SIGTERM");
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter.reject(reason);
  }
}
