// Evaluate once in the actual bundled player before pressing Play. Passive
// wrappers forward original fetch/decode/start/stop operations and arguments.
// No synthetic audio, fabricated clock, replacement response or player edit.
(() => {
  if (window.__productionBrowserObserver) throw new Error('observer already installed');
  const rows = {requests: [], decodes: [], schedules: [], states: [], visibility: [], cancellations: [], failures: []};
  const pending = new Set(), buffers = new WeakMap(), audioMetadata = new Map(), byteMetadata = new WeakMap();
  // The paired playback benchmark compares a fixed two-second prefix even
  // when the scheduler splits requests at different maintenance boundaries.
  // Normal qualification runs retain only metadata, as before.
  const pcmPrefix = window.__productionObservePrefix === true ? new Float32Array(2 * 96000) : null;
  // Long qualification runs may explicitly reserve a larger, still fixed
  // metadata window. This never changes the shipped player's retention caps.
  const cap = window.__productionObserverRowCap ?? 2048;
  if (![2048, 16384].includes(cap)) throw new Error('unsupported observer row cap');
  let sequence = 0;
  const add = (group, row) => {
    if (rows[group].length >= cap) throw new Error(`observer ${group} cap exceeded`);
    rows[group].push(row); return row;
  };
  const track = (promise, cancellation) => {
    pending.add(promise);
    promise.catch(error => {
      // A clone's metadata read may finish after the shipped player cancels
      // its original request. Retain that fact; only a confirmed signal abort
      // is an expected cancellation. Unexplained AbortErrors still fail.
      if (error?.name === 'AbortError' && cancellation?.signal?.aborted) {
        add('cancellations', {at: performance.now(), path: cancellation.path,
          requestId: cancellation.requestId, name: error.name, message: error.message});
      } else add('failures', String(error));
    }).finally(() => pending.delete(promise));
  };
  const hash = async bytes => 'sha256:' + [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
    .map(value => value.toString(16).padStart(2, '0')).join('');
  const originalFetch = window.fetch;
  window.fetch = async function (...args) {
    const originalPath = String(args[0]), prefix = originalPath.match(/^\/api\/listeners\/[A-Za-z0-9_-]+\/[a-f0-9]{32}/)?.[0] ?? '';
    const path = originalPath.slice(prefix.length), body = args[1]?.body;
    const watched = path === '/api/excerpts' || path === '/api/cancel' || path === '/api/candidate' || path === '/api/mix';
    const row = watched ? add('requests', {id: ++sequence, path, mount:prefix, submittedAt: performance.now(),
      request: body ? JSON.parse(body) : null}) : null;
    try {
      const response = await Reflect.apply(originalFetch, this, args);
      if (row) {
        row.respondedAt = performance.now(); row.status = response.status;
        track(response.clone().json().then(result => {
          row.ok = result.ok; row.error = result.error;
          if (result.revisionApplication) row.revisionApplication = result.revisionApplication;
          if (result.mixState) { row.mixState = result.mixState; row.takeId = result.takeId; row.applied = result.applied; }
          if (result.status) { row.candidateStatus = result.status; row.generation = result.generation; }
          if (result.excerpt) {
            const {handle, url, ...facts} = result.excerpt;
            row.excerpt = facts;
            audioMetadata.set(prefix + url, row);
          }
        }), {signal: args[1]?.signal, path, requestId: row.id});
      }
      if (path.startsWith('/api/audio/')) {
        const metadata = audioMetadata.get(originalPath);
        const originalArrayBuffer = response.arrayBuffer;
        response.arrayBuffer = function (...readArgs) {
          return Reflect.apply(originalArrayBuffer, this, readArgs).then(bytes => {
            byteMetadata.set(bytes, metadata); return bytes;
          });
        };
        track(response.clone().arrayBuffer().then(async bytes => {
          if (metadata) { metadata.wavHash = await hash(bytes); metadata.transferredAt = performance.now(); }
          else throw new Error('audio transfer lacks real excerpt metadata');
        }), {signal: args[1]?.signal, path, requestId: metadata?.id});
      }
      return response;
    } catch (error) {
      if (row) { row.rejectedAt = performance.now(); row.rejection = {name: error.name, message: error.message}; }
      throw error;
    }
  };
  // Observe real channel copies into compacted loop PCM. Verify the written
  // f32 bits immediately, and retain only provenance for the buffer's lifetime.
  const channelsRead = new WeakMap(), copies = new WeakMap();
  const readChannel = AudioBuffer.prototype.getChannelData;
  const writeChannel = AudioBuffer.prototype.copyToChannel;
  AudioBuffer.prototype.getChannelData = function(channel) {
    const samples = Reflect.apply(readChannel, this, [channel]);
    const decode = buffers.get(this);
    if (decode) channelsRead.set(samples, {decode, channel});
    return samples;
  };
  AudioBuffer.prototype.copyToChannel = function(samples, channel, offset = 0) {
    const result = Reflect.apply(writeChannel, this, [samples, channel, offset]);
    const source = channelsRead.get(samples);
    if (!source) return result;
    try {
      if (channel !== source.channel || this.sampleRate !== source.decode.rate ||
        samples.length !== source.decode.length || offset + samples.length > this.length) {
        throw Error('invalid decoded channel copy');
      }
      const actual = Reflect.apply(readChannel, this, [channel]);
      const targetBits = new Uint32Array(actual.buffer, actual.byteOffset + offset * 4, samples.length);
      const sourceBits = new Uint32Array(samples.buffer, samples.byteOffset, samples.length);
      if (!targetBits.every((value, i) => value === sourceBits[i])) throw Error('copied PCM differs from decoder');
      const spans = copies.get(this) ?? new Map();
      const span = spans.get(offset) ?? {decodedId: source.decode.id, frames: samples.length, channels: new Set()};
      if (span.decodedId !== source.decode.id || span.channels.has(channel)) throw Error('conflicting decoded channel copy');
      span.channels.add(channel);
      spans.set(offset, span);
      copies.set(this, spans);
    } catch (error) { add('failures', String(error)); }
    return result;
  };
  function copiedRanges(buffer, args) {
    const spans = copies.get(buffer);
    if (!spans) return undefined;
    const first = Math.round(args[1] * buffer.sampleRate);
    const end = first + Math.round(args[2] * buffer.sampleRate);
    const ranges = [];
    let cursor = first;
    for (const [offset, span] of spans) {
      const start = Math.max(first, offset), stop = Math.min(end, offset + span.frames);
      if (stop <= start) continue;
      if (start !== cursor || span.channels.size !== buffer.numberOfChannels) break;
      ranges.push({decodedId: span.decodedId, offsetFrames: start - offset, frames: stop - start});
      cursor = stop;
    }
    if (cursor !== end) add('failures', 'scheduled copied PCM lacks complete decoded provenance');
    return ranges;
  }
  const NativeAudioContext = window.AudioContext;
  class ObservedAudioContext extends NativeAudioContext {
    constructor(...args) {
      super(...args); window.__productionAudioContext = this;
      this.addEventListener('statechange', () => add('states', {
        state: this.state, audioTime: this.currentTime, at: performance.now()}));
    }
    decodeAudioData(bytes, ...args) {
      const metadata = byteMetadata.get(bytes), copy = bytes.slice(0), submittedAt = performance.now();
      return super.decodeAudioData(bytes, ...args).then(buffer => {
        const row = add('decodes', {id: ++sequence, requestId: metadata?.id, submittedAt, readyAt: performance.now(),
          length: buffer.length, rate: buffer.sampleRate, channels: buffer.numberOfChannels});
        buffers.set(buffer, row);
        // Copy neither the retained buffer nor source audio into persistent
        // state. Hash scratch storage is released after each asynchronous hash.
        track((async () => {
          const view = new DataView(copy);
          if (view.getUint32(0, false) !== 0x52494646 || view.getUint16(20, true) !== 3 ||
            view.getUint16(34, true) !== 32 || view.getUint32(36, false) !== 0x64617461) {
            throw new Error('observer expected native f32 WAV');
          }
          row.wavHash = await hash(copy); row.nativePcmHash = await hash(copy.slice(44));
          row.nativeRate = view.getUint32(24, true); row.nativeChannels = view.getUint16(22, true);
          row.nativeFrames = view.getUint32(40, true) / (row.nativeChannels * 4);
          const interleaved = new Float32Array(buffer.length * buffer.numberOfChannels);
          let maxNativeDifference = 0, sumSquares = 0, peak = 0;
          for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
            const actual = buffer.getChannelData(channel);
            for (let frame = 0; frame < buffer.length; frame++) {
              const value = actual[frame];
              if (!Number.isFinite(value)) throw new Error('nonfinite decoded audio');
              interleaved[frame * buffer.numberOfChannels + channel] = value;
              peak = Math.max(peak, Math.abs(value)); sumSquares += value * value;
              if (row.nativeRate === row.rate && row.nativeFrames === row.length) {
                maxNativeDifference = Math.max(maxNativeDifference,
                  Math.abs(value - view.getFloat32(44 + (frame * row.nativeChannels + channel) * 4, true)));
              }
            }
          }
          row.decodedPcmHash = await hash(interleaved.buffer); row.peak = peak;
          row.rms = Math.sqrt(sumSquares / interleaved.length);
          row.maxNativeDifference = row.nativeRate === row.rate && row.nativeFrames === row.length
            ? maxNativeDifference : null;
          if (row.nativeRate !== row.rate || row.nativeFrames !== row.length
              || row.nativeChannels !== row.channels || maxNativeDifference !== 0) {
            throw new Error('decoded excerpts must preserve native PCM without per-chunk resampling');
          }
          if (pcmPrefix && metadata?.excerpt) {
            const offset = metadata.excerpt.startFrame * row.channels;
            if (offset < pcmPrefix.length) pcmPrefix.set(interleaved.subarray(0, pcmPrefix.length - offset), offset);
          }
        })());
        return buffer;
      });
    }
    createBufferSource(...args) {
      const node = super.createBufferSource(...args), start = node.start, stop = node.stop;
      let row;
      node.start = (...startArgs) => {
        const decoded = buffers.get(node.buffer);
        row = add('schedules', {id: ++sequence, decodedId: decoded?.id, copiedRanges: copiedRanges(node.buffer, startArgs), args: startArgs,
          audioTime: this.currentTime, at: performance.now(), state: this.state,
          loop:node.loop,loopStart:node.loopStart,loopEnd:node.loopEnd,
          // Canvas omits the transport footnote. Missing labels must never
          // interrupt playback. The excerpt still identifies the native audio.
          revision: document.getElementById('playing-revision')?.textContent ?? null,
          mode: document.getElementById('playing-mode')?.textContent ?? null,
          outputTimestamp: this.getOutputTimestamp?.(), baseLatency: this.baseLatency,
          outputLatency: this.outputLatency});
        return Reflect.apply(start, node, startArgs);
      };
      node.stop = (...stopArgs) => {
        if (row) row.stopped = {args: stopArgs, audioTime: this.currentTime, at: performance.now()};
        return Reflect.apply(stop, node, stopArgs);
      };
      node.addEventListener('ended', () => {
        if (row) row.ended = {audioTime: this.currentTime, at: performance.now()};
      });
      return node;
    }
  }
  window.AudioContext = ObservedAudioContext;
  document.addEventListener('visibilitychange', () => add('visibility', {
    state: document.visibilityState, at: performance.now(), audioTime: window.__productionAudioContext?.currentTime}));
  window.__productionBrowserObserver = {
    pcmPrefix,
    mark: label => ({label, at: performance.now(), schedules: rows.schedules.length,
      requests: rows.requests.length, decodes: rows.decodes.length,
      audioTime: window.__productionAudioContext?.currentTime}),
    snapshot: async () => {
      await Promise.allSettled([...pending]);
      return {version: 1, observer: {rowCap: cap, rows: Object.fromEntries(Object.entries(rows).map(([key, value]) => [key, value.length]))}, userAgent: navigator.userAgent, at: performance.now(), rows,
        context: window.__productionAudioContext ? {rate: window.__productionAudioContext.sampleRate,
          state: window.__productionAudioContext.state, audioTime: window.__productionAudioContext.currentTime,
          baseLatency: window.__productionAudioContext.baseLatency, outputLatency: window.__productionAudioContext.outputLatency} : null,
        debug: window.__audioCodePlaybackDebug, errors: window.__consoleErrors,
        viewport: {width: innerWidth, height: innerHeight, scrollWidth: document.documentElement.scrollWidth},
        ui: Object.fromEntries(['status-label', 'status-detail', 'elapsed', 'duration', 'build-state', 'render-state',
          'playing-revision', 'newest-revision', 'playing-mode'].map(id => [id, document.getElementById(id)?.textContent ?? null]))};
    },
  };
  return {installed: true, userAgent: navigator.userAgent};
})();
