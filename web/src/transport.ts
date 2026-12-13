import { mixKey, validateAdjustments, type MixAdjustment } from '@/data/mix';
import type { Domains } from '@/state/domains';
import { emptyMix } from '@/state/mix-controller';
import { store } from '@/state/store';
import type { Transport, TransportSnapshot } from '@/transport/scheduler.js';
import type { Stereo } from './platform';
import { showScore, type Score } from './model';

const initial: TransportSnapshot = {
  status: { kind: 'busy', label: 'Rendering', detail: '' }, playing: false, position: 0, duration: 0,
  revision: null, requestedRevision: null, projectPath: '', buildStatus: 'building', mode: 'exact',
  requestedMode: 'exact', loop: null, ready: false, sampleRate: 48000, clientId: 'web', transportEpoch: 0, takeId: null,
};

function buffer(pcm: Stereo, sampleRate: number) {
  const audio = new AudioBuffer({ numberOfChannels: 2, sampleRate, length: pcm[0].length });
  pcm.forEach((channel, index) => audio.copyToChannel(channel, index));
  return audio;
}

// Full, verified buffers have no HTTP lookahead or decode queue. One clock
// starts the master and all available listening taps at the same sample.
export function createWebTransport(domains: Domains, rebuild: () => Promise<void>) {
  const state = store(initial);
  const snapshot = state.getSnapshot;
  const patch = (change: Partial<TransportSnapshot>) => state.set({ ...snapshot(), ...change });
  let context: AudioContext | undefined;
  let buffers = new Map<string, AudioBuffer>();
  let nodes: { key: string; source: AudioBufferSourceNode; gain: GainNode }[] = [];
  let release: (() => void) | undefined;
  let origin = 0, offset = 0, replayAt = 0, epoch = 0, timer = 0;
  const currentTime = () => {
    const { playing, position, duration, loop } = snapshot();
    if (!context || !playing) return position;
    const now = offset + Math.max(0, context.currentTime - origin);
    return loop && now >= loop.end ? loop.start + (now - loop.start) % (loop.end - loop.start) : Math.min(now, duration);
  };
  function stop() {
    ++epoch;
    clearInterval(timer);
    for (const {source, gain} of nodes) {
      source.onended = null;
      source.stop();
      source.disconnect();
      gain.disconnect();
    }
    nodes = [];
  }
  function pause() {
    const position = currentTime();
    stop();
    patch({ playing: false, position, status: {kind: 'ready', label: 'Paused', detail: ''} });
  }
  function mix(desired: readonly MixAdjustment[], ramp = true) {
    const solo = desired.some(row => row.solo);
    for (const { key, gain } of nodes) {
      const row = desired.find(value => mixKey(value) === key);
      // A neutral listen always plays Rust's actual master, never a JS sum.
      const level = !key ? Number(!desired.length)
        : !desired.length || row?.mute || (solo && !row?.solo) ? 0 : 10 ** ((row?.trimDb ?? 0) / 20);
      if (ramp) gain.gain.setTargetAtTime(level, context!.currentTime, 0.004);
      else gain.gain.value = level;
    }
    domains.mixView.set({ ...domains.mixView.getSnapshot(), desired });
  }
  async function play() {
    if (!snapshot().ready || snapshot().playing) return;
    const request = ++epoch;
    try {
      const ctx = context ??= new AudioContext({ sampleRate: snapshot().sampleRate });
      await ctx.resume();
      if (request !== epoch) return;
      const { position, duration, loop } = snapshot();
      offset = loop && (position < loop.start || position >= loop.end) ? loop.start : position >= duration ? 0 : position;
      nodes = Array.from(buffers, ([key, audio]) => {
        const source = ctx.createBufferSource(), gain = ctx.createGain();
        source.buffer = audio;
        if (loop) { source.loop = true; source.loopStart = loop.start; source.loopEnd = loop.end; }
        source.connect(gain).connect(ctx.destination);
        return {key, source, gain};
      });
      mix(domains.mixView.getSnapshot().desired, false);
      nodes[0]!.source.onended = () => {
        if (request !== epoch) return;
        stop();
        patch({playing: false, position: duration, status: {kind: 'ready', label: 'Finished', detail: ''}});
      };
      origin = ctx.currentTime + 0.01;
      for (const node of nodes) node.source.start(origin, offset);
      patch({ playing: true, position: offset, status: {kind: 'ready', label: 'Playing', detail: ''} });
      timer = window.setInterval(() => patch({position: currentTime()}), 50);
    } catch (error) {
      if (request !== epoch) return;
      stop();
      patch({playing: false, status:{kind:'error',label:'Playback failed',detail:String(error)}});
    }
  }
  async function seek(seconds: number) {
    const { playing, loop, duration } = snapshot();
    const position = Math.max(0, Math.min(duration, seconds));
    pause();
    replayAt = position;
    patch({position, loop: loop && position >= loop.start && position < loop.end ? loop : null});
    if (playing) await play();
  }
  const transport: Transport = {
    ready: Promise.resolve(), subscribe: state.subscribe, getSnapshot: snapshot, currentTime,
    play, pause, seek, rebuild,
    async replay() { pause(); await seek(snapshot().loop?.start ?? replayAt); await play(); },
    selectMode() { /* Web playback has a single full-buffer mode. */ },
    setLoop(loop) {
      const {playing, duration} = snapshot();
      if (loop && !(0 <= loop.start && loop.start < loop.end && loop.end <= duration)) return;
      pause();
      patch({ loop, position: loop?.start ?? snapshot().position });
      if (playing) void play();
    },
    setMix(target, change) {
      const key = mixKey(target);
      if (!buffers.has(key)) return;
      const desired = domains.mixView.getSnapshot().desired;
      const old = desired.find(row => mixKey(row) === key) ?? {...target, trimDb:0, mute:false, solo:false};
      const next = [...desired.filter(row => mixKey(row) !== key), {...old, ...change}];
      mix(validateAdjustments(next).filter(row => row.trimDb !== 0 || row.mute || row.solo));
    },
    resetMix() { mix([]); },
    async destroy() { stop(); release?.(); buffers.clear(); await context?.close(); },
  };
  function load(score: Score) {
    const { model, result } = score;
    const { projectPath, revision, sampleRate } = model;
    const next = new Map([['', buffer(result.master, sampleRate)]]);
    for (const [id, pcm] of Object.entries(result.tracks)) next.set(mixKey({kind:'pattern',id}), buffer(pcm, sampleRate));
    const resume = snapshot().playing && snapshot().projectPath === projectPath;
    const position = resume ? currentTime() : 0;
    stop();
    release?.();
    buffers = next;
    release = showScore(domains, score);
    replayAt = 0;
    domains.mixView.set({ ...emptyMix, revision, status: next.size > 1 ? 'ready' : 'idle' });
    state.set({ ...initial, status: {kind:'ready',label:'Ready',detail:''}, projectPath, revision, requestedRevision: revision,
      buildStatus:'ready', ready:true, duration:result.frames / sampleRate, position, sampleRate, transportEpoch:epoch });
    if (resume) void play();
  }
  return { transport, load };
}
