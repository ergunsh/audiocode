// One audio clock for live packets and read-only offline renders.
export function createTransport({ listeningPolicyForProject = () => "responsive", mixPending = () => false, basePath = "", validateState = value => value, validateMix = () => {throw new Error("Mix response validator is required");} } = {}) {
  const INTERACTIVE_POLICY = "interactive-reset-v3";
  const OFFLINE_CHUNK_SECONDS = 2;
  const MAX_SCHEDULED_SOURCES = 4;
  const MAX_DECODED_EXCERPTS = 32;
  const MAX_DECODED_BYTES = 64 * 1024 * 1024;
  const MAX_PLAYBACK_DURATIONS = 16;
  const PACKET_SECONDS = .1;
  const RESERVE_THRESHOLD = .15;
  const clientId = crypto.randomUUID();
  const listeners = new Set();
  let events;
  let closed = false;
  let loop = null;
  let status = { kind: "busy", label: "Connecting", detail: "Opening project…" };
  let snapshot;
  let snapshotKey;
  let state;
  let activeRevision;
  let activeDuration = 0;
  let activeSourceDuration = 0;
  let activeMode = "interactive";
  let requestedMode = "interactive";
  let listeningPolicy = "responsive";
  const RESPONSIVE = .15;
  const STABLE = .35;
  const processingLead = () => playbackDurations.get(targetKey(activeRevision, activeMode))?.processingLead ?? 0;
  // The engine primes the entire signal path. Allow an extra packet for
  // edits on long routes, without moving the audible timeline a second time.
  const interactiveAhead = () => listeningPolicy === "stable" ? STABLE
    : Math.min(STABLE, Math.max(RESPONSIVE + extraBuffer, processingLead() + PACKET_SECONDS));
  // Keep the next rendered passage queued while the current one plays.
  // Live control latency remains bounded by the chosen buffering policy.
  const scheduledLead = () => activeMode === "interactive" ? interactiveAhead() : 2 * OFFLINE_CHUNK_SECONDS;
  const interactiveCanvas = () => state?.canvas && activeMode === "interactive";
  // A tempo/length change already needs group initialization. Keep old
  // packets available during preparation. For compatible edits drain back
  // to the live cursor so held voices and effect history can migrate.
  const changingLength = () => preparingCandidate && state.revision !== activeRevision
    && state.durationSeconds !== activeSourceDuration;
  const canReadAhead = () => activeMode === "interactive" && !state.canvas && listeningPolicy === "responsive"
    && (!loop || loop.end - loop.start > interactiveAhead() + RESERVE_THRESHOLD + PACKET_SECONDS)
    && !activating && !commitBridge && !pendingAdoption && !mixPending()
    && state.buildStatus === "ready" && (changingLength() || (!preparingCandidate && state.revision === activeRevision));
  // During a coalesced trim let playback reach the native cursor. Reading
  // beyond the scheduled lead would force a seek just to apply the mix.
  const readFullPackets = () => interactiveCanvas() ? !mixPending()
    : advanced && canReadAhead() && audioContext.currentTime >= readAheadAt;
  const minimumMaintenance = () => activeMode === "offline" ? OFFLINE_CHUNK_SECONDS
    : listeningPolicy === "stable" && !loopRange() ? interactiveAhead() / (MAX_SCHEDULED_SOURCES - 1) : .02;
  let audioContext;
  let sourceGeneration = 0;
  let transportEpoch = 0;
  let playing = false;
  let advanced = false;
  let readAheadAt = 0;
  let pressureUntil = 0;
  let canvasPacketCost = 0;
  let canvasSeekCost = 0;
  let responsiveCanvasCost = 0;
  let canvasOpenCost = 0;
  let extraBuffer = 0;
  let slowPackets = 0;
  let healthyPackets = 0;
  let fallingBehind = false;
  function resetDelivery() {
    pressureUntil = extraBuffer = slowPackets = healthyPackets = 0;
    fallingBehind = false;
  }
  // Measure the whole round trip including download and decode. One slow
  // packet earns discardable PCM only. Repeated misses increase committed
  // lead. Require several healthy packets before reducing it again.
  function observeDelivery(ratio) {
    // Carry a recent high estimate across rapid edits. A new take may not
    // have delivered a full adjacent packet when the next gesture arrives.
    if (interactiveCanvas()) canvasPacketCost = Math.max(.9 * canvasPacketCost, Math.min(1,ratio));
    if (ratio >= .75) pressureUntil = audioContext.currentTime + 1;
    if (ratio > 1) {
      healthyPackets = 0;
      slowPackets++;
      if (slowPackets >= 2) extraBuffer = Math.max(extraBuffer, slowPackets >= 3 ? .2 : .1);
      if (slowPackets >= 4) fallingBehind = true;
    } else {
      slowPackets = 0;
      if (++healthyPackets >= 5) {
        healthyPackets = 0;
        fallingBehind = false;
        extraBuffer = Math.max(0, extraBuffer - .1);
      }
    }
  }
  let playhead = 0;
  let pending;
  let activating = false;
  let preparingCandidate = false;
  let pendingAdoption;
  let failedCandidateRevision;
  let liveLimit;
  let renderedRevision;
  // Only an explicit engine admission refusal can offer offline recovery.
  // A busy server, invalid score or lost acknowledgement needs its own retry.
  function recordLiveLimit(error, revision) {
    if (revision !== state.revision || state.buildStatus !== "ready") return false;
    if (error.code !== "UNSUPPORTED_DEV_SESSION"
        && !(error.code === "RESOURCE_LIMIT" && ["session-state-limit",
          "session-output-limit", "prepared-plan-limit"].includes(error.details?.reason))) return false;
    liveLimit = {revision, message:error.message};
    return true;
  }
  let revisionCommit = false;
  let mixCommit = false;
  let adoptedMix;
  let unconfirmedMix = false;
  let nativeCursor = null;
  let unconfirmedCandidate;
  let deferredTransport;
  let commitBridge;
  let seekingEpoch = null;
  let auditionStart = 0;
  const currentTakes = new Map();
  const targetKey = (revision, mode) => `${revision}\u0000${mode}`;
  const excerpts = [];
  // A decoded or compacted excerpt is immutable. Keep only the most recent
  // 200-bin projection per entry, without retaining an evicted audio owner.
  const peakViews = new WeakMap();
  const scheduled = [];
  const retiring = [];
  let transitionPending = false;
  let fillingGeneration = -1;
  const playbackDurations = new Map();
  const highWater = { decodedExcerpts: 0, decodedBytes: 0, scheduledSources: 0, pendingDemands: 0, playbackDurations: 0 };

  class SupersededError extends Error {}
  const titleMode = (mode) => mode === "interactive" ? "Live" : "Rendered audio";
  const identityMatches = (entry, revision, mode) => entry.revision === revision && entry.playbackMode === mode;
  const formatTime = (seconds) => {
    const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    const minutes = Math.floor(safe / 60);
    const remainder = safe - minutes * 60;
    return `${String(minutes).padStart(2, "0")}:${remainder.toFixed(3).padStart(6, "0")}`;
  };
  const setStatus = (kind, label, detail) => {
    status = { kind, label, detail };
    publish();
  };
  function publish() {
    if (closed) return;
    const audible = playing && audioContext ? scheduled.find(item => item.contextStart <= audioContext.currentTime && item.contextEnd > audioContext.currentTime) : undefined;
    const next = { status, playing, position: currentTime(), duration: activeDuration,
      revision: audible?.entry.revision ?? activeRevision ?? null, requestedRevision: state?.revision ?? null,
      projectPath: state?.projectPath ?? '', buildStatus: state?.buildStatus ?? 'building',
      mode: activeMode, requestedMode, listeningPolicy, loop, ready: !!state,
      liveBufferSeconds: activeMode === "interactive" ? interactiveAhead() : undefined,
      processingLeadSeconds: activeMode === "interactive" ? processingLead() : undefined,
      liveOverload: playing && activeMode === "interactive" && fallingBehind && state?.revision === activeRevision,
      liveLimit: state?.buildStatus === "ready" && liveLimit?.revision === state.revision ? liveLimit?.message : undefined,
      sampleRate: state?.sampleRate ?? 48000, clientId, transportEpoch,
      takeId: audible?.entry.takeId ?? currentTakes.get(targetKey(activeRevision, activeMode)) ?? null };
    const key = JSON.stringify(next);
    if (key === snapshotKey) return;
    snapshotKey = key;
    snapshot = Object.freeze(next);
    for (const listener of listeners) listener();
  }
  const errorMessage = async (response) => {
    try { return (await response.json()).error?.message || `HTTP ${response.status}`; }
    catch { return `HTTP ${response.status}`; }
  };
  const requestJson = async (url, options = {}) => {
    let response;
    try {
      response = await fetch(basePath + url, { credentials: "same-origin", ...options });
    } catch (error) {
      if (error?.name === "AbortError") throw new SupersededError("dev request was superseded");
      throw error;
    }
    if (!response.ok) {
      let failure;try { failure = await response.json(); } catch {}
      throw Object.assign(new Error(failure?.error?.message || `HTTP ${response.status}`),
        {code:failure?.error?.code, details:failure?.error?.details});
    }
    const result = await response.json();
    if (result.ok === false) {
      if (result.error?.code === "CANCELLED" || result.error?.code === "UNKNOWN_REVISION" || result.error?.code === "STALE_REVISION") {
        throw new SupersededError(result.error.message);
      }
      throw Object.assign(new Error(result.error?.message || "dev request failed"),
        {code:result.error?.code, details:result.error?.details});
    }
    return result;
  };
  const audibleAt = contextNow => scheduled.find((entry) => contextNow >= entry.contextStart - 1e-9
      && contextNow < entry.contextEnd - 1e-9);
  const projectTime = (active, contextNow) => {
    const contextDuration = active.contextEnd - active.contextStart;
    const projectDuration = active.projectEnd - active.projectStart;
    const progress = active.loopPeriod ? ((contextNow - active.contextStart) % active.loopPeriod) / active.loopPeriod : contextDuration > 0 ? (contextNow - active.contextStart) / contextDuration : 1;
    return active.projectStart + progress * projectDuration;
  };
  const currentTime = () => {
    if (!playing || !audioContext || scheduled.length === 0) return playhead;
    const contextNow = audioContext.currentTime;
    const active = audibleAt(contextNow);
    if (active) return Math.min(activeDuration, projectTime(active, contextNow));
    const first = scheduled[0];
    if (first && contextNow < first.contextStart) return first.projectStart;
    return scheduled[scheduled.length - 1]?.projectEnd ?? playhead;
  };
  // Meter packets follow the same immutable ownership as decoded audio. A
  // missing or malformed optional projection must never interrupt playback.
  function meterPackets({channelPeaks, startFrame, endFrame, sampleRate, playbackMode}) {
    if (playbackMode !== "interactive" || !Array.isArray(channelPeaks) || channelPeaks.length > 256) return [];
    const step = sampleRate / 50;
    const first = Math.floor(startFrame / step);
    const count = Math.ceil(endFrame / step) - first;
    if (count > 6) return [];
    const rows = new Map();
    for (const row of channelPeaks) {
      if (!Array.isArray(row) || row.length !== 3) return [];
      const [kind, id, db] = row;
      if (!["pattern", "bus", "clip", "graph"].includes(kind)
        || typeof id !== "string" || !id.length || id.length > 128
        || !Array.isArray(db) || db.length !== count
        || db.some(value => !Number.isInteger(value) || value < -60 || value > 771)) return [];
      const key = JSON.stringify([kind, id]);
      if (rows.has(key)) return [];
      rows.set(key, db);
    }
    return [{start:startFrame / sampleRate, end:endFrame / sampleRate, first, rows}];
  }
  function channelLevels() {
    if (!playing || !audioContext || audioContext.state !== "running") return null;
    const now = audioContext.currentTime;
    const active = audibleAt(now);
    if (!active) return null;
    const {revision, takeId, meters} = active.entry;
    const position = projectTime(active, now);
    const packet = meters.find(item => position >= item.start - 1e-9 && position < item.end - 1e-9);
    if (!packet) return null;
    const index = Math.floor(position * 50 + 1e-9) - packet.first;
    return {revision, takeId, db: key => packet.rows.get(key)?.[index] ?? -60};
  }
  const loopRange = () => loop;
  const updateClock = () => {
    if (!state) return;
    publish();
    if (playing) void maintainPlayback();
  };
  const publishDebug = () => {
    publish();
    const usage = {
      decodedExcerpts: excerpts.length,
      decodedBytes: excerpts.reduce((sum, entry) => sum + entry.decodedBytes, 0),
      scheduledSources: scheduled.length + retiring.length,
      pendingDemands: pending ? 1 : 0,
      playbackDurations: playbackDurations.size,
    };
    for (const key of Object.keys(usage)) highWater[key] = Math.max(highWater[key], usage[key]);
    window.__audioCodePlaybackDebug = Object.freeze({
      clientId,
      caps: Object.freeze({
        decodedExcerpts: MAX_DECODED_EXCERPTS,
        decodedBytes: MAX_DECODED_BYTES,
        scheduledSources: MAX_SCHEDULED_SOURCES,
        pendingDemands: 1,
        playbackDurations: MAX_PLAYBACK_DURATIONS,
        aheadSeconds: scheduledLead(),
      }),
      usage: Object.freeze(usage),
      highWater: Object.freeze({ ...highWater }),
    });
  };
  const containing = (position, revision = activeRevision, mode = activeMode) => excerpts.find((entry) =>
    identityMatches(entry, revision, mode) && (mode !== "interactive" || entry.takeId ===
      (commitBridge?.mix && revision === commitBridge.revision && position < commitBridge.end - 1e-9
        ? commitBridge.takeId : currentTakes.get(targetKey(revision, mode)))) && position >= entry.start - 1e-9 && position < entry.end - 1e-9);
  const enforceDecodedBounds = (entryLimit = MAX_DECODED_EXCERPTS) => {
    const protectedEntries = new Set([...scheduled, ...retiring].map((entry) => entry.entry));
    if (pendingAdoption) protectedEntries.add(pendingAdoption.entry);
    if (commitBridge) for (const entry of excerpts) {
      if (entry.revision === commitBridge.revision && entry.takeId === commitBridge.takeId
        && entry.end > commitBridge.start && entry.start < commitBridge.end) protectedEntries.add(entry);
    }
    let bytes = excerpts.reduce((sum, entry) => sum + entry.decodedBytes, 0);
    while (excerpts.length > entryLimit || bytes > MAX_DECODED_BYTES) {
      const index = excerpts.findIndex((entry) => !protectedEntries.has(entry));
      if (index < 0) break;
      const [removed] = excerpts.splice(index, 1);
      bytes -= removed.decodedBytes;
    }
  };
  // Repeated loops can span more than 32 short advances while using only a
  // few MiB of PCM. Pack completed contiguous decodes from the active take
  // into one immutable buffer before eviction. Already scheduled sources,
  // revision bridges and native command boundaries retain their own entries.
  function compactLoopEntries() {
    if (!loop || activeMode !== "interactive" || activating || commitBridge || pendingAdoption
      || excerpts.length < MAX_DECODED_EXCERPTS - 1 || !audioContext?.createBuffer) return;
    const protectedEntries = new Set([...scheduled, ...retiring].map(item => item.entry));
    const take = currentTakes.get(targetKey(activeRevision, activeMode));
    // Once a seek changes the take, its old loop cannot be replayed. Keeping
    // unreachable fragments forces the new loop into tiny groups and evicts
    // its beginning before the first traversal can finish.
    for (let i = excerpts.length - 1; i >= 0; i--) {
      const entry = excerpts[i];
      if (!protectedEntries.has(entry) && identityMatches(entry, activeRevision, activeMode)
        && entry.takeId !== take) excerpts.splice(i, 1);
    }
    if (excerpts.length < MAX_DECODED_EXCERPTS - 1) return;
    enforceDecodedBounds(MAX_DECODED_EXCERPTS - 1);
    if (excerpts.length >= MAX_DECODED_EXCERPTS) return;
    let group = [], frames = 0;
    for (const entry of excerpts) {
      const eligible = !entry.packed && !protectedEntries.has(entry) && entry.takeId === take
        && entry.buffer.numberOfChannels === 2 && entry.buffer.sampleRate === state.sampleRate
        && entry.buffer.length === Math.round((entry.end - entry.start) * state.sampleRate)
        && identityMatches(entry, activeRevision, activeMode)
        && entry.end > loop.start && entry.start < loop.end;
      if (!eligible || (group.length && group.at(-1).end !== entry.start)) {
        if (group.length >= 8) break;
        group = []; frames = 0;
      }
      if (!eligible) continue;
      group.push(entry);
      frames += entry.buffer.length;
      if (group.length >= 20) break;
    }
    if (group.length < 8) return;
    const first = group[0], channels = first.buffer.numberOfChannels, rate = first.buffer.sampleRate;
    const bytes = frames * channels * 4;
    if (bytes + excerpts.reduce((sum, e) => sum + e.decodedBytes, 0) > MAX_DECODED_BYTES) return;
    const buffer = audioContext.createBuffer(channels, frames, rate);
    let offset = 0;
    for (const entry of group) {
      for (let channel = 0; channel < channels; channel++) {
        buffer.copyToChannel(entry.buffer.getChannelData(channel), channel, offset);
      }
      offset += entry.buffer.length;
    }
    const index = excerpts.indexOf(first);
    const meters = group.flatMap(entry => entry.meters);
    excerpts.splice(index, group.length, {...first, end: group.at(-1).end, decodedBytes: bytes, buffer, meters, packed: true});
  }

  const cancelPending = () => {
    const obsolete = pending;
    pending = undefined;
    obsolete?.controller.abort();
    publishDebug();
  };

  // An idle read can already have advanced the native cursor even if the
  // response never reached us. Invalidate the epoch and re-establish that
  // cursor explicitly before applying a live change.
  function discardReserve() {
    if (!pending?.reserve) return;
    ++transportEpoch;
    nativeCursor = null;
    cancelPending();
  }

  async function demand(position, revision = activeRevision, mode = activeMode, requestedEpoch, forceInitialization = false, applyGeneration, applicationFrame, maintenanceEnd, onApplied) {
    if (closed) throw new SupersededError("session closed");
    const profile = state.playbackProfiles[mode];
    const resident = containing(position, revision, mode);
    if (resident && !forceInitialization && applyGeneration === undefined) return resident;
    const epoch = requestedEpoch ?? ++transportEpoch;
    if (pending && pending.epoch === epoch && identityMatches(pending, revision, mode)
      && position >= pending.start && position < pending.end) {
      pending.reserve = false;
      return pending.promise;
    }
    cancelPending();
    const durationKey = targetKey(revision, mode);
    const revisionState = revision === state.revision ? state : undefined;
    const duration = playbackDurations.get(durationKey)?.duration ?? revisionState?.durationSeconds ?? activeDuration;
    const start = Math.max(0, Math.min(position, duration - (1 / state.sampleRate)));
    const passageEnd = mode === "offline" && loop && start >= loop.start && start < loop.end ? loop.end : duration;
    const end = Math.min(duration, passageEnd, start + (mode === "interactive" ? (start === 0 ? 0.075 : PACKET_SECONDS) : OFFLINE_CHUNK_SECONDS), maintenanceEnd ?? Infinity);
    const measuring = mode === "interactive" && !forceInitialization && applyGeneration === undefined && playing && !activating
      && nativeCursor?.revision === revision && nativeCursor.frame === Math.round(start * state.sampleRate)
      && end - start >= .075 - 1e-9;
    const requestedAt = measuring ? audioContext.currentTime : undefined;
    if (!playing || scheduled.length === 0) {
      setStatus("busy", "Rendering", `Preparing ${revision} · ${titleMode(mode)} at ${formatTime(start)}…`);
    }
    const controller = new AbortController();
    const promise = (async () => {
      const result = await requestJson("/api/excerpts", {
        method: "POST",
        signal: controller.signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          startSeconds: start,
          endSeconds: end,
          requestId: crypto.randomUUID(),
          clientId,
          revision,
          transportEpoch: epoch,
          playbackMode: mode,
          playbackProfile: profile,
          ...(applyGeneration === undefined ? {} : {applyGeneration, applicationFrame,
            ...(playing && revisionState?.canvas && listeningPolicy === "responsive" ? {responsiveCanvas:true} : {})}),
        }),
      });
      if (result.revision !== revision || result.transportEpoch !== epoch || epoch !== transportEpoch
        || result.excerpt?.revision !== revision) throw new SupersededError("stale excerpt response");
      if (result.excerpt.playbackMode !== mode || result.excerpt.playbackProfile !== profile) {
        throw new Error("Audio excerpt does not match the requested playback profile");
      }
      if (applyGeneration !== undefined && (result.revisionApplication?.generation !== applyGeneration
        || result.revisionApplication.applicationFrame !== result.excerpt.startFrame
        || result.revisionApplication.session?.takeId !== result.excerpt.takeId)) {
        throw new Error("Interactive revision lacks its actual application boundary");
      }
      if (mode === "offline" && (result.excerpt.backend !== "offline-render" || result.excerpt.takeId != null)) {
        throw new Error("Expected an offline master render");
      }
      if (mode === "interactive" && (result.excerpt.backend !== "native-session"
        || result.excerpt.transportPolicy !== INTERACTIVE_POLICY || !/^sha256:[0-9a-f]{64}$/.test(result.excerpt.takeId))) {
        throw new Error("Interactive response lacks its transport policy and take identity");
      }
      if(mode === "interactive") {
        nativeCursor = {revision, frame:result.excerpt.endFrame, takeId:result.excerpt.takeId};
        if (liveLimit?.revision === revision) liveLimit = undefined;
      }
      if (applyGeneration !== undefined) onApplied?.(result.excerpt);
      const payload = result.excerpt;
      if (!Number.isSafeInteger(payload.startFrame) || !Number.isSafeInteger(payload.endFrame)
        || payload.startFrame < 0 || payload.endFrame <= payload.startFrame
        || (payload.routeLatencyFrames !== undefined && (!Number.isSafeInteger(payload.routeLatencyFrames) || payload.routeLatencyFrames < 0))
        || ![44100, 48000, 96000].includes(payload.sampleRate) || payload.channels !== 2
        || !Number.isSafeInteger(payload.playbackDurationFrames) || payload.playbackDurationFrames < payload.endFrame
        || payload.endFrame - payload.startFrame > OFFLINE_CHUNK_SECONDS * payload.sampleRate
        || typeof payload.url !== 'string' || !/^\/(?:api\/audio|audio)\/[A-Za-z0-9_-]+$/.test(payload.url)) {
        throw new Error('Invalid audio excerpt metadata');
      }
      if (closed) throw new SupersededError('session closed');
      const audioResponse = await fetch(basePath + result.excerpt.url, { credentials: "same-origin", signal: controller.signal });
      if (!audioResponse.ok) throw new Error(await errorMessage(audioResponse));
      const bytes = await audioResponse.arrayBuffer();
      if (epoch !== transportEpoch) throw new SupersededError("stale artifact response");
      compactLoopEntries();
      const buffer = await audioContext.decodeAudioData(bytes);
      if (epoch !== transportEpoch) throw new SupersededError("stale decode response");
      if (measuring && playing && activeRevision === revision) {
        const seconds = (payload.endFrame - payload.startFrame) / payload.sampleRate;
        observeDelivery((audioContext.currentTime - requestedAt) / seconds);
      }
      const decodedFrames = Number.isSafeInteger(buffer.length)
        ? buffer.length
        : result.excerpt.endFrame - result.excerpt.startFrame;
      const decodedChannels = Number.isSafeInteger(buffer.numberOfChannels)
        ? buffer.numberOfChannels
        : result.excerpt.channels;
      const entry = {
        revision,
        revisionApplication: result.revisionApplication ?? null,
        playbackMode: mode,
        takeId: result.excerpt.takeId ?? null,
        start: result.excerpt.startFrame / result.excerpt.sampleRate,
        end: result.excerpt.endFrame / result.excerpt.sampleRate,
        duration: result.excerpt.playbackDurationFrames / result.excerpt.sampleRate,
        decodedBytes: decodedFrames * decodedChannels * 4,
        meters: meterPackets(payload),
        buffer,
      };
      playbackDurations.delete(durationKey);
      playbackDurations.set(durationKey, {duration: entry.duration,
        processingLead: (payload.routeLatencyFrames ?? 0) / payload.sampleRate});
      while (playbackDurations.size > MAX_PLAYBACK_DURATIONS) playbackDurations.delete(playbackDurations.keys().next().value);
      if (mode === "interactive") currentTakes.set(durationKey, entry.takeId);
      // The application receipt already contains the new owner's acknowledged
      // mix. Reuse it for the first read after adoption, including any notices
      // carried over by the listener. Subsequent refreshes still hit the server.
      if (applyGeneration !== undefined) {
        const session = result.revisionApplication.session;
        adoptedMix = session.mixState && result.removedMixTargets ? {
          ok:true, revision, projectHash:session.projectHash, takeId:session.takeId,
          mixState:session.mixState, removedMixTargets:result.removedMixTargets, applied:null,
        } : undefined;
      }
      while (currentTakes.size > MAX_PLAYBACK_DURATIONS) currentTakes.delete(currentTakes.keys().next().value);
      // Retention follows decode arrival, not score position. Sorting here
      // makes a freshly decoded backward seek the first eviction candidate
      // before seek() can schedule it, repeating native initialization/DSP.
      excerpts.push(entry);
      enforceDecodedBounds();
      publishDebug();
      return entry;
    })().finally(() => {
      if (pending?.promise === promise) {
        pending = undefined;
        publishDebug();
      }
    });
    pending = { revision, playbackMode: mode, epoch, start, end, promise, controller, adjacent:measuring && !loop && !interactiveCanvas() && readFullPackets() };
    publishDebug();
    return promise;
  }

  function applyActiveDuration(duration) {
    activeDuration = duration;
    playhead = Math.min(playhead, activeDuration);
    if (loop && (loop.end > activeDuration || loop.start >= activeDuration)) loop = null;
    publish();
  }

  function adoptTarget(next, mode, duration = next.durationSeconds) {
    const previousTime = currentTime();
    if (next.revision !== activeRevision || mode !== activeMode) resetDelivery();
    activeRevision = next.revision;
    activeSourceDuration = next.durationSeconds;
    activeMode = mode;
    playhead = previousTime;
    applyActiveDuration(duration);
    updateClock();
  }

  function applicationBoundary(queuedEnd, duration, responsiveCanvas = false) {
    if (mixCommit && nativeCursor?.revision === activeRevision
        && nativeCursor.takeId === currentTakes.get(targetKey(activeRevision, activeMode))
        && nativeCursor.frame === Math.round(queuedEnd * state.sampleRate)) return queuedEnd;
    const resident = containing(queuedEnd);
    // Completing a partial packet must never commit the discardable margin
    // to the old owner. Use the same explicit rebase as a cached replay.
    const tail = scheduled.at(-1);
    if (resident && !resident.packed && !interactiveCanvas()) {
      if (listeningPolicy === "stable" || !tail ||
          tail.contextEnd + resident.end - queuedEnd <= audioContext.currentTime + interactiveAhead() + 1e-9) return resident.end;
      if (!loop) {
        const remaining = Math.max(0, audioContext.currentTime + interactiveAhead() - tail.contextEnd);
        return queuedEnd + Math.floor(remaining * state.sampleRate) / state.sampleRate;
      }
    }
    return replacementBoundary(queuedEnd, duration, responsiveCanvas);
  }

  // Keep the full safety margin while the renderer works. Target an earlier
  // boundary only on a linear run of same-rate audio, away from loop edges.
  function canSlideBoundary(queuedEnd, duration) {
    const loop = loopRange();
    return interactiveCanvas() && playing && scheduled.length > 0
        && (!loop || (queuedEnd < loop.end - .003 && currentTime() >= loop.start + .003))
        && !retiring.length && duration > queuedEnd && state.sampleRate === audioContext.sampleRate
        && !scheduled.some((item,index) => item.loopPeriod || item.entry.revision !== activeRevision
          || (index && Math.abs(scheduled[index-1].projectEnd - item.projectStart) > 1e-9)
          || item.entry.takeId !== scheduled.at(-1).entry.takeId);
  }

  function replacementBoundary(queuedEnd, duration, responsiveCanvas) {
    if (!canSlideBoundary(queuedEnd, duration)) return queuedEnd;
    // Responsive can aim closer to the playhead. The old queue stays intact
    // until decode, and queueReplacement advances the cut on late delivery.
    const lead = Math.max(responsiveCanvas ? .018 : listeningPolicy === "stable" ? .065 : .032, seekLead(responsiveCanvas));
    const target = Math.ceil((currentTime() + lead) * state.sampleRate) / state.sampleRate;
    return queuedEnd - target > .01 ? target : queuedEnd;
  }

  function queueReplacement(candidate, entry, oldBoundary, mixRebased = false) {
    pendingAdoption = {candidate, entry, oldBoundary, mixRebased};
    // The requested time can be the sum of two spans. Compare the native
    // frames acknowledged by the engine, just as we do for the mix receipt.
    const sameFrame = Math.round(entry.start * state.sampleRate) === Math.round(oldBoundary * state.sampleRate);
    // The last bridge can already have played out and been retired while
    // the replacement was decoding. Preserve its consumed project frames
    // even when there is no remaining Web Audio source to shorten.
    if (sameFrame && (interactiveCanvas() || (commitBridge?.extended && !loop))) {
      pruneScheduled();
      if (!scheduled.length && playhead > oldBoundary) {
        pendingAdoption = {candidate, entry, oldBoundary:playhead, start:playhead, mixRebased:true};
        return;
      }
    }
    const tail = scheduled.at(-1);
    if (!tail || (!interactiveCanvas() && !commitBridge?.extended) || deferredTransport
        || oldBoundary >= tail.projectEnd - 1e-9 || !sameFrame) return;
    // Nothing is stopped until the replacement has been validated and decoded.
    // If playback has passed our target, skip the SAME frames of new audio.
    const start = Math.min(tail.projectEnd, Math.max(entry.start,
      Math.ceil((currentTime() + .012) * state.sampleRate) / state.sampleRate));
    const index = scheduled.findIndex(item => item.projectEnd >= start - 1e-9);
    if (index < 0) return;
    const last = scheduled[index];
    // Avoid creating a tiny last fragment with no space for an edge fade.
    const cut = Math.min(last.projectEnd, Math.max(start, last.projectStart + .006));
    if (cut >= entry.end - .01) {
      // A stalled tab can outlive the entire replacement excerpt. Preserve
      // the old queue and refill from its end rather than replaying the past.
      pendingAdoption = {candidate, entry, oldBoundary:tail.projectEnd, start:tail.projectEnd, mixRebased:true};
      return;
    }
    pendingAdoption = {candidate, entry, oldBoundary:cut, start:cut, mixRebased:true};
    for (const item of scheduled.splice(index + 1)) {
      item.source.onended = null;
      item.source.stop();
    }
    if (last.projectEnd > cut + 1e-9) {
      last.contextEnd -= last.projectEnd - cut;
      last.projectEnd = cut;
      last.source.stop(last.contextEnd);
    }
    // This source may have had a neighbour and its safety fade retracted.
    last.gain.gain.cancelScheduledValues(last.contextEnd - .003);
    last.safetyFade = undefined;
  }

  async function changeMix(action, expectedGeneration, adjustments) {
    if(closed || !state || state.buildStatus !== "ready" || activeRevision !== state.revision
      || activeMode !== "interactive" || requestedMode !== "interactive") throw new Error("Interactive mix requires the current ready project");
    const receipt = adoptedMix;
    adoptedMix = undefined;
    if (action === "state" && receipt && !unconfirmedMix && receipt.revision === activeRevision
        && receipt.takeId === currentTakes.get(targetKey(activeRevision, activeMode))
        && receipt.takeId === nativeCursor?.takeId && receipt.projectHash === state.projectHash) {
      return validateMix(receipt, {revision:activeRevision, projectHash:state.projectHash});
    }
    if(activating || preparingCandidate || revisionCommit || pendingAdoption || mixCommit || seekingEpoch !== null) throw new Error("Transport change is still pending");
    const candidate=state;
    let accepted;
    let dispatched=false;
    mixCommit=true;activating=true;revisionCommit=true;
    try {
      if(action === "apply") discardReserve();
      if(pending) await pending.promise;
      if(closed || state.revision!==candidate.revision) throw new SupersededError("mix project was replaced");
      let boundary=null,rebased=false;
      if(action === "apply" && playing && audioContext){
        const queuedEnd=scheduled.at(-1)?.projectEnd ?? currentTime();
        boundary=Math.min(applicationBoundary(queuedEnd,activeDuration),loopRange()?.end ?? activeDuration);
        commitBridge={mix:true,revision:activeRevision,takeId:currentTakes.get(targetKey(activeRevision,activeMode)),start:currentTime(),end:boundary};
        const frame=Math.round(boundary*state.sampleRate);
        // Cached replay can be behind the native owner. Rebase under the OLD
        // mix before accepting a new mix; queued PCM remains the audible bridge.
        if(frame>0 && (nativeCursor?.revision!==activeRevision || nativeCursor.frame!==frame)){
          rebased=true;
          await demand(Math.max(0,boundary-.02),activeRevision,"interactive",++transportEpoch,true,undefined,undefined,boundary);
        }
      }
      dispatched=true;
      const reply=await requestJson("/api/mix",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({clientId,action,revision:candidate.revision,projectHash:candidate.projectHash,
          ...(action==='apply'?{expectedGeneration,adjustments}:{replaceUnplayedOwner:!audioContext})})});
      accepted=validateMix(reply,{revision:candidate.revision,projectHash:candidate.projectHash,...(action==='apply'?{generation:expectedGeneration+1,adjustments}:{})});
      // A newer authored snapshot may arrive while this valid reply is in flight.
      // Finish the accepted mix on its still-active native owner; latest-source
      // adoption follows the take boundary and carries the acknowledged mix.
      if(closed || activeRevision!==candidate.revision) throw new SupersededError("mix project was replaced");
      if(action==='apply' && accepted.mixState.generation!==expectedGeneration+1)throw new Error("Mix generation did not advance exactly once");
      if(boundary!==null && accepted.applied?.applicationFrame!==Math.round(boundary*state.sampleRate))throw new Error("Mix was applied at a different audio boundary");
      const key=targetKey(activeRevision,activeMode);
      if(action==='apply' && (!accepted.applied || accepted.takeId===currentTakes.get(key)
        ||accepted.applied.transitionFrames!==((accepted.applied.applicationFrame===0&&accepted.applied.processingFrame===0)?0:Math.ceil(state.sampleRate*3/1000))))throw new Error("Invalid mix transition acknowledgement");
      unconfirmedMix=false;
      const changed=currentTakes.get(key)!==accepted.takeId;
      currentTakes.set(key,accepted.takeId);
      if(changed && playing && audioContext){
        const oldBoundary=boundary??(scheduled.at(-1)?.projectEnd??currentTime());
        if(!commitBridge)commitBridge={mix:true,revision:activeRevision,takeId:scheduled.at(-1)?.entry.takeId,start:currentTime(),end:oldBoundary};
        const destination=loopRange() && oldBoundary>=loopRange().end-1e-9?loopRange().start:oldBoundary;
        if(destination<activeDuration){
          const entry=await demand(destination,activeRevision,"interactive",++transportEpoch,true);
          queueReplacement(candidate,entry,oldBoundary,rebased);
        }
      }
      publish();return accepted;
    } catch(error) {
      // The next preview may arrive while we drain a previous audio request.
      // Neither a superseded wait nor a refused read changed native ownership.
      if(!dispatched && error instanceof SupersededError)throw error;
      if(action==='state'&&!accepted&&error?.code==='STALE_MIX')throw error;
      if(action==='state'&&!accepted&&recordLiveLimit(error,candidate.revision)){
        setStatus("error","Live playback unavailable",error.message);
        throw error;
      }
      // A missing/invalid reply may hide a committed native change. Do not
      // request or replay audio until an authenticated state query confirms it.
      unconfirmedMix=true;
      deferredTransport={type:"pause"};
      setStatus("error","Mix needs confirmation",error.message);
      throw error;
    } finally {
      mixCommit=false;activating=false;revisionCommit=false;
      if(!pendingAdoption)commitBridge=undefined;
      resumeTransport();
      if (!closed) setTimeout(() => void maybeActivateLatest(), 0);
    }
  }

  function resumeTransport() {
    const intent = deferredTransport;
    deferredTransport = undefined;
    if (closed) return;
    if (intent) {
      adoptPendingCandidate();
      if (intent.type === "seek") void seek(intent.position, intent.replay);
      else if (intent.type === "pause") pause();
      else if (intent.type === "play") void play();
    } else if (playing) maintainPlayback();
  }

  // Warmup plus the first packet renders 132 ms for Responsive Canvas
  // and 350 ms for ordinary seeks. Keep the two measurements separate. For quick
  // replacements we can aim at the expected decode time, keeping the old
  // queue intact until then. Slower workers still need a buffered handoff.
  const seekLead = responsiveCanvas => responsiveCanvas
    ? Math.max(responsiveCanvasCost, .132 * canvasPacketCost)
    : Math.max(canvasSeekCost, .35 * canvasPacketCost);
  // A slow adjacent packet alone must not trigger half a second of old
  // audio for a 32 ms reset. Use the actual cost of recent handoffs.
  const bufferedSeekLead = responsiveCanvas => responsiveCanvas
    ? Math.min(STABLE + PACKET_SECONDS, seekLead(true) + .03)
    : Math.min(STABLE + PACKET_SECONDS, Math.max(seekLead(false) + .05,
        canvasPacketCost >= .5 ? PACKET_SECONDS + .45 * canvasPacketCost : 0));
  // Learn the additional open cost separately. Keep the conservative
  // budget on a first open or when adjacent reads are already expensive.
  const reopenLead = () => Math.min(STABLE + 3 * PACKET_SECONDS,
    !canvasOpenCost || canvasPacketCost >= .5 ? STABLE + .5 * canvasPacketCost
      : Math.max(canvasOpenCost + .085, RESPONSIVE + .45 * canvasPacketCost));
  let lastEditReopened = false;
  async function coverInitialization(candidate, lead, buffered, responsiveCanvas) {
    const epoch = transportEpoch;
    const end = loop?.end ?? activeDuration;
    // Bound the wait even if audio is consumed as fast as it arrives.
    const limit = responsiveCanvas ? Math.ceil(lead / PACKET_SECONDS) : buffered ? 7 : 2;
    for (let count = 0; count < limit; count++) {
      const tail = scheduled.at(-1);
      if (!playing || !tail || (loop && !buffered) || seekingEpoch !== null || !nativeCursor
          || nativeCursor.revision !== activeRevision || nativeCursor.takeId !== tail.entry.takeId) return;
      const cursor = nativeCursor.frame / state.sampleRate;
      if (cursor < tail.projectEnd - 1e-9 || cursor - currentTime() >= lead
          || cursor >= end - 1 / state.sampleRate || containing(cursor)) return;
      const started = audioContext.currentTime;
      const packet = await demand(cursor, activeRevision, activeMode, epoch, false, undefined, undefined, end);
      if (closed || epoch !== transportEpoch || state.revision !== candidate.revision || requestedMode !== "interactive") {
        throw new SupersededError("candidate was superseded");
      }
      bridgeFromCache(sourceGeneration);
      // Below realtime each additional read would delay the edit without
      // building any more coverage. Commit with the frames already here.
      if (buffered && audioContext.currentTime - started >= packet.end - packet.start) return;
    }
  }

  // Commit at the end of contiguous old PCM, never partway through a
  // reserve we might play past. Skipping the first replacement packet
  // would turn its adjacent read into another full native seek.
  function bufferedBoundary(queuedEnd, duration, lead) {
    const limit = Math.min(loop?.end ?? activeDuration, duration,
      Math.floor((currentTime() + lead) * state.sampleRate) / state.sampleRate);
    let end = queuedEnd;
    while (end < limit) {
      const entry = containing(end);
      if (!entry || entry.packed) break;
      end = Math.min(entry.end, limit);
    }
    return end;
  }

  async function prepareInteractiveCandidate(candidate) {
    preparingCandidate = true;
    let retry = false;
    let accepted;
    let reinitialize = false;
    try {
      const metadata = (action) => requestJson("/api/candidate", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({clientId, revision:candidate.revision, action}),
      });
      let reply = await metadata("prepare");
      let pollDelay = candidate.canvas ? 2 : 8;
      while (reply.status?.state === "preparing") {
        await new Promise(resolve => setTimeout(resolve, pollDelay));
        if (!candidate.canvas) pollDelay = Math.min(25, pollDelay * 2);
        if (closed || state.revision !== candidate.revision || requestedMode !== "interactive") throw new SupersededError("candidate was superseded");
        reply = await metadata("status");
      }
      if (closed || state.revision !== candidate.revision || requestedMode !== "interactive") throw new SupersededError("candidate was superseded");
      reinitialize = reply.status?.state === "reinitialize";
      if (!reinitialize && reply.status?.state !== "ready") {
        const failure = reply.status?.error;
        throw Object.assign(new Error(failure?.message ?? "Candidate preparation failed"),
          {code:failure?.code, details:failure?.details});
      }
      // Take over the single demand, but keep scheduling any contiguous PCM
      // while the extra packets are arriving. Waiting for them all before
      // starting the bridge can exhaust a responsive queue.
      activating = true;
      const responsiveCanvas = interactiveCanvas() && listeningPolicy === "responsive" && reply.responsiveCanvas === true;
      const buffered = reinitialize || (interactiveCanvas() && seekLead(responsiveCanvas) > RESPONSIVE - .03);
      const lead = reinitialize ? reopenLead() : buffered ? bufferedSeekLead(responsiveCanvas) : .225;
      if (buffered && playing) {
        commitBridge = {revision:activeRevision, buffered, takeId:currentTakes.get(targetKey(activeRevision, activeMode)),
          start:currentTime(), end:Math.min(currentTime() + lead, loop?.end ?? activeDuration)};
        bridgeFromCache(sourceGeneration);
      }
      const nextLead = reply.status.candidate?.routeLatencyFrames / state.sampleRate;
      const initializing = buffered || (!loop && !interactiveCanvas() && listeningPolicy === "responsive"
        && (changingLength() || (nextLead > processingLead() && nextLead + PACKET_SECONDS > RESPONSIVE)));
      if (!initializing || !pending || pending.start - currentTime() >= lead) discardReserve();
      if (pending) await pending.promise;
      if (closed || state.revision !== candidate.revision || requestedMode !== "interactive") throw new SupersededError("candidate was superseded");
      // The pending packet may have consumed most of a short queue. Use
      // its decoded frames for safety without delaying a quick replacement
      // or crossing the loop end to request another packet.
      if (!buffered && playing && interactiveCanvas()
          && (scheduled.at(-1)?.contextEnd ?? 0) - audioContext.currentTime < seekLead(responsiveCanvas) + .03) {
        commitBridge = {revision:activeRevision, buffered:true, takeId:currentTakes.get(targetKey(activeRevision, activeMode)),
          start:currentTime(), end:Math.min(currentTime() + RESPONSIVE, loop?.end ?? activeDuration)};
        bridgeFromCache(sourceGeneration);
      }
      if (commitBridge?.buffered) bridgeFromCache(sourceGeneration);
      if (initializing) await coverInitialization(candidate, lead, buffered, responsiveCanvas);
      if (closed || state.revision !== candidate.revision || state.buildStatus !== "ready"
          || requestedMode !== "interactive") throw new SupersededError("candidate was superseded");
      revisionCommit = true;
      const queuedEnd = scheduled.at(-1)?.projectEnd ?? currentTime();
      const nextDuration = reply.status.candidate?.durationFrames / state.sampleRate || candidate.durationSeconds;
      const oldBoundary = playing ? Math.min(buffered ? bufferedBoundary(queuedEnd,nextDuration,lead) : applicationBoundary(queuedEnd,nextDuration,responsiveCanvas),
        loop?.end ?? activeDuration) : currentTime();
      const destination = Math.min(loop && oldBoundary >= loop.end - 1e-9 ? loop.start : oldBoundary,
        nextDuration - 1 / state.sampleRate);
      const applicationFrame = Math.max(0, Math.round(destination * state.sampleRate));
      const extend = !buffered && (initializing || nativeCursor?.frame !== applicationFrame)
        && oldBoundary + PACKET_SECONDS < nextDuration;
      // Only a linear, same-rate Canvas cut can slide past its target.
      // Allow enough old PCM for one adjacent catch-up read on a stall,
      // leaving at least 40 ms of that neighbour available at adoption.
      const sliding = extend && queuedEnd < oldBoundary + PACKET_SECONDS && canSlideBoundary(queuedEnd,nextDuration)
        && oldBoundary + 2 * PACKET_SECONDS < Math.min(nextDuration, loop?.end ?? activeDuration);
      commitBridge = {revision:activeRevision, buffered:buffered || sliding, takeId:currentTakes.get(targetKey(activeRevision, activeMode)),
        start:currentTime(), end:oldBoundary, extend, sliding};
      bridgeFromCache(sourceGeneration);
      const epoch = ++transportEpoch;
      const started = audioContext.currentTime;
      let entry = await demand(currentTime(), candidate.revision, "interactive", epoch, true, reply.generation, applicationFrame, undefined, excerpt => { accepted = excerpt; });
      if (epoch !== transportEpoch || requestedMode !== "interactive") throw new SupersededError("candidate transport was superseded");
      if (playing && interactiveCanvas()) {
        const cost = Math.min(audioContext.currentTime - started, STABLE + (reinitialize ? 3 : 1) * PACKET_SECONDS);
        if (reinitialize) canvasOpenCost = Math.max(cost, .8 * canvasOpenCost);
        else if (responsiveCanvas) responsiveCanvasCost = Math.max(cost, .75 * responsiveCanvasCost);
        else canvasSeekCost = Math.max(cost, .8 * canvasSeekCost);
      }
      lastEditReopened = reinitialize;
      unconfirmedMix=false;
      if (sliding && commitBridge.extended && !deferredTransport
          && currentTime() + .022 >= entry.end && (scheduled.at(-1)?.projectEnd ?? playhead) >= entry.end) {
        // The cut (12 ms ahead, with at least 10 ms left) has missed the
        // first packet. A read at its exact end avoids another full seek.
        entry = await demand(entry.end, candidate.revision, "interactive", epoch);
        if (epoch !== transportEpoch || requestedMode !== "interactive") throw new SupersededError("candidate transport was superseded");
        queueReplacement(candidate, entry, entry.start, true);
      } else if (playing) queueReplacement(candidate, entry, oldBoundary);
      else {
        adoptTarget(candidate, "interactive", entry.duration);
        setStatus("ready", "Paused", `${activeRevision} · Interactive ready at ${formatTime(currentTime())}`);
      }
      failedCandidateRevision = undefined;
    } catch (error) {
      if (!accepted && revisionCommit) {
        try {
          const receipt = await requestJson("/api/candidate", {
            method:"POST", headers:{"Content-Type":"application/json"},
            body:JSON.stringify({clientId, revision:candidate.revision, action:"status"}),
          });
          if (receipt.status?.state === "applied" && receipt.revision === candidate.revision) {
            const session = receipt.status.application.session;
            accepted = {takeId:session.takeId, sampleRate:session.sampleRate,
              playbackDurationFrames:session.durationFrames};
          }
        } catch (receiptError) {
          if (reinitialize && receiptError.code === "NATIVE_SESSION_NOT_READY") {
            // The old worker really retired and the replacement couldn't open.
            // Hold the clock and ensure retry/seek cannot replay cached old PCM.
            revisionCommit = false;
            deferredTransport = undefined;
            pause(false);
            currentTakes.delete(targetKey(activeRevision, activeMode));
            nativeCursor = null;
            recordLiveLimit(error, candidate.revision);
            adoptTarget(candidate, "interactive");
            setStatus("error", "Live playback paused", error.message);
            return;
          }
          // A missing receipt leaves ownership uncertain. Stop requests until
          // the user retries; claiming the old native plan would be incorrect.
          unconfirmedCandidate = {candidate, reinitialize};
          deferredTransport = {type:"pause"};
          setStatus("error", "Connection interrupted", "Revision application could not be confirmed; retry playback after reconnecting");
        }
      }
      if (accepted) {
        unconfirmedMix=false;
        // Native ownership has committed even if transfer/decode failed. Keep
        // the audible old queue until a bounded seek recovers the accepted plan.
        const destination = currentTime();
        currentTakes.set(targetKey(candidate.revision, "interactive"), accepted.takeId);
        adoptTarget(candidate, "interactive",
          accepted.playbackDurationFrames / accepted.sampleRate);
        deferredTransport ??= {type:"seek", position:destination, replay:false};
        failedCandidateRevision = undefined;
        setStatus("busy", "Recovering audio", `${candidate.revision} was applied; preparing its next playable buffer`);
      } else if (error instanceof SupersededError) retry = true;
      else if (!unconfirmedCandidate) {
        failedCandidateRevision = candidate.revision;
        recordLiveLimit(error,candidate.revision);
        setStatus("error", "Revision pending", `${error.message} · ${activeRevision} remains active`);
      }
    } finally {
      preparingCandidate = false;
      activating = false;
      revisionCommit = false;
      if (!pendingAdoption) commitBridge = undefined;
      resumeTransport();
      if (!closed && (retry || state.revision !== candidate.revision) && state.buildStatus === "ready") {
        setTimeout(() => void maybeActivateLatest(), 0);
      }
    }
  }

  function adoptPendingCandidate() {
    if (!pendingAdoption) return null;
    const {candidate, entry, mixRebased, start} = pendingAdoption;
    pendingAdoption = undefined;
    commitBridge = undefined;
    adoptTarget(candidate, "interactive", entry.duration);
    transitionPending = !!mixRebased || entry.revisionApplication?.classification === "initialize-group"
      || entry.revisionApplication?.retiredVoices > 0;
    // A slow handoff can use the final cached frame of a loop while the
    // replacement decodes. Resume on the other side of that boundary.
    const position = start ?? entry.start;
    return loop && position >= loop.end - 1e-9 ? loop.start : position;
  }

  async function maybeActivateLatest() {
    if (closed || activating || mixCommit || preparingCandidate || pendingAdoption || unconfirmedCandidate || !state || state.buildStatus !== "ready") return;
    const candidateMode = requestedMode;
    if (state.revision === activeRevision && candidateMode === activeMode) return;
    if (!audioContext) {
      adoptTarget(state, candidateMode);
      setStatus("ready", "Project ready", "Press Play to hear this take");
      return;
    }
    if (candidateMode === "interactive" && failedCandidateRevision === state.revision) return;
    if (candidateMode === "interactive" && activeMode === "interactive" && state.revision !== activeRevision
        && currentTakes.has(targetKey(activeRevision, activeMode))) {
      await prepareInteractiveCandidate(state);
      return;
    }
    activating = true;
    const candidate = state;
    let retry = false;
    try {
      // Reopening a retired live owner should preserve the held playhead
      // even when Canvas has selected the whole song as a loop.
      const location = () => candidateMode === "interactive" && activeMode === "interactive"
        ? currentTime() : loopRange()?.start ?? currentTime();
      let position = location();
      let epoch = ++transportEpoch;
      // Re-entering live playback needs a native owner even when this range
      // is still decoded. An offline listen releases the previous live owner.
      let entry = await demand(position, candidate.revision, candidateMode, epoch, candidateMode !== activeMode);
      if (state.revision !== candidate.revision || requestedMode !== candidateMode || epoch !== transportEpoch) {
        throw new SupersededError("candidate was superseded");
      }
      const now = location();
      if (playing && (now < entry.start || now >= entry.end)) {
        position = now;
        epoch = ++transportEpoch;
        entry = await demand(position, candidate.revision, candidateMode, epoch);
      }
      if (state.revision !== candidate.revision || requestedMode !== candidateMode || epoch !== transportEpoch) {
        throw new SupersededError("candidate was superseded");
      }
      const wasPlaying = playing;
      const activationTime = location();
      adoptTarget(candidate, candidateMode, entry.duration);
      setStatus("ready", "Playback active", `${candidate.revision} · ${titleMode(candidateMode)} replaced the previous audio`);
      if (wasPlaying) await schedule(Math.min(activationTime, activeDuration));
    } catch (error) {
      if (error instanceof SupersededError) retry = true;
      else if (candidate.revision === state.revision && requestedMode === candidateMode) {
        if (candidateMode === "interactive") {
          failedCandidateRevision = candidate.revision;
          recordLiveLimit(error,candidate.revision);
        } else if (renderedRevision === candidate.revision) {
          // A failed offline comparison must not strand the listener in a
          // pending mode or keep trying to render on every server event.
          requestedMode = activeMode;
          renderedRevision = activeMode === "offline" ? activeRevision : undefined;
          failedCandidateRevision = candidate.revision;
        }
        setStatus("error", "Playback change failed", `${error.message} · ${activeRevision} remains selected`);
      }
    } finally {
      activating = false;
      if (retry && state.buildStatus === "ready"
        && (state.revision !== activeRevision || requestedMode !== activeMode)) setTimeout(() => void maybeActivateLatest(), 0);
      else if (playing) maintainPlayback();
    }
  }

  function cancelScheduled(joinSeek = false) {
    for (const item of retiring.splice(0)) {
      try {item.source.stop();} catch {}
    }
    const now = audioContext?.currentTime ?? 0;
    // Keep room for the incoming source even if the boundary crosses
    // several short outgoing fragments. Use one future audio timestamp for
    // both sides so a device quantum between JS calls cannot open a hole.
    const last = scheduled[Math.min(scheduled.length, MAX_SCHEDULED_SOURCES - 1) - 1];
    const at = joinSeek && last && scheduled[0].contextStart <= now
      ? Math.max(now, Math.min(now + .012, last.contextEnd - .003)) : now;
    for (const item of scheduled.splice(0)) {
      item.source.onended = null;
      if (item.contextEnd > now && item.contextEnd <= at) {
        retiring.push(item);
      } else if (activeMode === "interactive" && item.gain && item.contextStart <= at && item.contextEnd > at) {
        if(item.loopPeriod || at > now)item.gain.gain.cancelAndHoldAtTime(at);
        else {
          item.gain.gain.cancelScheduledValues(now);
          item.gain.gain.setValueAtTime(item.gain.gain.value, now);
        }
        item.gain.gain.linearRampToValueAtTime(0, at + 0.003);
        item.contextEnd = Math.min(item.contextEnd, at + 0.003);
        try {item.source.stop(item.contextEnd);} catch {}
        retiring.push(item);
      } else {
        try { item.source.stop(); } catch {}
      }
    }
    transitionPending = activeMode === "interactive";
    enforceDecodedBounds();
    publishDebug();
    return at;
  }

  function setPlayingStatus() {
    if (state.buildStatus === "error") {
      // Loop boundaries refresh playback details but must retain the build alert.
      setStatus("error", "Build failed", `${state.buildError?.message ?? "Unknown error"} · Still playing ${activeRevision}`);
    } else if (state.buildStatus === "building") {
      setStatus("busy", "Playing while building", `${activeRevision} remains active during generation ${state.generation}`);
    } else {
      const detail = activeMode === "interactive" ? "live mastering and seeks may differ from export" : "authored master";
      setStatus("ready", "Playing", `${activeRevision} · ${titleMode(activeMode)} · ${detail}`);
    }
  }

  function pruneScheduled() {
    if (!audioContext) return;
    const contextNow = audioContext.currentTime;
    while (retiring[0] && retiring[0].contextEnd <= contextNow + 1e-9) retiring.shift();
    while (scheduled[0] && scheduled[0].contextEnd <= contextNow + 1e-9) {
      const [ended] = scheduled.splice(0, 1);
      advanced = true;
      playhead = ended.projectEnd;
    }
    enforceDecodedBounds();
  }

  function nextProjectPosition() {
    const last = scheduled[scheduled.length - 1];
    let position = last?.projectEnd ?? playhead;
    const loop = loopRange();
    if (loop && position >= loop.end - 1e-9) position = loop.start;
    return position;
  }

  function scheduleEntry(entry, projectStart, projectEnd, contextStart, generation) {
    const nextSource = audioContext.createBufferSource();
    nextSource.buffer = entry.buffer;
    const gain = activeMode === "interactive" ? audioContext.createGain() : null;
    if (gain) {nextSource.connect(gain); gain.connect(audioContext.destination);}
    else nextSource.connect(audioContext.destination);
    const projectSpan = entry.end - entry.start;
    const decodedRate = Number.isFinite(entry.buffer.sampleRate) ? entry.buffer.sampleRate : audioContext.sampleRate;
    const decodedLength = Number.isSafeInteger(entry.buffer.length)
      ? entry.buffer.length
      : Math.round(projectSpan * decodedRate);
    const startFrame = Math.max(0, Math.min(decodedLength - 1,
      Math.round(decodedLength * (projectStart - entry.start) / projectSpan)));
    let endFrame = Math.max(startFrame + 1, Math.min(decodedLength,
      Math.round(decodedLength * (projectEnd - entry.start) / projectSpan)));
    const maximumFrames = Math.floor(Math.max(0, audioContext.currentTime + scheduledLead() - contextStart) * decodedRate + 1e-7);
    if (maximumFrames < 1) return null;
    endFrame = Math.min(endFrame, startFrame + maximumFrames);
    // The project boundary follows the decoded frames actually consumed.
    // Rounding a requested partial end to the final device frame consumes the
    // complete native excerpt; it must not leave an unplayable fractional tail.
    projectEnd = endFrame === decodedLength ? entry.end : entry.start + endFrame / decodedLength * projectSpan;
    const loop = loopRange();
    // A loop endpoint is rounded once onto this decoded buffer's frame grid.
    // Consuming that frame boundary completes the loop even when its mapped
    // project coordinate falls fractionally short. Otherwise the next pass
    // replays a one-frame remainder and can exhaust the four-source queue.
    const loopEndFrame = loop ? Math.max(startFrame+1,Math.round(decodedLength * (loop.end - entry.start) / projectSpan)) : null;
    if (loop && loopEndFrame > startFrame && endFrame >= loopEndFrame) projectEnd = loop.end;
    const period = (endFrame - startFrame) / decodedRate;
    // Short complete loops share a finite source, so four queue slots do not
    // drain between maintenance ticks. Reuse the decoded native PCM unchanged.
    const repeats = loop && !pendingAdoption
      && Math.abs(projectStart-loop.start)<1e-9 && Math.abs(projectEnd-loop.end)<1e-9
      && entry.start<=loop.start && entry.end>=loop.end && period<.05
      ? Math.max(1,Math.floor(Math.min(.1,Math.max(0,audioContext.currentTime+scheduledLead()-contextStart))/period+1e-7)) : 1;
    const decodedDuration = period * repeats;
    if(repeats>1){nextSource.loop=true;nextSource.loopStart=startFrame/decodedRate;nextSource.loopEnd=endFrame/decodedRate;}
    const item = {
      source: nextSource,
      gain,
      entry,
      projectStart,
      projectEnd,
      loopPeriod: repeats>1 ? period : null,
      contextStart,
      contextEnd: contextStart + decodedDuration,
      generation,
    };
    nextSource.onended = () => {
      if (generation !== sourceGeneration) return;
      // The audio-clock maintenance loop remains authoritative even when
      // ended notifications are delayed or absent. Reclaiming a slot can also
      // refill immediately, without spending another UI tick of audio lead.
      pruneScheduled();
      if (playing) void fillAhead(generation, transportEpoch);
    };
    const previous = scheduled[scheduled.length - 1];
    const loopBoundary = previous && Math.abs(previous.projectEnd - projectStart) > 1 / state.sampleRate;
    // Leave a short safety fade on the last scheduled buffer. Retract it as
    // soon as its neighbour arrives. A late refill then starts from silence
    // instead of cutting an arbitrary non-zero sample at either edge.
    if (previous?.safetyFade !== undefined) {
      if (!transitionPending && audioContext.currentTime + .004 < previous.safetyFade) {
        previous.gain.gain.cancelScheduledValues(previous.safetyFade);
      } else transitionPending = true;
    } else if (!previous && interactiveCanvas()) transitionPending = true;
    const enteringTransition = transitionPending;
    if (gain && (transitionPending || (!loop && loopBoundary))) {
      const fade = Math.min(0.003, decodedDuration);
      gain.gain.setValueAtTime(0,contextStart);
      gain.gain.linearRampToValueAtTime(1,contextStart + fade);
      // A repeated source already fades its final wrap to zero. Do not add
      // automation inside its active value curve when a new mix takes over.
      if (previous?.gain && !previous.loopPeriod && previous.safetyFade === undefined) {
        const fadeStart = Math.max(audioContext.currentTime,previous.contextStart,contextStart-fade);
        previous.gain.gain.setValueAtTime(1,fadeStart);
        previous.gain.gain.linearRampToValueAtTime(0,contextStart);
      }
      transitionPending = false;
    }
    if (gain && loop && repeats>1) {
      // At most 100 ms of device-frame envelope values per source. The browser
      // interpolates the same triangular/trapezoidal 3 ms edge fade each wrap.
      const frames=(endFrame-startFrame)*repeats;
      const curve=new Float32Array(frames+1);
      for(let frame=0;frame<=frames;frame++){
        const phase=(frame%(endFrame-startFrame))/decodedRate;
        curve[frame]=Math.max(0,Math.min(1,phase/.003,(period-phase)/.003));
      }
      gain.gain.cancelScheduledValues(contextStart);
      gain.gain.setValueCurveAtTime(curve,contextStart,decodedDuration);
    } else if (gain && loop) {
      // Fade the loop edge, not just the last queued source. The 150 ms lead
      // cap may split those three milliseconds across several buffer sources.
      // Each fragment carries its portion of the same envelope, including a
      // loop whose complete duration is shorter than the two edge fades.
      const loopStartFrame = Math.round(decodedLength * (loop.start - entry.start) / projectSpan);
      const fadeInStart = Math.max(contextStart + (loopStartFrame - startFrame) / decodedRate,
        enteringTransition ? contextStart : -Infinity);
      const fadeOutEnd = contextStart + (loopEndFrame - startFrame) / decodedRate;
      const valueAt = (time) => Math.max(0, Math.min(1, (time - fadeInStart) / 0.003, (fadeOutEnd - time) / 0.003));
      const points = [contextStart, fadeInStart + 0.003, fadeOutEnd - 0.003,
        (fadeInStart + fadeOutEnd) / 2, item.contextEnd]
        .filter(time => time >= contextStart && time <= item.contextEnd)
        .sort((a, b) => a - b);
      if (points.some(time => valueAt(time) < 1)) {
        gain.gain.cancelScheduledValues(contextStart);
        gain.gain.setValueAtTime(valueAt(contextStart), contextStart);
        for (const time of points) {
          if (time > contextStart) gain.gain.linearRampToValueAtTime(valueAt(time), time);
        }
      }
    }
    if (gain && interactiveCanvas() && !item.loopPeriod && decodedDuration > .009
        && (!loop || projectEnd < loop.end - .003)) {
      item.safetyFade = item.contextEnd - .003;
      gain.gain.setValueAtTime(1,item.safetyFade);
      gain.gain.linearRampToValueAtTime(0,item.contextEnd);
    }
    nextSource.start(contextStart, startFrame / decodedRate, decodedDuration);
    scheduled.push(item);
    publishDebug();
    return item;
  }

  // Cold initialization can take longer than the old scheduled lead. While
  // the single native owner is busy, cover the wait from the old take only.
  // This path neither requests PCM nor crosses a loop, take or revision.
  function bridgeFromCache(generation) {
    if (!playing || generation !== sourceGeneration || activeMode !== "interactive"
        || (!commitBridge?.buffered && (loop || interactiveCanvas() || listeningPolicy !== "responsive"))
        || (seekingEpoch === null && !commitBridge && !changingLength())
        || scheduled.length + retiring.length >= MAX_SCHEDULED_SOURCES) return;
    // A pending old packet can arrive just after the queue drains. Restart
    // from the held frame immediately instead of waiting for the entire open.
    if (commitBridge?.buffered) {
      pruneScheduled();
      if (!revisionCommit) {
        const span = commitBridge.end - commitBridge.start;
        commitBridge.start = currentTime();
        commitBridge.end = Math.min(commitBridge.start + span, loop?.end ?? activeDuration);
      }
    }
    const tail = scheduled.at(-1);
    const when = tail?.contextEnd ?? audioContext.currentTime;
    const left = when - audioContext.currentTime;
    if (tail ? left <= 0 || tail.loopPeriod || tail.entry.revision !== activeRevision
      : !commitBridge?.buffered || seekingEpoch !== null || commitBridge.revision !== activeRevision) return;
    const position = tail?.projectEnd ?? playhead;
    const takeId = tail?.entry.takeId ?? commitBridge?.takeId;
    // Complete the old packet up to the accepted cursor even if the new
    // revision takes longer to arrive. Leave compatible edits prospective.
    const beforeCursor = commitBridge && position < commitBridge.end - 1e-9;
    if (!beforeCursor && (left >= .075 || (commitBridge && !commitBridge.mix && !commitBridge.extend))) return;
    const limit = beforeCursor ? commitBridge.end
      : commitBridge?.sliding ? commitBridge.end + 2 * PACKET_SECONDS - .04
      : commitBridge?.extend ? commitBridge.end + PACKET_SECONDS : Infinity;
    if (position >= limit - 1e-9) return;
    const entry = excerpts.find(row => identityMatches(row,activeRevision,activeMode)
      && row.takeId === takeId && row.start <= position + 1e-9 && row.end > position + 1e-9);
    if (!entry) return;
    const bridged = scheduleEntry(entry,position,Math.min(entry.end,limit),when,generation);
    if (commitBridge && bridged && bridged.projectEnd > commitBridge.end + 1e-9) commitBridge.extended = true;
  }

  async function fillAhead(generation, epoch) {
    // Candidate preparation owns the one cancellable demand. Keep already
    // scheduled audio playing, but do not let old-revision maintenance replace
    // that demand and cause an epoch/revision cancellation loop.
    if (activating || seekingEpoch !== null) {
      bridgeFromCache(generation);
      return;
    }
    if (fillingGeneration === generation) return;
    fillingGeneration = generation;
    try {
      while (playing && !activating && seekingEpoch === null && generation === sourceGeneration && epoch === transportEpoch) {
        pruneScheduled();
        const contextNow = audioContext.currentTime;
        const queuedThrough = scheduled[scheduled.length - 1]?.contextEnd ?? contextNow;
        if (scheduled.length + retiring.length >= MAX_SCHEDULED_SOURCES || queuedThrough - contextNow >= scheduledLead() - 1e-9) return;
        let position = nextProjectPosition();
        const loop = loopRange();
        if (loop && position >= loop.end - 1e-9) position = loop.start;
        if (!loop && position >= activeDuration - 1e-9) {
          if (scheduled.length === 0) finishPlayback();
          return;
        }
        if (loop && (position < loop.start || position >= loop.end)) position = loop.start;
        if (pendingAdoption && (scheduled.at(-1)?.projectEnd ?? playhead) >= pendingAdoption.oldBoundary - 1e-9) {
          position = adoptPendingCandidate();
          setTimeout(() => void maybeActivateLatest(), 0);
        }
        let entry;
        try {
          if (pendingAdoption) {
            entry = containing(position);
            if (!entry) throw new Error("Old revision PCM does not reach the accepted application boundary");
          } else {
            const maintenanceEnd = position + Math.max(0, scheduledLead() - (queuedThrough - contextNow));
            if (maintenanceEnd - position < minimumMaintenance() - 1e-9 && !containing(position)) return;
            // Fetch complete adjacent chunks. Only the scheduled fraction
            // counts towards the committed lead. Small UI ticks should not
            // cause a new engine command, transfer and decode on every tick.
            const cold = !loop && canReadAhead() && !advanced && !scheduled.length && !containing(position);
            entry = await demand(position, activeRevision, activeMode, epoch, false, undefined, undefined,
              readFullPackets() ? Math.min(activeDuration,loop?.end ?? Infinity) : maintenanceEnd);
            // A cold seek can be slower than the first 75–100 ms of sound.
            // On a slow start get one neighbour before starting the clock.
            // Resident replay and a stalled mid-song queue must never wait.
            if (cold && canReadAhead() && playing && generation === sourceGeneration
                && epoch === transportEpoch && (audioContext.currentTime - contextNow >= .05 || interactiveAhead() > RESPONSIVE)
                && entry.end < entry.duration - 1 / state.sampleRate
                && nativeCursor?.takeId === entry.takeId && nativeCursor.frame === Math.round(entry.end * state.sampleRate)) {
              await demand(entry.end, activeRevision, activeMode, epoch);
            }
          }
        } catch (error) {
          if (error instanceof SupersededError || generation !== sourceGeneration
            || epoch !== transportEpoch || activating || !playing) return;
          playing = false;
          cancelScheduled();
          if (activeMode === "interactive") recordLiveLimit(error,activeRevision);
          setStatus("error", "Render failed", error.message);
          return;
        }
        if (!playing || generation !== sourceGeneration || epoch !== transportEpoch
          || !identityMatches(entry, activeRevision, activeMode)) return;
        if (activating && commitBridge) return;
        if (entry.duration !== activeDuration) applyActiveDuration(entry.duration);
        pruneScheduled();
        const queuedStart = scheduled[scheduled.length - 1]?.contextEnd ?? audioContext.currentTime;
        const contextStart = Math.max(queuedStart, audioContext.currentTime);
        const availableLead = Math.max(0, scheduledLead() - (contextStart - audioContext.currentTime));
        if (availableLead <= 1 / state.sampleRate) return;
        const stopAt = Math.min(entry.end, loopRange()?.end ?? activeDuration, position + availableLead,
          pendingAdoption?.oldBoundary ?? Infinity);
        // Do not fill a newly opened sliver of the lead window with another
        // source. Tiny interior fragments can occupy all four slots and defer
        // the next native demand until the queue has almost drained. Genuine
        // excerpt/loop/take endings still consume their complete final frame.
        const boundary = Math.min(entry.end, loopRange()?.end ?? activeDuration,
          pendingAdoption?.oldBoundary ?? Infinity);
        if (stopAt < boundary - 1e-9
          && stopAt - position < minimumMaintenance()) return;
        // A positive project remainder may round to one final device frame.
        // Skipping it can leave a loop at the same position indefinitely.
        if (stopAt <= position + 1e-9) {
          if (loopRange()) {
            playhead = loopRange().start;
            continue;
          }
          if (scheduled.length === 0) finishPlayback();
          return;
        }
        if (!scheduleEntry(entry, position, stopAt, contextStart, generation)) return;
        setPlayingStatus();
      }
    } finally {
      if (fillingGeneration === generation) {
        fillingGeneration = -1;
        reserveAudio(epoch);
      }
    }
  }

  // Keep a small, discardable margin in the normal bounded decoded cache.
  // Only extend adjacent native playback. Never seek, cross a loop or
  // schedule a source to build this reserve. A revision can replace it.
  function reserveAudio(epoch) {
    if (!readFullPackets() || closed || !playing || pending || activating
      || pendingAdoption || seekingEpoch !== null || epoch !== transportEpoch || !scheduled.length
      || (interactiveCanvas() && (preparingCandidate || state.revision !== activeRevision))
      || nativeCursor?.revision !== activeRevision) return;
    const end = loopRange()?.end ?? activeDuration;
    const tail = scheduled.at(-1);
    const cursor = nativeCursor.frame / state.sampleRate;
    const pressure = !loop && !interactiveCanvas() && audioContext.currentTime < pressureUntil;
    // Replenish the discardable startup margin between cold edits.
    const cold = lastEditReopened && interactiveCanvas();
    const threshold = cold ? reopenLead() - RESPONSIVE : RESERVE_THRESHOLD + (pressure ? PACKET_SECONDS * 3 : 0);
    if (cursor >= end - 1 / state.sampleRate || cursor < tail.projectEnd - 1e-9
      || cursor - tail.projectEnd > threshold || tail.contextEnd - audioContext.currentTime < .075
      || nativeCursor.takeId !== tail.entry.takeId || containing(cursor)) return;
    const delivery = demand(cursor, activeRevision, activeMode, epoch, false, undefined, undefined, end);
    const idle = pending;
    if (idle && !interactiveCanvas()) idle.reserve = true;
    void delivery.then(() => { if ((pressure && idle?.reserve) || cold) reserveAudio(epoch); })
      .catch(() => { /* Demand retries at the required position and reports any playback error. */ });
  }

  function maintainPlayback() {
    const generation = sourceGeneration;
    pruneScheduled();
    if (!playing) return;
    if (scheduled.length === 0) {
      const loop = loopRange();
      if (!loop && playhead >= activeDuration - 1e-9 && !pending) {
        finishPlayback();
        return;
      }
      setStatus("busy", "Buffering", `${activeRevision} · ${titleMode(activeMode)} held at ${formatTime(playhead)}`);
    }
    void fillAhead(generation, transportEpoch);
  }

  async function schedule(position, preserveDemand = false, seekEntry) {
    const loop = loopRange();
    sourceGeneration += 1;
    advanced = false;
    canvasPacketCost = canvasSeekCost = responsiveCanvasCost = canvasOpenCost = 0;
    resetDelivery();
    // Keep an immediate post-seek trim on the fresh native cursor. For
    // these first two lead windows maintenance still fills all usable lead.
    const liveSeek = seekEntry && !loop && !interactiveCanvas() && scheduled.at(-1)?.entry.revision === activeRevision;
    readAheadAt = liveSeek ? audioContext.currentTime + 2 * interactiveAhead() : 0;
    if (!preserveDemand) cancelPending();
    const at = cancelScheduled(liveSeek);
    playhead = Math.max(0, Math.min(position, activeDuration));
    if (loop && playhead >= loop.end) playhead = loop.start;
    if (!playing) { updateClock(); return; }
    if (!loop && playhead >= activeDuration) { finishPlayback(); return; }
    if (liveSeek && scheduleEntry(seekEntry, playhead, seekEntry.end, at, sourceGeneration)) setPlayingStatus();
    maintainPlayback();
  }

  async function play() {
    if(revisionCommit){deferredTransport={type:"play"};return;}
    // Decode each native PCM excerpt without independent rate conversion at
    // its edges. The context performs continuous device-rate conversion after
    // mixing, instead of restarting a resampling filter for every short chunk.
    if (!audioContext) audioContext = new AudioContext({sampleRate: state.sampleRate});
    if (audioContext.addEventListener && !audioContext.__audioCodeStateListener) {
      audioContext.__audioCodeStateListener = true;
      audioContext.addEventListener("statechange", () => {
        if (!playing) return;
        if (audioContext.state === "running") {
          if (scheduled.length > 0) setPlayingStatus();
          maintainPlayback();
        }
        else setStatus("busy", "Buffering", `${activeRevision} · audio device is ${audioContext.state}`);
      });
    }
    await audioContext.resume();
    if (closed) return;
    if(unconfirmedMix){setStatus("error","Mix needs confirmation","Refresh mix state before resuming playback");return;}
    if (unconfirmedCandidate) {
      try {
        const {candidate} = unconfirmedCandidate;
        const receipt = await requestJson("/api/candidate", {
          method:"POST", headers:{"Content-Type":"application/json"},
          body:JSON.stringify({clientId, revision:candidate.revision, action:"status"}),
        });
        if (receipt.status?.state === "applied") {
          const session = receipt.status.application.session;
          currentTakes.set(targetKey(candidate.revision, "interactive"), session.takeId);
          adoptTarget(candidate, "interactive", session.durationFrames/session.sampleRate);
        }
        unconfirmedCandidate = undefined;
        failedCandidateRevision = undefined;
      } catch (error) {
        if (!unconfirmedCandidate?.reinitialize || error.code !== "NATIVE_SESSION_NOT_READY") {
          setStatus("error", "Connection interrupted", error.message);
          return;
        }
        // A reconnect confirmed there is no owner. Open only the latest take.
        currentTakes.delete(targetKey(activeRevision, activeMode));
        nativeCursor = null;
        unconfirmedCandidate = undefined;
        failedCandidateRevision = undefined;
      }
    }
    if ((requestedMode !== activeMode || state.revision !== activeRevision) && failedCandidateRevision !== state.revision) {
      const target = requestedMode;
      await maybeActivateLatest();
      if (target !== activeMode || state.revision !== activeRevision) return;
    }
    if (playing) return;
    playing = true;
    await schedule(playhead >= activeDuration ? 0 : playhead);
  }
  function pause(cancelServer = true) {
    if (revisionCommit) { deferredTransport = {type:"pause"}; return; }
    adoptPendingCandidate();
    if (!playing) return;
    playhead = currentTime();
    playing = false;
    sourceGeneration += 1;
    transportEpoch += 1;
    cancelPending();
    if (cancelServer) void requestJson("/api/cancel", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ clientId, transportEpoch }),
    }).catch(() => {});
    cancelScheduled();
    if(unconfirmedCandidate)setStatus("error", "Connection interrupted", "Revision application could not be confirmed; retry playback after reconnecting");
    else setStatus("ready", "Paused", `${activeRevision} · ${titleMode(activeMode)} held at ${formatTime(playhead)}`);
    updateClock();
  }
  function finishPlayback() {
    playing = false;
    playhead = activeDuration;
    cancelScheduled();
    setStatus("ready", "Complete", "Replay this take from the start or the selected loop");
    updateClock();
  }
  async function seek(position, replay = false) {
    if (revisionCommit) { deferredTransport = {type:"seek", position, replay}; return; }
    adoptPendingCandidate();
    const destination = Math.max(0, Math.min(position, activeDuration));
    const residentReplay = replay && activeMode === "interactive" && containing(destination);
    // Interactive cancellation already drains the in-flight native command.
    // With less than a warmup of coverage, keep its adjacent PCM if it
    // arrives promptly. A second seek always preempts this wait.
    const adjacent = !replay && !loop && playing && destination < activeDuration
      && seekingEpoch === null && (pending?.reserve || pending?.adjacent)
      && pending.start - currentTime() < .25 ? pending : undefined;
    let epoch = residentReplay || adjacent ? transportEpoch : ++transportEpoch;
    if (activeMode === "interactive" && audioContext && destination < activeDuration) {
      seekingEpoch = epoch;
      try {
        if (adjacent) {
          let timeout;
          await Promise.race([adjacent.promise.catch(() => {}), new Promise(resolve => {timeout = setTimeout(resolve,75);})]);
          clearTimeout(timeout);
          if (epoch !== transportEpoch || seekingEpoch !== epoch || closed) return;
          seekingEpoch = epoch = ++transportEpoch;
        }
        if (!residentReplay) cancelPending();
        const entry = await demand(destination, activeRevision, activeMode, epoch, !replay);
        if (epoch !== transportEpoch) return;
        auditionStart = destination;
        playhead = destination;
        seekingEpoch = null;
        if (playing) await schedule(destination, !!residentReplay, replay ? undefined : entry); else updateClock();
      } catch (error) {
        if (!(error instanceof SupersededError) && epoch === transportEpoch) {
          recordLiveLimit(error,activeRevision);
          setStatus("error", "Seek failed", `${error.message} · current playback remains active`);
          updateClock();
        }
      } finally {
        if (seekingEpoch === epoch) seekingEpoch = null;
        if (playing) maintainPlayback();
      }
      return;
    }
    auditionStart = destination;
    playhead = destination;
    if (playing) await schedule(playhead); else updateClock();
  }

  const replay = () => seek(loopRange()?.start ?? (activeMode === "interactive" ? auditionStart : 0), true);

  function receiveState(update) {
    if (closed) return;
    if (update.protocol !== "excerpt-player-v23") {
      setStatus("error", "Protocol mismatch", "Reload the player and dev server together");
      return;
    }
    state = validateState(update);
    if (update.buildStatus === "ready" && renderedRevision && update.revision !== renderedRevision) {
      renderedRevision = undefined;
      requestedMode = "interactive";
      ++transportEpoch;
      cancelPending();
    }
    if (liveLimit && update.revision !== liveLimit.revision) liveLimit = undefined;
    if (update.buildStatus === "building") setStatus("busy", "Building", `Generation ${update.generation} is evaluating…`);
    else if (update.buildStatus === "error") setStatus("error", "Build failed", `${update.buildError?.message ?? "Unknown error"} · ${activeRevision} remains playable`);
    else if (update.revision !== activeRevision) void maybeActivateLatest();
    else if (update.semanticNoop) setStatus("ready", "No audio change", `${activeRevision} remains active`);
    else if (update.renderStatus === "rendering") setStatus("busy", "Rendering", `${update.renderRevision} native work in progress…`);
    else if (update.renderStatus === "error" && update.error) setStatus("error", "Render failed", update.error.message);
  }

  async function initialize() {
    const capability = new URLSearchParams(location.hash.slice(1)).get("bootstrap");
    if (capability) {
      await requestJson("/api/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ capability }),
      });
      history.replaceState(null, "", `${location.pathname}${location.search}`);
    }
    state = validateState((await requestJson("/api/state")).state);
    if (closed) return;
    if (state.protocol !== "excerpt-player-v23") throw new Error("dev player protocol mismatch");
    listeningPolicy = listeningPolicyForProject(state.projectPath) === "stable" ? "stable" : "responsive";
    activeRevision = state.revision;
    activeDuration = state.durationSeconds;
    activeSourceDuration = state.durationSeconds;
    setStatus("ready", "Project ready", "Press Play to hear this take");
    publishDebug();
    updateClock();
    events = new EventSource(basePath + "/api/events");
    events.addEventListener("state", (event) => {
      try { receiveState(JSON.parse(event.data)); }
      catch (error) { setStatus("error", "Invalid server state", error.message); }
    });
    events.onerror = () => setStatus("error", "Connection interrupted", "Reconnecting to the dev session…");
  }

  async function listen(mode) {
    if (revisionCommit || activating || preparingCandidate || state.buildStatus !== "ready") return;
    // The following demand supersedes any previous one on this listener.
    // A separate asynchronous cancel could arrive after the new request.
    pause(false);
    ++transportEpoch;
    cancelPending();
    failedCandidateRevision = undefined;
    renderedRevision = mode === "offline" ? state.revision : undefined;
    requestedMode = mode;
    publish();
    await play();
  }

  const timer = setInterval(updateClock, 33);
  publish();
  const ready = initialize().catch((error) => setStatus("error", "Connection failed", error.message));
  const command = (action) => Promise.resolve().then(() => {
    if (closed || !state) return;
    return action();
  }).catch(error => setStatus("error", "Playback failed", error.message));
  return {
    ready,
    getSnapshot: () => snapshot,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
    currentTime,
    channelLevels,
    // Read only already decoded PCM. Never fetch, retain a buffer or schedule
    // extra playback to paint a Canvas overview. Blank bins are still unloaded.
    peaks(end) {
      const result = new Float32Array(200);
      if (!snapshot?.takeId || !(end > 0)) return result;
      for (const entry of excerpts) {
        if (entry.takeId !== snapshot.takeId || entry.revision !== snapshot.revision || entry.start >= end) continue;
        let view = peakViews.get(entry);
        if (view?.end !== end) {
          const buffer = entry.buffer;
          const bins = new Float32Array(result.length);
          for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
            const samples = buffer.getChannelData(channel);
            const stride = Math.max(1, Math.ceil(samples.length / 24000));
            for (let i = 0; i < samples.length; i += stride) {
              const bin = Math.floor((entry.start + i / buffer.sampleRate) / end * bins.length);
              if (bin >= bins.length) break;
              bins[bin] = Math.max(bins[bin], Math.abs(samples[i]));
            }
          }
          view = {end, bins};
          peakViews.set(entry, view);
        }
        for (let bin = 0; bin < result.length; bin++) result[bin] = Math.max(result[bin], view.bins[bin]);
      }
      return result;
    },
    selectListeningPolicy: policy => {
      if (closed || playing || activating || revisionCommit || !state || !["responsive", "stable"].includes(policy)) return false;
      listeningPolicy = policy;
      publishDebug(); publish();
      return true;
    },
    play: () => command(play),
    listenRendered: () => command(() => listen("offline")),
    retryLive: () => command(() => listen("interactive")),
    pause: () => { if (!closed) pause(); },
    seek: (position) => Number.isFinite(position) ? command(() => seek(position)) : Promise.resolve(),
    replay: () => command(replay),
    setLoop: (range, options) => {
      if (closed || !state) return;
      if (range && (!Number.isFinite(range.start) || !Number.isFinite(range.end)
        || range.start < 0 || range.end <= range.start || range.end > activeDuration)) throw new Error('Invalid loop range');
      discardReserve();
      loop = range ? Object.freeze({...range}) : null;
      const restart = range && options?.playFromStart;
      if (restart && !playing) {
        // Cue before starting the audio context, without fetching a second
        // excerpt or allowing an older paused seek to overwrite this one.
        if (seekingEpoch !== null) { ++transportEpoch; seekingEpoch = null; cancelPending(); }
        playhead = auditionStart = range.start;
      }
      publish();
      if (playing) void command(() => seek(restart ? range.start : currentTime(), true));
      else if (restart) void command(play);
    },
    readMix: () => changeMix('state'),
    applyMix: (expectedGeneration,adjustments) => changeMix('apply',expectedGeneration,adjustments),
    rebuild: () => command(() => requestJson('/api/rebuild', {
      method:'POST', headers:{'Content-Type':'application/json'}, body:'{}',
    })),
    destroy: async () => {
      if (closed) return;
      closed = true;
      playing = false;
      sourceGeneration += 1;
      transportEpoch += 1;
      clearInterval(timer);
      events?.close();
      cancelPending();
      cancelScheduled();
      excerpts.length = 0;
      currentTakes.clear();
      playbackDurations.clear();
      listeners.clear();
      const release = requestJson('/api/release', {method:'POST', keepalive:true,
        headers:{'Content-Type':'application/json'}, body:JSON.stringify({clientId})}).catch(() => {});
      await Promise.allSettled([audioContext?.close(), release]);
    },
  };
}
