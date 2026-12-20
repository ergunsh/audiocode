import {validateMixReply} from '../packages/companion/src/data/mix.js';
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

// Run the shipped transport with controllable browser boundaries. These tests
// exercise event ordering and audio-clock decisions, not a simulated DSP engine.
type GainEvent = { method: string; value?: number; curve?: number[]; duration?: number; at: number };
type TestGain = { events: GainEvent[]; connect(): void; gain: { value: number; cancelAndHoldAtTime(at:number):void; setValueCurveAtTime(curve:Float32Array,at:number,duration:number):void; cancelScheduledValues(at: number): void; setValueAtTime(value: number, at: number): void; linearRampToValueAtTime(value: number, at: number): void } };

class Element {
  value = "0";
  checked = false;
  disabled = false;
  textContent = "";
  className = "";
  style = {};
  classList = { add() {}, remove() {} };
  listeners = new Map<string, (() => unknown)[]>();
  addEventListener(name: string, callback: () => unknown) {
    this.listeners.set(name, [...this.listeners.get(name) ?? [], callback]);
  }
  setAttribute() {}
  replaceChildren() {}
  fire(name: string) { for (const callback of this.listeners.get(name) ?? []) callback(); }
}
const settle = async () => { for (let i = 0; i < 8; i += 1) await new Promise<void>((resolve) => setImmediate(resolve)); };

async function player(options: { routeLatencyFrames?: number; duration?: number; nativeSampleRate?: number; deviceSampleRate?: number; decodedFrameAdjustment?: number; loopBuffers?: boolean } = {}) {
  const scheduler = await readFile("packages/companion/src/transport/scheduler.js", "utf8");
  const adapter = await readFile("tests/support/player-dom-adapter.js", "utf8");
  const code = scheduler.replace("export function createTransport", "function createTransport") + adapter;
  const protocol = "excerpt-player-v23";
  const elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id)!;
  };
  const requests: { body: Record<string, any>; aborted: boolean; resolve(value: unknown): void; reject(error: Error): void }[] = [];
  const audioDurations = new Map<number, number>();
  const failedAudio = new Set<number>();
  const mixes:{body:Record<string,any>;resolve(value:unknown):void;reject(error:Error):void}[]=[];
  const candidates: {body: Record<string, any>; resolve(value: unknown): void}[] = [];
  const starts: { when: number; offset: number; duration: number; source: { onended: (() => void) | null; loop?:boolean; loopStart?:number; loopEnd?:number; stop(): void; gain: TestGain | null } }[] = [];
  const stops: number[] = [];
  const stopTimes = new Map<number, number>();
  const contextOptions: {sampleRate?: number}[] = [];
  const channelsRead: Float32Array[][] = [];
  let channelReads = 0;
  function testBuffer(channels: number, length: number, sampleRate: number) {
    const data = Array.from({length: channels}, () => new Float32Array(length));
    channelsRead.push(data);
    return {
      length, numberOfChannels: channels, sampleRate,
      getChannelData: (channel: number) => { channelReads++; return data[channel]!; },
      copyToChannel: (samples: Float32Array, channel: number, offset: number) => data[channel]!.set(samples, offset),
    };
  }
  const context = {
    currentTime: 0,
    sampleRate: options.deviceSampleRate ?? options.nativeSampleRate ?? 48_000,
    state: "running",
    destination: {},
    async resume() {},
    async close() { context.state = "closed"; },
    addEventListener(name: string, callback: () => void) {
      if (name === "statechange") contextStateListener = callback;
    },
    ...(options.loopBuffers ? {createBuffer: testBuffer} : {}),
    async decodeAudioData(bytes: ArrayBuffer) {
      const length = Math.round((bytes.byteLength === 8 ? new Float64Array(bytes)[0]! : 2) * context.sampleRate) + (options.decodedFrameAdjustment ?? 0);
      if (options.loopBuffers) return testBuffer(2, length, context.sampleRate);
      return {
        length,
        numberOfChannels: 2,
        sampleRate: context.sampleRate,
      };
    },
    createGain() {
      const events: GainEvent[] = [];
      return { events, connect() {}, gain: { value:1,
        cancelAndHoldAtTime(at:number) { events.push({method:"hold",at}); },
        setValueCurveAtTime(curve:Float32Array,at:number,duration:number) { events.push({method:"curve",curve:Array.from(curve),at,duration}); },
        cancelScheduledValues(at: number) { events.push({method:"cancel",at}); },
        setValueAtTime(value: number,at: number) { events.push({method:"set",value,at}); },
        linearRampToValueAtTime(value: number,at: number) { events.push({method:"ramp",value,at}); },
      }};
    },
    createBufferSource() {
      const sourceId = starts.length;
      const source = {
        buffer: undefined,
        onended: null as (() => void) | null,
        gain: null as TestGain | null,
        connect(target: TestGain) { source.gain=target; },
        stop(at?:number) { stops.push(sourceId);stopTimes.set(sourceId,at??context.currentTime); },
        start(when: number, offset: number, duration: number) { starts.push({ when, offset, duration, source }); },
      };
      return source;
    },
  };
  let tick = () => {};
  let contextStateListener = () => {};
  let stateListener = (_update: unknown) => {};
  const nativeSampleRate = options.nativeSampleRate ?? 48_000;
  const duration = options.duration ?? 10;
  const state = { protocol,projectHash:`sha256:${"d".repeat(64)}`, initialPlaybackMode: "interactive", playbackProfiles:{interactive:"interactive-audition-v3",offline:"offline-master-v1"}, revision: "revision-1", durationSeconds: duration, sampleRate: nativeSampleRate, channels: 2, buildStatus: "ready", renderStatus: "idle", limitation: "test" };
  const browserWindow = { addEventListener() {}, __audioCodePlaybackDebug: undefined as any, mixPending:false };
  let uuid = 0;
  let transport: any;
  let released = 0;
  let eventsClosed = 0;
  let timerCleared = false;
  runInNewContext(code, {
    validateMixResponse:validateMixReply,
    exposeTransport: (value: unknown) => { transport = value; },
    window: browserWindow,
    document: { getElementById: element, createElement: () => new Element(), addEventListener() {} },
    HTMLInputElement: Element,
    AudioContext: function (options: {sampleRate?: number} = {}) { contextOptions.push(options); return context; },
    AbortController,
    EventSource: class { addEventListener(_name: string, callback: (event: { data: string }) => void) {
      stateListener = (update) => callback({ data: JSON.stringify(update) });
    } close() { eventsClosed += 1; } },
    location: { hash: "" },
    URLSearchParams,
    crypto: { randomUUID: () => `id-${uuid++}` },
    setInterval: (callback: () => void) => { tick = callback; },
    clearInterval: () => { timerCleared = true; },
    setTimeout,
    clearTimeout,
    fetch: async (url: string, options?: { body: string; signal?: AbortSignal }) => {
      if (url === "/api/release") { released += 1; return { ok: true, json: async () => ({ok:true}) }; }
      if (url === "/api/state") return { ok: true, json: async () => ({ state }) };
      if (url === "/api/cancel") return { ok: true, json: async () => ({ ok: true }) };
      if(url==='/api/mix')return await new Promise((resolve,reject)=>{mixes.push({body:JSON.parse(options!.body),resolve,reject});});
      if (url === "/api/candidate") {
        const body = JSON.parse(options!.body);
        return await new Promise(resolve => { candidates.push({body, resolve}); });
      }
      if (url.startsWith("/audio/")) {
        if (failedAudio.delete(Number(url.slice(7)))) throw new Error("Audio transfer failed");
        const body = requests[Number(url.slice(7))]!.body;
        const seconds = audioDurations.get(Number(url.slice(7))) ?? (body.playbackMode === "interactive" ? (body.startSeconds === 0 ? 0.075 : 0.1) : 2);
        return { ok: true, arrayBuffer: async () => new Float64Array([seconds]).buffer };
      }
      assert.equal(url, "/api/excerpts");
      const body = JSON.parse(options!.body);
      return await new Promise((resolve, reject) => {
        const request = { body, aborted: false, resolve, reject };
        requests.push(request);
        options?.signal?.addEventListener("abort", () => {
          request.aborted = true;
          reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
        }, { once: true });
      });
    },
  });
  await settle();
  const complete = (index: number, take = "a", applicationFrame?: number, channelPeaks?: unknown, withMix = false) => {
    const request = requests[index]!;
    const body = request.body;
    const start = applicationFrame === undefined ? body.startSeconds : applicationFrame / nativeSampleRate;
    const end = applicationFrame === undefined ? Math.min(body.endSeconds ?? start + (body.playbackMode === "interactive" ? (start === 0 ? .075 : .1) : 2), duration)
      : Math.min(start + (start === 0 ? .075 : .1), duration);
    audioDurations.set(index, (Math.round(end * nativeSampleRate) - Math.round(start * nativeSampleRate)) / nativeSampleRate);
    request.resolve({ ok: true, json: async () => ({
      ok: true, revision: body.revision, transportEpoch: body.transportEpoch,
      ...(applicationFrame === undefined ? {} : {revisionApplication: {
        generation:body.applyGeneration, applicationFrame, classification:"fader",
        session:{takeId:`sha256:${take.repeat(64)}`, ...(withMix && {
          projectHash:state.projectHash,
          mixState:{generation:3,hash:`sha256:${"e".repeat(64)}`,graphIdentity:null,adjustments:[]},
        })},
      }, ...(withMix && {removedMixTargets:[]})}),
      excerpt: { revision: body.revision, playbackMode: body.playbackMode, playbackProfile: body.playbackProfile, channelPeaks,
        routeLatencyFrames: options.routeLatencyFrames ?? 0,
        backend: body.playbackMode === "offline" ? "offline-render" : "native-session",
        url: `/audio/${index}`, startFrame: Math.round(start * nativeSampleRate),
        takeId: body.playbackMode === "interactive" ? `sha256:${take.repeat(64)}` : null,
        transportPolicy: body.playbackMode === "interactive" ? "interactive-reset-v3" : null,
        endFrame: Math.round(end * nativeSampleRate), sampleRate: nativeSampleRate, channels: 2, playbackDurationFrames: duration * nativeSampleRate },
    }) });
  };
  return {
    element, requests, candidates, mixes, starts, stops, stopTimes, context, contextOptions, complete, failedAudio, transport,
    channelsRead, channelReads: () => channelReads,
    completeMix:(index:number,frame=0,take='b',generation?:number)=>{
      const request=mixes[index]!,body=request.body;
      const mixGeneration=generation??(body.expectedGeneration??0)+1,mixHash=`sha256:${'e'.repeat(64)}`,takeId=`sha256:${take.repeat(64)}`;
      request.resolve({ok:true,json:async()=>({ok:true,revision:body.revision,projectHash:body.projectHash,takeId,
        mixState:{generation:mixGeneration,hash:mixHash,graphIdentity:null,adjustments:body.adjustments??[]},removedMixTargets:[],
        applied:body.action==='state'?null:{projectHash:body.projectHash,mixGeneration,mixHash,takeId,applicationFrame:frame,processingFrame:frame,transitionFrames:frame?144:0,downstreamLatencyFrames:0}})});
    },
    cleanup: () => ({ released, eventsClosed, timerCleared }),
    candidateApplied: (index: number, generation: number) => {
      const request = candidates[index]!;
      request.resolve({ok:true, json:async () => ({ok:true, revision:request.body.revision, generation,
        status:{state:"applied", application:{generation, session:{takeId:`sha256:${"b".repeat(64)}`,
          sampleRate:nativeSampleRate, durationFrames:duration*nativeSampleRate}}}})});
    },
    candidateReady: (index: number, generation: number) => {
      const request = candidates[index]!;
      request.resolve({ok:true, json:async () => ({ok:true, revision:request.body.revision, generation, status:{state:"ready"}})});
    },
    tick: () => tick(),
    setMixPending: (pending:boolean) => {browserWindow.mixPending=pending;},
    debug: () => browserWindow.__audioCodePlaybackDebug,
    sendState: (update: Record<string, unknown>) => stateListener({ ...state, ...update }),
    setContextState: (next: string) => { context.state = next; contextStateListener(); },
  };
}

test("channel meters follow the scheduled audio, including split bins, read-ahead, gaps and pause", async () => {
  const ui = await player({nativeSampleRate:48000,deviceSampleRate:44100});
  const kick = '["bus","kick"]';
  ui.element("play").fire("click"); await settle();
  assert.equal(ui.transport.channelLevels(),null);
  ui.complete(0,"a",undefined,[["bus","kick",[-10,-30,-60,-5]],["pattern","kick",[-7,-8,-9,-10]]]);
  await settle();
  ui.complete(1,"b",undefined,[["bus","kick",[-18,-20,-22,-24,-26]]]); await settle();
  ui.context.currentTime = .025;
  assert.equal(ui.transport.channelLevels().db(kick),-30);
  assert.equal(ui.transport.channelLevels().db('["pattern","kick"]'),-8);
  assert.equal(ui.transport.channelLevels().db('["bus","silent"]'),-60);
  assert.equal(ui.transport.channelLevels().takeId,"sha256:"+"a".repeat(64));
  ui.context.currentTime = .076;
  assert.equal(ui.transport.channelLevels().db(kick),-18);
  assert.equal(ui.transport.channelLevels().takeId,"sha256:"+"b".repeat(64));
  ui.context.currentTime = .081;
  assert.equal(ui.transport.channelLevels().db(kick),-20);
  ui.context.currentTime = .25;
  assert.equal(ui.transport.channelLevels(),null);
  ui.transport.pause();
  assert.equal(ui.transport.channelLevels(),null);
  await ui.transport.destroy();
});

test("a missing or invalid level projection does not prevent playback", async () => {
  const ui = await player();
  ui.element("play").fire("click"); await settle();
  ui.complete(0,"a",undefined,[["bus","kick",[-2,NaN,-9,-10]]]); await settle();
  assert.equal(ui.starts.length,1);
  assert.equal(ui.transport.channelLevels(),null);
  await ui.transport.destroy();
});

test("the overview reads each decoded channel once per extent and never leaks mutable bins or a stale take", async () => {
  const ui = await player({loopBuffers: true});
  ui.element("play").fire("click"); await settle();
  ui.complete(0); await settle();
  ui.channelsRead[0]![1]![2400] = -0.75;
  const first = ui.transport.peaks(10);
  assert.equal(first[1], 0.75);
  first[1] = 0;
  assert.equal(ui.transport.peaks(10)[1], 0.75);
  assert.equal(ui.channelReads(), 2);
  ui.complete(1); await settle();
  ui.channelsRead[1]![0]![0] = 0.875;
  assert.equal(ui.transport.peaks(10)[1], 0.875);
  assert.equal(ui.channelReads(), 4);
  assert.equal(ui.transport.peaks(5)[2], 0.75);
  assert.equal(ui.channelReads(), 8);
  const next = ui.requests.length;
  void ui.transport.seek(5); await settle();
  ui.complete(next, "b"); await settle();
  assert(!ui.transport.peaks(10).some(Boolean));
  await ui.transport.destroy();
});

test("player holds the playhead while an excerpt is buffering", async () => {
  const ui = await player();
  void ui.transport.listenRendered();
  await settle();
  ui.context.currentTime = 3;
  ui.tick();
  assert.equal(ui.element("elapsed").textContent, "00:00.000");
  ui.complete(0);
  await settle();
  assert.equal(ui.starts.length, 1);
  ui.context.currentTime = 3.25;
  ui.tick();
  assert.equal(ui.element("elapsed").textContent, "00:00.250");
});

test("seek during a pending excerpt replaces the obsolete epoch and starts newest audio", async () => {
  const ui = await player();
  ui.element("play").fire("click");
  await settle();
  ui.element("scrubber").value = "0.25";
  ui.element("scrubber").fire("input");
  await settle();
  assert.equal(ui.requests.length, 2, "a new transport epoch cannot reuse the old pending promise");
  ui.complete(0);
  ui.complete(1);
  await settle();
  assert.equal(ui.starts.length, 1, "only newest requested audio starts");
  assert.equal(ui.element("status-label").textContent, "Playing");
  assert.equal(ui.starts[0]!.duration, .1);
});

test("an obsolete request failure cannot stop a newer playing source", async () => {
  const ui = await player();
  ui.element("play").fire("click");
  await settle();
  ui.element("scrubber").value = "4";
  ui.element("scrubber").fire("input");
  await settle();
  ui.complete(1);
  await settle();
  ui.requests[0]!.reject(new Error("old request failed"));
  await settle();
  assert.equal(ui.element("status-label").textContent, "Playing");
  ui.context.currentTime = 0.05;
  ui.tick();
  assert.equal(ui.element("elapsed").textContent, "00:04.050");
});

test("offline rendering queues the adjacent passage before the current one ends", async () => {
  const ui = await player();
  void ui.transport.listenRendered();
  await settle();
  ui.complete(0);
  await settle();
  assert.equal(ui.requests.length, 2, "first decoded source starts the next demand before ending");
  ui.complete(1);
  await settle();
  assert.equal(ui.requests.length, 2);
  ui.context.currentTime=2; ui.tick(); await settle();
  assert.equal(ui.requests.length, 3);
  ui.complete(2);
  await settle();
  assert.deepEqual(
    ui.starts.map(({ when, offset, duration }) => ({ when, offset, duration })),
    [
      { when: 0, offset: 0, duration: 2 },
      { when: 2, offset: 0, duration: 2 },
      { when: 4, offset: 0, duration: 2 },
    ],
  );
  assert(ui.starts.every((entry) => entry.source.onended !== null));
});

test("audio-clock underflow freezes project time and resumes from the exact next frame", async () => {
  const ui = await player();
  void ui.transport.listenRendered();
  await settle();
  ui.complete(0);
  await settle();
  assert.equal(ui.requests[1]!.body.startSeconds, 2);
  ui.context.currentTime = 2.5;
  ui.tick();
  await settle();
  assert.equal(ui.element("elapsed").textContent, "00:02.000");
  assert.equal(ui.element("status-label").textContent, "Buffering");
  ui.complete(1);
  await settle();
  assert.equal(ui.starts[1]!.when, 2.5, "recovery reanchors to the current audio clock");
  assert.equal(ui.starts[1]!.offset, 0, "recovery begins at the next excerpt frame");
  ui.context.currentTime = 2.75;
  ui.tick();
  assert.equal(ui.element("elapsed").textContent, "00:02.250");
  assert.equal(ui.element("status-label").textContent, "Playing");
});

test("seek cancels every ahead-scheduled source before requesting the new epoch", async () => {
  const ui = await player();
  void ui.transport.listenRendered();
  await settle();
  ui.complete(0);
  await settle();
  ui.complete(1);
  await settle();
  assert.equal(ui.starts.length, 2);
  ui.element("scrubber").value = "7";
  ui.element("scrubber").fire("input");
  await settle();
  assert.equal(ui.stops.length, 2);
  assert.equal(ui.requests.at(-1)!.body.startSeconds, 7);
  assert(ui.requests.at(-1)!.body.transportEpoch > ui.requests[1]!.body.transportEpoch);
});

test("loop coverage wraps on one contiguous audio clock without fades or onended production", async () => {
  const ui = await player();
  ui.transport.setLoop({start:1,end:3});
  void ui.transport.listenRendered();
  await settle();
  ui.complete(0);
  await settle();
  ui.context.currentTime=2; ui.tick(); await settle();
  assert.deepEqual(
    ui.starts.slice(0, 3).map(({ when, offset, duration }) => ({ when, offset, duration })),
    [
      { when: 0, offset: 0, duration: 2 },
      { when: 2, offset: 0, duration: 2 },
      { when: 4, offset: 0, duration: 2 },
    ],
  );
  assert.equal(ui.requests.length, 1, "resident loop audio fills ahead without new production");
});

for (const rate of [44_100,48_000,96_000]) test(`playback requests a ${rate} Hz context to avoid independent chunk resampling`, async () => {
  const ui = await player({nativeSampleRate:rate});
  ui.element("play").fire("click");await settle();
  assert.equal(ui.contextOptions.length,1);
  assert.equal(ui.contextOptions[0]?.sampleRate,rate);
});

test("device-rate conversion preserves native-frame coverage and decoded-frame adjacency", async () => {
  const ui = await player({ nativeSampleRate: 44_100, deviceSampleRate: 48_000, decodedFrameAdjustment: -1 });
  void ui.transport.listenRendered();
  await settle();
  const decodedDuration = 95_999 / 48_000;
  for (let index = 0; index < 3; index += 1) {
    if (index === 2) {
      assert.equal(ui.requests.length, 2, "rounding cannot trigger a third passage before a slot opens");
      ui.context.currentTime = decodedDuration;
      ui.tick();
      await settle();
    }
    ui.complete(index);
    await settle();
  }
  assert.equal(ui.context.sampleRate, 48_000);
  assert.deepEqual(ui.starts.map(({ offset, duration }) => ({ offset, duration })), [
    { offset: 0, duration: decodedDuration },
    { offset: 0, duration: decodedDuration },
    { offset: 0, duration: decodedDuration },
  ]);
  assert.equal(ui.starts[1]!.when, ui.starts[0]!.when + ui.starts[0]!.duration);
  assert.equal(ui.starts[2]!.when, ui.starts[1]!.when + ui.starts[1]!.duration);
  assert.deepEqual(ui.requests.slice(0, 3).map((request) => request.body.startSeconds), [0, 2, 4]);
});

test("a suspended audio context freezes transport and resumes its existing queue", async () => {
  const ui = await player();
  void ui.transport.listenRendered();
  await settle();
  ui.complete(0);
  await settle();
  ui.context.currentTime = 0.75;
  ui.tick();
  assert.equal(ui.element("elapsed").textContent, "00:00.750");
  ui.setContextState("suspended");
  assert.equal(ui.element("status-label").textContent, "Buffering");
  ui.tick();
  assert.equal(ui.element("elapsed").textContent, "00:00.750");
  ui.setContextState("running");
  ui.context.currentTime = 1;
  ui.tick();
  assert.equal(ui.element("elapsed").textContent, "00:01.000");
  assert.equal(ui.element("status-label").textContent, "Playing");
});

test("revision activation cancels the complete old ahead queue", async () => {
  const ui = await player();
  void ui.transport.listenRendered();
  await settle();
  for (let index = 0; index < 2; index += 1) {
    ui.complete(index);
    await settle();
  }
  assert.equal(ui.starts.length, 2);
  ui.sendState({ revision: "revision-2", generation: 2, buildStatus: "ready" });
  await settle();
  ui.complete(2);
  await settle();
  assert.equal(ui.stops.length, 2);
  assert.equal(ui.requests[2]!.body.revision, "revision-2");
  assert.equal(ui.starts[2]!.when, 0);
});

test("playback maintenance cannot cancel a candidate while a source save is preparing", async () => {
  const ui = await player();
  void ui.transport.listenRendered();
  await settle();
  ui.complete(0);
  await settle();
  assert.equal(ui.requests.length, 2, "old revision is preparing its next window");
  ui.sendState({ revision: "revision-2", generation: 2, buildStatus: "ready" });
  await settle();
  assert.equal(ui.requests[1]!.aborted, true);
  const candidate = ui.requests.length - 1;
  assert.equal(ui.requests[candidate]!.body.revision, "revision-2");
  for (const time of [0.25, 0.5, 0.75]) {
    ui.context.currentTime = time;
    ui.tick();
    await settle();
    assert.equal(ui.requests.length, candidate + 1, "old queue cannot supersede candidate demand");
    assert.equal(ui.requests[candidate]!.aborted, false);
    assert.equal(ui.element("playing-revision").textContent, "revision-1");
    assert.equal(ui.stops.length, 0, "already scheduled old audio continues until adoption");
  }
  ui.complete(candidate);
  await settle();
  // The playing offline passage advanced beyond the first live packet.
  assert.equal(ui.requests[candidate+1]!.body.startSeconds,.75);
  ui.complete(candidate+1); await settle();
  assert.equal(ui.element("playing-revision").textContent, "revision-2");
  assert.equal(ui.element("status-label").textContent, "Playing");
  assert.equal(ui.stops.length, 1);
  assert.equal(ui.starts.length, 2);
  assert.equal(ui.requests.at(-1)!.body.revision, "revision-2", "maintenance resumes for the accepted revision");
});

test("failed candidate preparation resumes the usable old playback queue", async () => {
  const ui = await player();
  void ui.transport.listenRendered();
  await settle();
  ui.complete(0);
  await settle();
  ui.sendState({ revision: "revision-2", generation: 2, buildStatus: "ready" });
  await settle();
  const candidate = ui.requests.length - 1;
  ui.tick();
  await settle();
  ui.requests[candidate]!.reject(new Error("candidate preparation failed"));
  await settle();
  assert.equal(ui.element("playing-revision").textContent, "revision-1");
  assert.equal(ui.stops.length, 0);
  assert.equal(ui.requests.at(-1)!.body.revision, "revision-1");
  ui.complete(ui.requests.length - 1);
  await settle();
  assert.equal(ui.element("status-label").textContent, "Playing");
  assert.equal(ui.starts.length, 2);
});

test("returning to live playback cancels the rendered queue", async () => {
  const ui = await player();
  void ui.transport.listenRendered();
  await settle();
  for (let index = 0; index < 2; index += 1) {
    ui.complete(index);
    await settle();
  }
  void ui.transport.retryLive();
  await settle();
  ui.complete(2);
  await settle();
  assert.equal(ui.stops.length, 2);
  assert.equal(ui.requests[2]!.body.playbackMode, "interactive");
  assert.equal(ui.transport.getSnapshot().mode, "interactive");
});

test("one hundred rapid seeks retain only one cancellable browser demand", async () => {
  const ui = await player({ duration: 300 });
  ui.element("play").fire("click");
  await settle();
  for (let index = 0; index < 100; index += 1) {
    ui.element("scrubber").value = String(index + 1);
    ui.element("scrubber").fire("input");
  }
  await settle();
  assert.equal(ui.requests.length, 101);
  assert.equal(ui.requests.filter((request) => !request.aborted).length, 1);
  assert.equal(ui.debug().usage.pendingDemands, 1);
  assert.equal(ui.debug().highWater.pendingDemands, 1);
  assert.equal(ui.debug().usage.scheduledSources, 0);
  assert.equal(ui.requests.at(-1)!.body.clientId, ui.debug().clientId);
});

test("decoded excerpt and scheduled-source retention stay within declared caps", async () => {
  const ui = await player({ duration: 300 });
  void ui.transport.listenRendered();
  await settle();
  for (let index = 0; index < 40; index += 1) {
    const requestIndex = ui.requests.length - 1;
    ui.complete(requestIndex);
    await settle();
    ui.element("scrubber").value = String(3 * (index + 1));
    ui.element("scrubber").fire("input");
    await settle();
  }
  const debug = ui.debug();
  assert(debug.usage.decodedExcerpts <= debug.caps.decodedExcerpts);
  assert(debug.usage.decodedBytes <= debug.caps.decodedBytes);
  assert(debug.highWater.scheduledSources <= debug.caps.scheduledSources);
  assert(debug.highWater.pendingDemands <= debug.caps.pendingDemands);
});

test("a backward Interactive seek retains its newly decoded excerpt when the cache is full", async () => {
  const ui = await player({ duration: 300, deviceSampleRate: 44_100 });
  await settle();
  ui.element("play").fire("click");
  await settle(); ui.complete(0); await settle();
  ui.element("play").fire("click");
  ui.context.currentTime = 1;
  ui.tick(); await settle();
  for (let index = 0; index < 40; index += 1) {
    ui.element("scrubber").value = String(120 + index);
    ui.element("scrubber").fire("input");
    await settle();
    ui.complete(ui.requests.length - 1, (index % 16).toString(16));
    await settle();
  }
  assert.equal(ui.debug().usage.decodedExcerpts, 32);
  ui.element("scrubber").value = "15.93";
  ui.element("scrubber").fire("input");
  await settle();
  const seek = ui.requests.length - 1;
  ui.complete(seek, "f"); await settle();
  const starts = ui.starts.length;
  ui.element("play").fire("click"); await settle();
  assert(ui.starts.length > starts, "the completed destination schedules without another native response");
  assert.equal(ui.requests.filter(request => request.body.startSeconds === 15.93).length, 1,
    "a newly decoded backward destination must not evict itself and run DSP again");
  assert(ui.debug().highWater.decodedExcerpts <= 32);
  assert(ui.debug().highWater.scheduledSources <= 4);
});

test("revision duration metadata remains bounded across repeated activation", async () => {
  const ui = await player();
  ui.element("play").fire("click");
  await settle();
  ui.complete(0);
  await settle();
  ui.transport.pause();
  for (let revision = 2; revision <= 40; revision += 1) {
    ui.sendState({ revision: `revision-${revision}`, generation: revision, buildStatus: "ready" });
    await settle();
    ui.candidateReady(ui.candidates.length - 1, revision); await settle();
    ui.complete(ui.requests.length - 1, "b", 0);
    await settle();
  }
  const debug = ui.debug();
  assert.equal(debug.usage.playbackDurations, debug.caps.playbackDurations);
  assert(debug.highWater.playbackDurations <= debug.caps.playbackDurations);
  assert(debug.usage.decodedExcerpts <= debug.caps.decodedExcerpts);
});


test("Interactive schedules small buffers within 150 ms of the device clock", async () => {
  for (const deviceSampleRate of [44_100, 48_000, 96_000]) {
    const ui = await player({ deviceSampleRate });
    await settle();
    ui.element("play").fire("click");
    await settle();
    let completed = 0;
    for (let step = 0; step < 80; step += 1) {
      while (completed < ui.requests.length) {
        assert.equal(ui.requests[completed]!.body.playbackMode, "interactive");
        ui.complete(completed++);
        await settle();
      }
      for (const source of ui.starts) {
        assert(source.duration <= 0.1 + 1 / deviceSampleRate);
        assert(source.when + source.duration <= ui.context.currentTime + 0.15 + 1e-9);
      }
      ui.context.currentTime += 0.025;
      ui.tick();
      await settle();
    }
    assert(ui.starts.length > 10);
    assert.equal(ui.transport.getSnapshot().mode, "interactive");
    assert.equal(ui.debug().caps.aheadSeconds, 0.15);
    assert(ui.debug().highWater.scheduledSources <= 4);
  }
});


test("a slow cold start primes one adjacent packet, but replay and superseding seeks never wait for it", async () => {
  for (const seek of [false,true]) {
    const ui=await player();
    ui.element("play").fire("click");await settle();
    ui.context.currentTime=.1;ui.complete(0);await settle();
    assert.equal(ui.starts.length,0);
    assert.equal(ui.requests.length,2);
    assert.equal(ui.requests[1]!.body.startSeconds,.075);
    assert(Math.abs(ui.requests[1]!.body.endSeconds-.175)<1e-9);
    if (seek) {
      const move=ui.transport.seek(2);await settle();
      assert(ui.requests[1]!.aborted);
      assert.equal(ui.requests[2]!.body.startSeconds,2);
      ui.complete(2,"b");await move;await settle();
      assert.equal(ui.transport.getSnapshot().takeId,"sha256:"+"b".repeat(64));
      assert.equal(ui.transport.getSnapshot().position,2);
    } else {
      ui.context.currentTime=.19;ui.complete(1);await settle();
      assert.equal(ui.starts[0]!.when,.19);
      assert(Math.abs(ui.starts[1]!.when+ui.starts[1]!.duration-.34)<1e-9);
      const count=ui.requests.length;
      await ui.transport.replay();await settle();
      assert.equal(ui.requests.length,count);
    }
    assert(ui.debug().highWater.pendingDemands<=1);
    await ui.transport.destroy();
  }
});

async function responsiveReserve() {
  const ui=await player();
  ui.element("play").fire("click");await settle();
  ui.complete(0);await settle();ui.complete(1);await settle();
  ui.context.currentTime=.075;ui.tick();await settle();
  assert.equal(ui.requests[2]!.body.startSeconds,.15);
  assert.equal(ui.requests[2]!.body.endSeconds,.25);
  ui.complete(2);await settle();
  assert.equal(ui.requests.length,4);
  assert.equal(ui.requests[3]!.body.startSeconds,.25);
  assert(Math.abs(ui.starts.at(-1)!.when+ui.starts.at(-1)!.duration-.225)<1e-9);
  return ui;
}

test("long routes prime adjacent PCM and expose the processing lead without shifting the clock", async () => {
  for (const frames of [3680, 48000]) {
    const ui = await player({routeLatencyFrames: frames});
    ui.element("play").fire("click"); await settle();
    ui.complete(0); await settle();
    assert.equal(ui.starts.length, 0);
    assert.equal(ui.requests[1]!.body.startSeconds, .075);
    ui.complete(1); await settle();
    const snapshot = ui.transport.getSnapshot();
    assert.equal(snapshot.processingLeadSeconds, frames / 48000);
    assert.equal(snapshot.liveBufferSeconds, Math.min(.35, .1 + frames / 48000));
    assert.equal(ui.starts[0]!.when, 0);
    assert.equal(ui.starts[0]!.offset, 0);
    assert.equal(snapshot.mode, "interactive");
    assert.equal(snapshot.liveLimit, undefined);
    await ui.transport.destroy();
  }
});

test("persistent late delivery grows the buffer, offers rendered listening and recovers live", async () => {
  const ui = await responsiveReserve();
  let completed = 3;
  for (let i = 0; i < 4; i++) {
    ui.context.currentTime += .125;
    ui.complete(completed++); await settle();
    ui.tick(); await settle();
    const snapshot = ui.transport.getSnapshot();
    assert.equal(snapshot.liveBufferSeconds, [.15, .25, .35, .35][i]);
    assert.equal(snapshot.liveOverload, i === 3);
    assert.equal(snapshot.liveLimit, undefined);
    assert.equal(snapshot.mode, "interactive");
  }
  for (let i = 0; i < 80; i++) {
    ui.context.currentTime += .025;
    ui.tick(); await settle();
    while (completed < ui.requests.length) {
      ui.complete(completed++); await settle();
    }
  }
  assert.equal(ui.transport.getSnapshot().liveBufferSeconds, .15);
  assert.equal(ui.transport.getSnapshot().liveOverload, false);
  assert(ui.requests.every(request => request.body.playbackMode === "interactive"));
  assert(ui.debug().highWater.scheduledSources <= 4);
  await ui.transport.destroy();
});

test("ordinary Interactive keeps full adjacent packets discardable under the 150 ms scheduled limit", async () => {
  const ui=await responsiveReserve();
  let completed=3;
  for(let i=0;i<80;i++){
    ui.context.currentTime=.075+i*.025;ui.tick();await settle();
    while (completed<ui.requests.length) {
      const {startSeconds,endSeconds}=ui.requests[completed]!.body;
      assert(Math.abs(endSeconds-startSeconds-.1)<1e-9);
      assert(endSeconds<=ui.context.currentTime+.15+.25+1e-9);
      ui.complete(completed++);await settle();
    }
    const last=ui.starts.at(-1)!;
    assert(last.when+last.duration<=ui.context.currentTime+.15+1e-9);
  }
  assert(ui.requests.length<=25,"two seconds of playback should not require one call per tick");
  assert(ui.debug().highWater.scheduledSources<=4);
  assert(ui.debug().highWater.pendingDemands<=1);
  for(let i=1;i<ui.starts.length;i++){
    const prior=ui.starts[i-1]!;
    assert(Math.abs(prior.when+prior.duration-ui.starts[i]!.when)<1e-9);
  }
  await ui.transport.destroy();
});

test("sustained slow delivery adds at most three discardable packets, then returns to the ordinary margin",async()=>{
  const ui=await responsiveReserve();
  ui.context.currentTime=.155;ui.tick();await settle();
  let completed=3;
  for(let i=0;i<64;i++){
    const now=.155+i*.025;
    ui.context.currentTime=now;ui.tick();await settle();
    while (completed<ui.requests.length) {
      assert(ui.requests[completed]!.body.endSeconds<=now+.15+.55+1e-9);
      ui.complete(completed++);await settle();
    }
    const last=ui.starts.at(-1)!;
    assert(last.when+last.duration<=now+.15+1e-9);
    if(i===0)assert(ui.requests.at(-1)!.body.endSeconds>now+.15+.25);
    if(i===63)assert(ui.requests.at(-1)!.body.endSeconds<=now+.15+.25+1e-9);
  }
  assert(ui.debug().highWater.pendingDemands<=1);
  assert(ui.debug().highWater.scheduledSources<=4);
  await ui.transport.destroy();
});

test("a changed project length can bridge an expensive initialization without replaying the old timeline",async()=>{
  const ui=await responsiveReserve();
  ui.complete(3);await settle();
  ui.sendState({revision:"revision-2",generation:2,durationSeconds:11});await settle();
  ui.context.currentTime=.11;ui.tick();await settle();
  assert.equal(ui.requests[4]!.body.startSeconds,.35);
  ui.candidateReady(0,2);await settle();
  assert(ui.requests[4]!.aborted);
  const application=ui.requests[5]!.body;
  assert.equal(application.applicationFrame,12480,"use the full 150 ms from the .11 s edit");
  ui.context.currentTime=.19;ui.tick();await settle();
  const lastOld=ui.starts.length-1;
  assert(ui.starts[lastOld]!.when+ui.starts[lastOld]!.duration>.3);
  ui.context.currentTime=.26;ui.tick();await settle();
  assert.deepEqual(ui.stops,[]);
  ui.complete(5,"b",application.applicationFrame);await settle();
  const firstNew=ui.starts[lastOld+1]!;
  assert(Math.abs(ui.stopTimes.get(lastOld)!-firstNew.when)<1e-9);
  assert(Math.abs(firstNew.when-firstNew.offset-.26)<1e-9);
  await ui.transport.destroy();
});

test("a tempo reset completes a short old margin with adjacent audio before handing over the native slot",async()=>{
  const ui=await responsiveReserve();
  ui.sendState({revision:"revision-2",generation:2,durationSeconds:11});await settle();
  ui.candidateReady(0,2);await settle();
  assert.equal(ui.requests.length,4);
  assert(!ui.requests[3]!.aborted);
  ui.context.currentTime=.155;ui.tick();await settle();
  ui.complete(3);await settle();
  assert.equal(ui.requests[4]!.body.revision,"revision-1");
  assert.equal(ui.requests[4]!.body.startSeconds,.35);
  ui.complete(4);await settle();
  const application=ui.requests[5]!.body;
  assert.equal(application.applyGeneration,2);
  assert.equal(application.revision,"revision-2");
  assert(application.applicationFrame<=Math.round((.155+.15)*48000));
  assert.equal(ui.debug().highWater.pendingDemands,1);
  ui.complete(5,"b",application.applicationFrame);await settle();
  await ui.transport.destroy();
});

test("a live revision cancels an idle packet and applies at the scheduled old boundary", async () => {
  const ui=await responsiveReserve();
  ui.sendState({revision:"revision-2",generation:2});await settle();
  ui.candidateReady(0,2);await settle();
  assert(ui.requests[3]!.aborted);
  const application=ui.requests[4]!.body;
  assert.equal(application.applyGeneration,2);
  assert.equal(application.applicationFrame,10800);
  assert(application.transportEpoch>ui.requests[3]!.body.transportEpoch);
  ui.complete(4,"b",application.applicationFrame);await settle();
  ui.context.currentTime=.16;ui.tick();await settle();
  assert(ui.starts.some(source=>Math.abs(source.when-.225)<1e-9));
  assert.deepEqual(ui.stops,[]);
  ui.context.currentTime=.23;ui.tick();await settle();
  assert.equal(ui.transport.getSnapshot().revision,"revision-2");
  await ui.transport.destroy();
});

test("coalescing a trim prevents idle reads without blocking committed maintenance", async () => {
  const ui=await player();
  ui.element("play").fire("click");await settle();
  ui.complete(0);await settle();ui.complete(1);await settle();
  ui.setMixPending(true);
  ui.context.currentTime=.075;ui.tick();await settle();
  assert(Math.abs(ui.requests[2]!.body.endSeconds-.225)<1e-9);
  ui.complete(2);await settle();
  assert.equal(ui.requests.length,3);
  const change=ui.transport.applyMix(0,[]);await settle();
  assert.equal(ui.mixes.length,1,"apply directly at the retained native cursor");
  ui.completeMix(0,10800,"b");await settle();ui.complete(3,"b");await change;
  ui.setMixPending(false);
  await ui.transport.destroy();
});

test("Canvas trims can use the native cursor without fetching surplus or seeking back", async () => {
  const ui=await player();
  ui.sendState({canvas:{}});
  await ui.transport.play(); await settle();
  ui.setMixPending(true);
  ui.complete(0); await settle(); ui.complete(1); await settle();
  assert.equal(ui.requests.length,2);
  const change=ui.transport.applyMix(0,[]); await settle();
  assert.equal(ui.mixes.length,1,"apply directly at the end of the old queue");
  ui.completeMix(0,7200); await settle();
  assert.equal(ui.requests[2]!.body.startSeconds,.15);
  ui.complete(2,"b"); await change; await settle();
  ui.setMixPending(false);
  ui.context.currentTime=.075; ui.tick(); await settle();
  assert.equal(ui.starts[2]!.when,.15);
  assert.deepEqual(ui.stops,[]);
  await ui.transport.destroy();
});

test("a loop or pause drops idle work, while normal playback promotes it without a second request", async () => {
  for (const action of ["loop","pause","advance"]) {
    const ui=await responsiveReserve();
    if (action==="pause") {
      ui.transport.pause();
      assert.equal(ui.transport.getSnapshot().playing,false);
    } else if (action==="loop") {
      ui.transport.setLoop({start:0,end:.15});await settle();
      assert.equal(ui.transport.getSnapshot().loop.end,.15);
      assert.equal(ui.requests.length,4,"the loop is already resident");
    } else {
      ui.context.currentTime=.15;ui.tick();await settle();
      assert.equal(ui.requests.length,4,"reuse the adjacent pending delivery");
      ui.complete(3);await settle();
      assert(ui.starts.some(source=>Math.abs(source.when-.25)<1e-9));
    }
    assert.equal(ui.requests[3]!.aborted,action!=="advance");
    assert(ui.debug().highWater.pendingDemands<=1);
    await ui.transport.destroy();
  }
});

test("mix changes discard idle or decoded surplus and explicitly rebase before accepting the new take", async () => {
  for (const inFlight of [true,false]) {
    const ui=await responsiveReserve();
    if(!inFlight){ui.complete(3);await settle();}
    const change=ui.transport.applyMix(0,[]);await settle();
    assert.equal(ui.requests[3]!.aborted,inFlight);
    assert.equal(ui.mixes.length,0);
    const rebase=ui.requests[4]!.body;
    assert(Math.abs(rebase.endSeconds-.225)<1e-9);
    assert(rebase.transportEpoch>ui.requests[3]!.body.transportEpoch);
    ui.complete(4,"c");await settle();
    ui.completeMix(0,10800,"b");await settle();
    assert(Math.abs(ui.requests[5]!.body.startSeconds-.225)<1e-9);
    ui.complete(5,"b");await change;await settle();
    ui.context.currentTime=.16;ui.tick();await settle();
    assert(ui.starts.some(source=>Math.abs(source.when-.225)<1e-9));
    ui.context.currentTime=.23;ui.tick();await settle();
    assert.equal(ui.transport.getSnapshot().takeId,"sha256:"+"b".repeat(64));
    assert.deepEqual(ui.stops,[]);
    await ui.transport.destroy();
  }
});

test("a slow mix uses cached old PCM only until the matching new frame is decoded",async()=>{
  const ui=await responsiveReserve();
  ui.complete(3);await settle();
  const change=ui.transport.applyMix(0,[]);await settle();
  for (const time of [.16,.198]) {
    ui.context.currentTime=time;ui.tick();await settle();
    assert.equal(ui.requests.length,5,"old delivery cannot take the live command slot");
    const tail=ui.starts.at(-1)!;
    assert(tail.when+tail.duration<=time+.15+1e-9);
  }
  ui.complete(4,"c");await settle();
  ui.completeMix(0,10800,"b");await settle();
  ui.context.currentTime=.245;ui.tick();await settle();
  assert.deepEqual(ui.stops,[]);
  assert.equal(ui.transport.getSnapshot().takeId,"sha256:"+"a".repeat(64));
  const lastOld=ui.starts.length-1;
  assert(ui.starts[lastOld]!.when+ui.starts[lastOld]!.duration>.3);
  ui.complete(5,"b");await change;await settle();
  const firstNew=ui.starts[lastOld+1]!;
  assert(Math.abs(ui.stopTimes.get(lastOld)!-firstNew.when)<1e-9);
  assert(firstNew.when>=.245 && Math.abs(firstNew.when-firstNew.offset-.225)<1e-9);
  ui.context.currentTime=firstNew.when+.001;ui.tick();await settle();
  assert.equal(ui.transport.getSnapshot().takeId,"sha256:"+"b".repeat(64));
  assert(ui.debug().highWater.scheduledSources<=4);
  await ui.transport.destroy();
});

test("a mix never replays consumed frames after the final bridge source retires",async()=>{
  for (const extraPacket of [false,true]) {
    const ui=await responsiveReserve();
    if(extraPacket){ui.complete(3);await settle();}
    const change=ui.transport.applyMix(0,[]);await settle();
    ui.context.currentTime=.16;ui.tick();await settle();
    ui.complete(4,"c");await settle();
    ui.completeMix(0,10800,"b");await settle();
    for (const time of [.198,.29,.36]) {ui.context.currentTime=time;ui.tick();await settle();}
    const end=extraPacket ? .35 : .25;
    assert.equal(ui.transport.currentTime(),end);
    const count=ui.starts.length;
    ui.complete(5,"b");await change;await settle();
    if (extraPacket) {
      assert.equal(ui.starts.length,count);
      assert(Math.abs(ui.requests[6]!.body.startSeconds-end)<1e-9);
    } else {
      assert.equal(ui.starts[count]!.when,.36);
      assert(Math.abs(ui.starts[count]!.offset-(end-.225))<1e-9);
    }
    await ui.transport.destroy();
  }
});

test("a drained rebase compares integer native frames despite addition rounding",async()=>{
  const ui=await responsiveReserve();
  ui.context.currentTime=.075+188/48000;
  const change=ui.transport.applyMix(0,[]);await settle();
  const frame=Math.round(ui.requests[4]!.body.endSeconds*48000);
  assert.equal(frame,10988);
  for(const time of [.16,.198]){ui.context.currentTime=time;ui.tick();await settle();}
  ui.complete(4,"c");await settle();
  ui.completeMix(0,frame,"b");await settle();
  ui.context.currentTime=.29;ui.tick();await settle();
  assert.equal(ui.transport.currentTime(),.25);
  const count=ui.starts.length;
  ui.complete(5,"b");await change;await settle();
  assert.equal(Math.round(ui.starts[count]!.offset*48000),12000-frame,
    "frames already heard on the old mix must not play twice");
  await ui.transport.destroy();
});

test("a live edit schedules remaining old frames before the new decode finishes",async()=>{
  const ui=await responsiveReserve();
  ui.context.currentTime=.11;
  ui.sendState({revision:"revision-2",generation:2});await settle();
  ui.candidateReady(0,2);await settle();
  const application=ui.requests[4]!.body;
  assert.equal(application.applicationFrame,12000);
  const last=ui.starts.at(-1)!;
  assert(Math.abs(last.when-.225)<1e-9);
  assert(Math.abs(last.when+last.duration-.25)<1e-9);
  ui.context.currentTime=.235;ui.tick();await settle();
  ui.complete(4,"b",application.applicationFrame);await settle();
  assert(ui.starts.some(source=>Math.abs(source.when-.25)<1e-9));
  assert.deepEqual(ui.stops,[]);
  await ui.transport.destroy();
});

test("a live seek keeps the adjacent response the engine is already producing, with bounded cancellation",async()=>{
  for (const action of ["ready","seek","pause","timeout"]) {
    const ui=await responsiveReserve();
    const first=ui.transport.seek(3);await settle();
    assert.equal(ui.requests.length,4);
    if (action==="pause") {
      ui.transport.pause();await first;
      assert.equal(ui.requests.length,4);
      assert(ui.requests[3]!.aborted);
    } else {
      const superseding=action==="seek" ? ui.transport.seek(4) : undefined;
      if(action==="ready")ui.complete(3);
      if(action==="timeout")await new Promise(resolve=>setTimeout(resolve,100));
      await settle();
      assert.equal(ui.requests[3]!.aborted,action!=="ready");
      assert.equal(ui.requests.length,5);
      assert.equal(ui.requests[4]!.body.startSeconds,superseding?4:3);
      assert(ui.requests[4]!.body.transportEpoch>ui.requests[3]!.body.transportEpoch);
      ui.complete(4,"b");await Promise.all([first,superseding]);await settle();
      assert.equal(ui.transport.currentTime(),superseding?4:3);
    }
    assert(ui.debug().highWater.pendingDemands<=1);
    await ui.transport.destroy();
  }
});

test("an immediate post-seek trim uses the live cursor without a second cold seek",async()=>{
  const ui=await responsiveReserve();
  ui.complete(3);await settle();
  const move=ui.transport.seek(3);await settle();
  ui.complete(4,"b");await move;await settle();ui.complete(5,"b");await settle();
  ui.context.currentTime=.18;ui.tick();await settle();
  const fill=ui.requests[6]!.body;
  assert(Math.abs(fill.endSeconds-3.238)<1e-9,"the 12 ms seek transition shares the 150 ms cap");
  ui.complete(6,"b");await settle();
  const change=ui.transport.applyMix(0,[]);await settle();
  assert.equal(ui.mixes.length,1);
  assert.equal(ui.requests.length,7);
  ui.completeMix(0,Math.round(fill.endSeconds*48000),"c");await settle();
  ui.complete(7,"c");await change;
  await ui.transport.destroy();
});

test("a long seek uses only adjacent cached frames while the old take is audible",async()=>{
  const ui=await responsiveReserve();
  ui.complete(3);await settle();
  const move=ui.transport.seek(3);await settle();
  for(const time of [.16,.198,.24]) {
    ui.context.currentTime=time;ui.tick();await settle();
    assert.equal(ui.requests.length,5);
    assert(Math.abs(ui.transport.currentTime()-time)<1e-9);
    assert.deepEqual(ui.stops,[]);
  }
  assert.equal(ui.requests[4]!.body.startSeconds,3);
  const lastOld=ui.starts.length-1;
  ui.complete(4,"b");await move;await settle();
  assert.equal(ui.transport.getSnapshot().takeId,"sha256:"+"b".repeat(64));
  const replacement=ui.starts[lastOld+1]!;
  assert.equal(replacement.offset,0);
  assert.equal(replacement.when,.252);
  assert.equal(ui.stopTimes.get(lastOld),replacement.when+.003);
  assert(Math.abs(ui.starts[lastOld]!.when-.25)<1e-9,"the short intervening fragment must still play");
  assert.equal(ui.stopTimes.has(lastOld-1),false);
  assert(ui.debug().highWater.scheduledSources<=4);
  await ui.transport.destroy();
});

test("Interactive seeks preserve scheduled audio until the latest take is decoded", async () => {
  const ui = await player();
  await settle();
  ui.element("play").fire("click");
  await settle(); ui.complete(0); await settle();
  const stops = ui.stops.length;
  const firstSeek = ui.requests.length;
  ui.element("scrubber").value = "7";
  ui.element("scrubber").fire("input");
  await settle();
  assert.equal(ui.requests[firstSeek]!.body.startSeconds, 7);
  assert.equal(ui.stops.length, stops);
  ui.element("scrubber").value = "5";
  ui.element("scrubber").fire("input");
  await settle();
  const latest = ui.requests.length - 1;
  assert(ui.requests[firstSeek]!.aborted);
  ui.complete(firstSeek,"b"); ui.complete(latest,"c"); await settle();
  assert(ui.stops.length > stops);
  ui.tick();
  assert.equal(ui.element("elapsed").textContent,"00:05.000");
  const beforeReplay = ui.requests.length;
  ui.element("replay").fire("click"); await settle();
  assert.equal(ui.requests.length,beforeReplay,"resident replay uses the same take without another native demand");
  ui.element("scrubber").value = "0";
  ui.element("scrubber").fire("input"); await settle();
  assert.equal(ui.requests.at(-1)!.body.startSeconds,0,"ordinary seek cannot use another take's origin PCM");
  assert.equal(ui.transport.getSnapshot().mode,"interactive");
});


test("Interactive resident loops retain adjacency and keep retiring sources inside the cap", async () => {
  const ui = await player();
  ui.element("loop-enabled").checked = true;
  ui.element("loop-start").value = "0";
  ui.element("loop-end").value = "0.05";
  assert.equal(ui.element("loop-enabled").checked,true);
  ui.element("play").fire("click"); await settle();
  ui.complete(0); await settle();
  assert(ui.starts.length >= 2);
  for (let i=1;i<ui.starts.length;i++) {
    assert(Math.abs(ui.starts[i]!.when-ui.starts[i-1]!.when-ui.starts[i-1]!.duration)<1e-9);
  }
  assert.equal(ui.requests.length,1,"resident loop reuses the same take without DSP");
  ui.element("replay").fire("click"); await settle();
  assert(ui.debug().usage.scheduledSources <= 4);
  ui.context.currentTime += .004; ui.tick(); await settle();
  assert(ui.debug().usage.scheduledSources <= 4);
});


test("Interactive candidate preparation keeps old maintenance running and joins the native application frame", async () => {
  const ui = await player();
  ui.element("play").fire("click"); await settle();
  ui.complete(0); await settle(); ui.complete(1); await settle();
  ui.sendState({revision:"revision-2", generation:2}); await settle();
  assert.equal(ui.candidates.length, 1);
  assert.equal(ui.candidates[0]!.body.action, "prepare");
  ui.context.currentTime = .05; ui.tick(); await settle();
  assert.equal(ui.requests[2]!.body.revision, "revision-1");
  assert.equal(ui.requests[2]!.body.startSeconds, .15);
  ui.complete(2); await settle();
  const stops = ui.stops.length;
  ui.candidateReady(0, 2); await settle();
  const application = ui.requests.length - 1;
  assert.equal(ui.requests[application]!.body.applyGeneration, 2);
  assert.equal(ui.requests[application]!.body.revision, "revision-2");
  ui.complete(application, "b", 9600); await settle();
  assert.equal(ui.stops.length, stops, "application preserves already scheduled old audio");
  ui.context.currentTime = .15; ui.tick(); await settle();
  ui.context.currentTime = .2; ui.tick(); await settle();
  const newStart = ui.starts.find(start => Math.abs(start.when - .2) < 1e-9);
  assert(newStart, `replacement joins the old PCM at the native application boundary: ${JSON.stringify({starts:ui.starts, requests:ui.requests.map(request => request.body), status:ui.element("status-detail").textContent})}`);
  assert.equal(newStart.offset, 0);
  assert.equal(ui.stops.length, stops);
  assert(ui.debug().usage.pendingDemands <= 1);
  assert(ui.debug().usage.scheduledSources <= 4);
});

test("Interactive commit defers the latest seek until native revision ownership is adopted", async () => {
  const ui = await player();
  ui.element("play").fire("click"); await settle();
  ui.complete(0); await settle(); ui.complete(1); await settle();
  ui.sendState({revision:"revision-2",generation:2}); await settle();
  ui.candidateReady(0,2); await settle();
  const applying = ui.requests.length - 1;
  assert.equal(ui.requests[applying]!.body.applicationFrame,7200);
  for (const destination of [1,2]) {
    ui.element("scrubber").value = String(destination); ui.element("scrubber").fire("input");
  }
  await settle();
  assert.equal(ui.requests.length, applying + 1, "transport cannot race the native commit");
  assert.equal(ui.requests[applying]!.aborted,false);
  ui.complete(applying,"b",7200); await settle();
  const seek = ui.requests.length - 1;
  assert.equal(ui.requests[seek]!.body.revision,"revision-2");
  assert.equal(ui.requests[seek]!.body.startSeconds,2);
  ui.complete(seek,"c"); await settle(); ui.tick();
  assert.equal(ui.element("elapsed").textContent,"00:02.000");
  assert.equal(ui.element("playing-revision").textContent,"revision-2");
});

test("Interactive edits during resident loops apply at an explicit wrap boundary", async () => {
  const ui = await player();
  ui.element("loop-enabled").checked = true;
  ui.element("loop-start").value = "0"; ui.element("loop-end").value = ".05";
  ui.element("play").fire("click"); await settle(); ui.complete(0); await settle();
  assert.equal(ui.requests.length,1);
  ui.sendState({revision:"revision-2",generation:2}); await settle();
  ui.candidateReady(0,2); await settle();
  const applying = ui.requests.length - 1;
  assert.equal(ui.requests[applying]!.body.applyGeneration,2);
  assert.equal(ui.requests[applying]!.body.applicationFrame,0, "native rebases at the resident loop's next origin");
  ui.complete(applying,"b",0); await settle();
  const oldStarts = ui.starts.length;
  ui.context.currentTime = .025; ui.tick(); await settle();
  assert.equal(ui.requests.length,applying+1,"loop adoption reuses the accepted new origin payload");
  assert(ui.starts.length > oldStarts);
  assert(Math.abs(ui.starts[oldStarts]!.when - .15) < 1e-9);
  assert.equal(ui.starts[oldStarts]!.offset,0);
  assert(ui.debug().usage.scheduledSources <= 4);
});


test("Interactive accepted revision survives an audio-transfer failure and recovers on the new owner", async () => {
  const ui = await player();
  ui.element("play").fire("click");
  await settle();
  ui.complete(0);
  await settle();
  ui.complete(1);
  await settle();
  ui.sendState({revision:"revision-2"});
  await settle();
  ui.candidateReady(0, 2);
  await settle();
  const commit = ui.requests.length - 1;
  assert.equal(ui.requests[commit]!.body.applyGeneration, 2);
  ui.failedAudio.add(commit);
  ui.complete(commit, "b", 7200);
  await settle();
  const recovery = ui.requests.at(-1)!;
  assert.equal(recovery.body.revision, "revision-2");
  assert.equal(recovery.body.applyGeneration, undefined);
  assert.equal(recovery.body.startSeconds, 0);
  assert.equal(ui.stops.length, 0, "old scheduled audio bridges the recovery");
  ui.complete(ui.requests.length - 1, "c");
  await settle();
  assert.equal(ui.element("playing-revision").textContent, "revision-2");
  assert.equal(ui.element("status-label").textContent, "Playing");
});


test("Interactive lost application response reconciles its receipt before requesting more audio", async () => {
  const ui = await player();
  ui.element("play").fire("click");
  await settle(); ui.complete(0);
  await settle(); ui.complete(1);
  await settle(); ui.sendState({revision:"revision-2"});
  await settle(); ui.candidateReady(0, 2);
  await settle();
  const commit = ui.requests.length - 1;
  assert.equal(ui.requests[commit]!.body.applyGeneration, 2);
  ui.requests[commit]!.reject(new Error("Response lost"));
  await settle();
  assert.equal(ui.candidates[1]!.body.action, "status");
  assert.equal(ui.requests.length, commit + 1, "no speculative request against uncertain ownership");
  ui.candidateApplied(1, 2);
  await settle();
  assert.equal(ui.requests.at(-1)!.body.revision, "revision-2");
  assert.equal(ui.requests.at(-1)!.body.applyGeneration, undefined);
  ui.complete(ui.requests.length - 1, "c");
  await settle();
  assert.equal(ui.element("playing-revision").textContent, "revision-2");
});


test("Interactive device-frame rounding keeps short native buffers advancing without false completion", async () => {
  const ui = await player({nativeSampleRate:48_000,deviceSampleRate:44_100,decodedFrameAdjustment:-1});
  ui.element("play").fire("click");
  await settle();
  let completed = 0;
  for (let tick = 0; tick < 90; tick++) {
    for (let count = 0; count < 4 && completed < ui.requests.length; count++) {
      ui.complete(completed++);
      await settle();
    }
    ui.context.currentTime += .033;
    ui.tick();
    await settle();
    assert.notEqual(ui.element("status-label").textContent,"Complete");
  }
  assert(ui.starts.length > 30);
  assert(Number(ui.element("scrubber").value) > 2.5);
  for (let index = 1; index < completed; index++) {
    const previous = ui.requests[index-1]!.body;
    assert(Math.abs(ui.requests[index]!.body.startSeconds - Math.round(previous.endSeconds*48000)/48000) < 1/48000);
  }
  assert(ui.debug().highWater.scheduledSources <= 4);
});


test("Interactive paused saves prepare the new revision without starting audio", async () => {
  const ui = await player();
  ui.element("play").fire("click");
  await settle(); ui.complete(0);
  await settle(); ui.complete(1);
  await settle(); ui.element("play").fire("click");
  await settle();
  const starts = ui.starts.length;
  ui.sendState({revision:"revision-2"});
  await settle(); ui.candidateReady(0, 2);
  await settle();
  ui.complete(ui.requests.length-1, "b", 0);
  await settle();
  assert.equal(ui.starts.length, starts);
  assert.equal(ui.element("playing-revision").textContent,"revision-2");
  assert.equal(ui.element("status-label").textContent,"Paused");
  ui.element("play").fire("click");
  await settle();
  assert(ui.starts.length > starts);
});


test("waveform playback starts at the selected point and replaces an active loop with one seek", async () => {
  const ui=await player({loopBuffers:true});
  ui.transport.setLoop({start:1.25,end:1.31},{playFromStart:true});await settle();
  assert.equal(ui.transport.getSnapshot().playing,true);
  assert.equal(ui.requests.length,1);
  assert.equal(ui.requests[0]!.body.startSeconds,1.25);
  ui.complete(0);await settle();
  assert.ok(ui.starts.length>=2);
  // Two full repeats followed by a partial one at the lookahead boundary.
  assert.deepEqual(ui.starts.slice(0,2).map(s=>[s.when,s.offset,s.duration]),[[0,0,.06],[.06,0,.06]]);
  assert.ok(ui.starts.every(s=>s.offset+s.duration<=.06+1e-9));
  ui.transport.setLoop({start:2.5,end:2.75},{playFromStart:true});await settle();
  assert.equal(ui.requests.length,2);
  assert.equal(ui.requests[1]!.body.startSeconds,2.5);
  ui.complete(1);await settle();
  assert.ok(ui.transport.getSnapshot().position>=2.5);
  await ui.transport.destroy();
});

test("Interactive fractional loop endpoints consume their final device frame", async () => {
  const ui = await player({nativeSampleRate:48_000,deviceSampleRate:44_100,decodedFrameAdjustment:-1});
  ui.element("loop-start").value="0";
  ui.element("loop-end").value="0.05001";
  ui.element("loop-enabled").checked=true;
  ui.element("play").fire("click");
  await settle(); ui.complete(0);
  await settle();
  for(let tick=0;tick<15;tick++) {
    ui.context.currentTime+=.025;ui.tick();await settle();
  }
  assert.equal(ui.element("status-label").textContent,"Playing");
  assert(ui.starts.length>8);
  assert.equal(ui.requests.length,1,"resident fractional loops require no new native work");
  assert(ui.debug().highWater.scheduledSources<=4);
});

test("Interactive loop rounding never replays an extra device frame at its endpoint", async () => {
  const ui = await player({nativeSampleRate:48_000,deviceSampleRate:44_100,decodedFrameAdjustment:-1});
  ui.element("loop-start").value="0";ui.element("loop-end").value="0.05001";
  ui.element("loop-enabled").checked=true;ui.element("play").fire("click");
  await settle();ui.complete(0);await settle();
  const decodedFrames=Math.round(.075*44_100)-1;
  const loopEndFrame=Math.round(.05001/.075*decodedFrames);
  for(let i=0;i<20;i++){ui.context.currentTime+=.017;ui.tick();await settle();}
  assert(ui.starts.filter(s=>s.offset===0).length>=5,"several complete resident wraps are exercised");
  for(const s of ui.starts)assert(Math.round((s.offset+s.duration)*44_100)<=loopEndFrame,
    "rounding consumed the endpoint; an additional one-sample source must not replay it");
  for(let i=1;i<ui.starts.length;i++)assert(Math.abs(ui.starts[i]!.when-ui.starts[i-1]!.when-ui.starts[i-1]!.duration)<1e-9,
    "fractional loop wraps retain a contiguous audio clock");
});


test("Interactive loop de-click envelopes span scheduling fragments", async () => {
  const ui=await player();
  ui.element("loop-start").value="0";ui.element("loop-end").value="0.0505";
  ui.element("loop-enabled").checked=true;ui.element("play").fire("click");
  await settle();ui.complete(0);await settle();
  ui.context.currentTime=.01;ui.tick();await settle();
  const wrap=.1515,fadeStart=wrap-.003;
  const lastFull=ui.starts.find(s=>s.when<fadeStart&&s.when+s.duration>fadeStart)!;
  assert(lastFull,"the lead cap splits the last three milliseconds before the wrap");
  const ramps=lastFull.source.gain!.events;
  assert(ramps.some(e=>(e.method==="set"||e.method==="ramp")&&Math.abs(e.at-fadeStart)<1e-9&&e.value===1),
    "fade-out begins three milliseconds before the loop boundary, in the preceding fragment");
  const last=ramps.find(e=>e.method==="ramp"&&Math.abs(e.at-(lastFull.when+lastFull.duration))<1e-9);
  assert(last&&Math.abs(last.value!-.5)<1e-8,"fade reaches half gain at the split without jumping to zero");
  const remainder=ui.starts.find(s=>Math.abs(s.when-.15)<1e-9)!;
  assert(remainder.source.gain!.events.some(e=>e.method==="set"&&Math.abs(e.at-.15)<1e-9&&Math.abs(e.value!-.5)<1e-8),
    "the final fragment continues the same envelope instead of restarting at full gain");
  assert(remainder.source.gain!.events.some(e=>e.method==="ramp"&&Math.abs(e.at-wrap)<1e-9&&e.value===0));
});


test("transport destruction cancels audio demand and rejects late state without reactivation", async () => {
  const ui = await player();
  void ui.transport.listenRendered();
  await settle();
  ui.complete(0);
  await settle();
  ui.context.currentTime = 1.9;
  ui.tick();
  await settle();
  const starts = ui.starts.length;
  await ui.transport.destroy();
  assert.equal(ui.context.state, "closed");
  assert.deepEqual(ui.cleanup(), {released:1, eventsClosed:1, timerCleared:true});
  assert.ok(ui.stops.length > 0);
  ui.sendState({revision:"late-revision"});
  await ui.transport.play();
  await ui.transport.seek(4);
  await ui.transport.destroy();
  ui.tick();
  await settle();
  assert.equal(ui.starts.length, starts);
  assert.equal(ui.cleanup().released, 1);
  assert.ok(ui.requests.slice(1).every(request => request.aborted));
});

test('Interactive mix acknowledges before deferred Play and rejects malformed responses until state recovery',async()=>{
  const ui=await player();
  const request=ui.transport.applyMix(0,[{kind:'bus',id:'main',trimDb:-6,mute:false,solo:false}]);await settle();
  assert.equal(ui.mixes.length,1);assert.equal(ui.requests.length,0);
  await ui.transport.play();assert.equal(ui.requests.length,0,'Play waits for the accepted mix');
  ui.completeMix(0);const accepted=await request;await settle();assert.equal(accepted.mixState.generation,1);
  assert.equal(ui.requests.length,1);ui.complete(0,'b');await settle();
  ui.transport.pause();await settle();
  const bad=ui.transport.readMix();const failure=assert.rejects(bad,/identity mismatch/);await settle();
  ui.mixes[1]!.resolve({ok:true,json:async()=>({ok:true,revision:'wrong'})});await failure;await settle();
  const count=ui.requests.length;await ui.transport.play();await settle();assert.equal(ui.requests.length,count);
  const recovery=ui.transport.readMix();await settle();ui.completeMix(2,0,'b',1);await recovery;
  await ui.transport.play();await settle();assert.ok(ui.transport.getSnapshot().playing);
  await ui.transport.destroy();
});

test('Interactive live mix bridges the old take to the exact native cursor without stopping queued audio',async()=>{
  const ui=await player();
  ui.element('play').fire('click');await settle();ui.complete(0);await settle();ui.complete(1);await settle();
  const stops=ui.stops.length,request=ui.transport.applyMix(0,[{kind:'bus',id:'main',trimDb:-6,mute:false,solo:false}]);await settle();
  assert.equal(ui.mixes.length,1);const boundary=ui.requests[1]!.body.endSeconds;ui.completeMix(0,Math.round(boundary*48000));await settle();
  assert.equal(ui.requests[2]!.body.startSeconds,boundary);ui.complete(2,'b');await request;await settle();
  assert.equal(ui.stops.length,stops);assert.equal(ui.transport.getSnapshot().takeId,'sha256:'+'a'.repeat(64),'audible identity stays old until its boundary');
  ui.context.currentTime=.13;ui.tick();await settle();ui.context.currentTime=.176;ui.tick();await settle();
  assert.equal(ui.transport.getSnapshot().takeId,'sha256:'+'b'.repeat(64));
  assert(ui.debug().usage.scheduledSources<=4);
  for(let i=1;i<ui.starts.length;i++)assert(Math.abs(ui.starts[i]!.when-ui.starts[i-1]!.when-ui.starts[i-1]!.duration)<1e-9,'mix does not introduce a queue gap');
  await ui.transport.destroy();
});

test('Interactive reset leaves room to demand audio before a fragmented take drains',async()=>{
  const ui=await player();
  ui.element('play').fire('click');await settle();ui.complete(0);await settle();ui.complete(1);await settle();
  const reset=ui.transport.applyMix(0,[]);await settle();ui.completeMix(0,7200);await settle();
  ui.context.currentTime=.058;ui.complete(2,'b');await reset;await settle();
  for(const time of [.064,.098,.162]){ui.context.currentTime=time;ui.tick();await settle();}
  assert.equal(ui.requests.length,4,'next native request starts while 88 ms of old audio remains');
  // A 70 ms render/transfer still finishes before the scheduled take ends.
  ui.context.currentTime=.232;ui.complete(3,'b');await settle();
  for(let i=1;i<ui.starts.length;i++)assert(Math.abs(ui.starts[i]!.when-ui.starts[i-1]!.when-ui.starts[i-1]!.duration)<1e-9,'reset playback remains contiguous');
  assert(ui.debug().highWater.scheduledSources<=4);
  await ui.transport.destroy();
});

test('Interactive mix rebases cached loops under the old mix and adopts at a loop boundary',async()=>{
 for(const loopEnd of [.05,.01]){
  const ui=await player();ui.element('loop-enabled').checked=true;ui.element('loop-start').value='0';ui.element('loop-end').value=String(loopEnd);
  ui.element('play').fire('click');await settle();ui.complete(0);await settle();
  const request=ui.transport.applyMix(0,[{kind:'bus',id:'main',trimDb:0,mute:true,solo:false}]);await settle();
  assert.equal(ui.mixes.length,0,'native cursor is rebased before a mix command');assert(Math.abs(ui.requests[1]!.body.endSeconds-loopEnd)<1e-9);
  ui.complete(1,'c');await settle();assert.equal(ui.mixes.length,1);ui.completeMix(0,Math.round(loopEnd*48000));await settle();
  assert.equal(ui.requests[2]!.body.startSeconds,0);ui.complete(2,'b');await request;await settle();
  ui.context.currentTime=.13;ui.tick();await settle();ui.context.currentTime=.151;ui.tick();await settle();
  assert.equal(ui.transport.getSnapshot().takeId,'sha256:'+'b'.repeat(64));assert(ui.debug().usage.scheduledSources<=4);
  await ui.transport.destroy();
 }
});

test('a newer authored revision does not invalidate an accepted mix on the still-active native owner',async()=>{
  const ui=await player();
  ui.element('play').fire('click');await settle();ui.complete(0);await settle();ui.complete(1);await settle();
  const stops=ui.stops.length;
  const request=ui.transport.applyMix(0,[{kind:'bus',id:'main',trimDb:0,mute:true,solo:false}]);await settle();
  assert.equal(ui.mixes.length,1);
  ui.sendState({revision:'revision-2',generation:2});await settle();
  assert.equal(ui.candidates.length,0,'candidate waits for the in-flight mix');
  const boundary=ui.requests[1]!.body.endSeconds;
  ui.completeMix(0,Math.round(boundary*48000));await settle();
  assert.equal(ui.requests[2]!.body.revision,'revision-1','accepted mix completes on its active native owner');
  ui.complete(2,'b');const accepted=await request;await settle();
  assert.equal(accepted.revision,'revision-1');assert.equal(ui.transport.getSnapshot().playing,true);
  assert.equal(ui.stops.length,stops,'a newer source snapshot is not an uncertain native acknowledgement');
  ui.context.currentTime=.13;ui.tick();await settle();ui.context.currentTime=.176;ui.tick();await settle();
  assert.equal(ui.transport.getSnapshot().takeId,'sha256:'+'b'.repeat(64));
  await new Promise(resolve=>setTimeout(resolve,5));await settle();
  assert.equal(ui.candidates[0]!.body.revision,'revision-2','latest authored revision still proceeds after the mix handoff');
  await ui.transport.destroy();
});


for (const listeningPolicy of ["responsive", "stable"] as const) test(`${listeningPolicy} sub-tick loops batch native PCM within queue bounds at all rates`,async()=>{
 for(const nativeSampleRate of [44100,48000,96000])for(const duration of [.01,1/nativeSampleRate]){
  const ui=await player({nativeSampleRate,deviceSampleRate:44100});
  assert.equal(ui.transport.selectListeningPolicy(listeningPolicy),true);
  ui.element('loop-start').value='0';ui.element('loop-end').value=String(duration);ui.element('loop-enabled').checked=true;
  ui.element('play').fire('click');await settle();ui.complete(0);await settle();
  for(let i=0;i<20;i++){ui.context.currentTime+=.033;ui.tick();await settle();
   assert(ui.transport.currentTime()>=0&&ui.transport.currentTime()<=duration);
  }
  assert(ui.starts.length>5);assert(ui.starts.some(row=>row.source.loop));
  for(let i=1;i<ui.starts.length;i++)assert(Math.abs(ui.starts[i]!.when-ui.starts[i-1]!.when-ui.starts[i-1]!.duration)<1e-9,'short loops have contiguous scheduling');
  for(const row of ui.starts.filter(row=>row.source.loop)){
   const period=row.source.loopEnd!-row.source.loopStart!;
   assert(Math.abs(row.duration/period-Math.round(row.duration/period))<1e-7);
   assert(row.duration<=.1+1e-9);
   const envelope=row.source.gain!.events.find(e=>e.method==='curve')!;
   assert(envelope.curve!.length<=4411);assert.equal(envelope.curve![0],0);assert.equal(envelope.curve!.at(-1),0);
   for(let frame=0;frame<envelope.curve!.length;frame++){
    const phase=(frame%Math.round(period*44100))/44100;
    assert(Math.abs(envelope.curve![frame]!-Math.max(0,Math.min(1,phase/.003,(period-phase)/.003)))<1e-7);
   }
  }
  assert.equal(ui.requests.length,1);assert(ui.debug().highWater.scheduledSources<=4);
  ui.transport.pause();assert(ui.stops.length>0);
  assert(ui.starts.some(row=>row.source.gain?.events.some(event=>event.method==='hold')),'pause preserves the current repeated envelope value before fading');
 }
});

test("Interactive lost application and receipt remain visibly uncertain until explicit reconnect", async () => {
  const ui=await player();ui.element("play").fire("click");
  await settle();ui.complete(0);await settle();ui.complete(1);await settle();ui.sendState({revision:"revision-2"});
  await settle();ui.candidateReady(0,2);await settle();const application=ui.requests.length-1;
  ui.requests[application]!.reject(Error("Response lost"));await settle();
  ui.candidates[1]!.resolve({ok:false,json:async()=>({error:{message:"Receipt unavailable"}})});await settle();
  assert.equal(ui.element("status-label").textContent,"Connection interrupted");
  assert.match(ui.element("status-detail").textContent,/could not be confirmed/);
  assert.equal(ui.requests.length,application+1,"uncertain native ownership does not issue speculative audio");
  ui.element("play").fire("click");await settle();assert.equal(ui.candidates[2]!.body.action,"status");
  ui.candidateApplied(2,2);await settle();assert.equal(ui.requests.at(-1)!.body.revision,"revision-2");
  ui.complete(ui.requests.length-1,"b");await settle();assert.equal(ui.element("playing-revision").textContent,"revision-2");
});

test('a preview arriving while the mix read waits on PCM keeps the old audio playing',async()=>{
  const ui=await player();
  ui.element('play').fire('click');await settle();ui.complete(0);await settle();
  assert.equal(ui.requests.length,2);
  const stops=ui.stops.length;
  const rejected=assert.rejects(ui.transport.readMix(),/mix project was replaced/);
  ui.sendState({revision:'revision-2',generation:2});await settle();
  assert.equal(ui.candidates.length,0);
  ui.complete(1);await rejected;
  await new Promise(resolve=>setTimeout(resolve,5));await settle();
  assert.equal(ui.mixes.length,0,'no native mix command was sent');
  assert.equal(ui.stops.length,stops);
  assert.equal(ui.transport.getSnapshot().playing,true);
  assert.equal(ui.candidates[0]!.body.revision,'revision-2');
  await ui.transport.destroy();
});

test('a refused stale mix snapshot read cannot pause otherwise valid native playback',async()=>{
  const ui=await player();
  ui.element('play').fire('click');await settle();ui.complete(0);await settle();ui.complete(1);await settle();
  const before=ui.transport.getSnapshot(),stops=ui.stops.length;
  const read=ui.transport.readMix(),rejected=assert.rejects(read,{code:'STALE_MIX'});await settle();
  ui.mixes[0]!.resolve({ok:false,status:400,json:async()=>({ok:false,error:{code:'STALE_MIX',message:'mix must address the current ready revision'}})});
  await rejected;await settle();
  assert.equal(ui.transport.getSnapshot().playing,true);assert.equal(ui.transport.getSnapshot().transportEpoch,before.transportEpoch);assert.equal(ui.stops.length,stops);
  const retry=ui.transport.readMix();await settle();ui.completeMix(1,0,'a',0);await retry;assert.equal(ui.transport.getSnapshot().playing,true);
  await ui.transport.destroy();
});


test("Responsive Canvas edits use the shorter native history only on a confirmed preview", async () => {
  const ui = await player();
  ui.sendState({canvas:{}});
  await ui.transport.play(); await settle();
  ui.complete(0); await settle(); ui.complete(1); await settle();
  ui.sendState({revision:"revision-2",canvas:{}}); await settle();
  ui.candidates[0]!.resolve({ok:true,json:async()=>({ok:true,generation:2,responsiveCanvas:true,status:{state:"ready"}})});
  await settle();
  ui.complete(2); await settle();
  const commit = ui.requests.at(-1)!.body;
  assert.equal(commit.responsiveCanvas,true);
  assert.equal(commit.applicationFrame,864);
  ui.context.currentTime=.03; ui.tick(); await settle();
  assert.deepEqual(ui.stops,[]);
  ui.complete(3,"b",commit.applicationFrame,undefined,true); await settle();
  const replacement=ui.starts[2]!;
  assert.ok(Math.abs(replacement.when-replacement.offset-.018)<1e-9);
  ui.context.currentTime=replacement.when+.001; ui.tick(); await settle();
  const mix = await ui.transport.readMix();
  assert.equal(mix.mixState.generation,3);
  assert.equal(ui.mixes.length,0);
  await ui.transport.destroy();
});

test("a slow adjacent packet does not force a full seek reserve for a responsive edit", async () => {
  const ui = await player();
  ui.sendState({canvas:{}});
  await ui.transport.play(); await settle();
  ui.complete(0); await settle();
  ui.context.currentTime=.1; ui.complete(1); await settle();
  ui.sendState({revision:"revision-2",canvas:{}}); await settle();
  ui.candidates[0]!.resolve({ok:true,json:async()=>({ok:true,generation:2,responsiveCanvas:true,status:{state:"ready"}})});
  await settle();
  for(let i=2;i<ui.requests.length && !ui.requests[i]!.body.applyGeneration;i++){
    ui.complete(i); await settle();
  }
  const commit=ui.requests.at(-1)!.body;
  assert.equal(commit.applyGeneration,2);
  assert.ok(commit.applicationFrame/48000<=ui.transport.currentTime()+.163);
  assert.equal(ui.debug().highWater.pendingDemands,1);
  await ui.transport.destroy();
});

test("Canvas keeps a discardable reserve and replaces only unplayed frames after decode", async () => {
  for (const delay of [.01, .04, .09]) {
    const ui=await player();
    ui.sendState({canvas:{}});
    ui.element("play").fire("click");await settle();
    ui.complete(0);await settle();ui.complete(1);await settle();
    assert.equal(ui.requests.length,3);
    assert.equal(ui.requests[2]!.body.startSeconds,.175);
    assert.equal(ui.starts.length,2);
    assert.ok(ui.starts.at(-1)!.when+ui.starts.at(-1)!.duration<=.15+1e-9);
    ui.sendState({revision:"revision-2",canvas:{}});
    await settle();ui.candidateReady(0,2);await settle();
    ui.complete(2);await settle();
    const commit=ui.requests.at(-1)!.body;
    assert.equal(commit.applyGeneration,2);
    assert.equal(commit.applicationFrame,1536);
    ui.context.currentTime=delay;ui.tick();await settle();
    assert.deepEqual(ui.stops,[]);
    ui.complete(3,"b",commit.applicationFrame);await settle();
    const first=ui.starts[2]!;
    assert.ok(first.when>=delay && first.when<.15);
    assert.ok(Math.abs(first.when-first.offset-.032)<1e-9,"a late replacement skips frames already heard");
    if(delay===.01)assert.equal(first.offset,0,"a prompt edit starts at its requested frame");
    ui.context.currentTime=first.when+.001;ui.tick();await settle();
    assert.equal(ui.transport.getSnapshot().revision,"revision-2");
    assert.ok(ui.debug().highWater.scheduledSources<=4);
    await ui.transport.destroy();
  }
});

test("Canvas uses measured packet time for a quick edit and keeps the old queue until decode", async () => {
  for (const delay of [.055,.09]) {
    const ui=await player();
    ui.sendState({canvas:{}});
    ui.transport.setLoop({start:0,end:4});
    await ui.transport.play(); await settle();
    ui.complete(0); await settle();
    ui.context.currentTime=.02; ui.complete(1); await settle();
    ui.sendState({revision:"revision-2",canvas:{}}); await settle();
    ui.candidateReady(0,2); await settle();
    ui.context.currentTime=.04; ui.complete(2); await settle();
    const {applicationFrame,applyGeneration}=ui.requests[3]!.body;
    assert.equal(applyGeneration,2);
    const lead=applicationFrame/48000-ui.context.currentTime;
    assert(lead>=.065 && lead<=.075,"20 ms per 100 ms packet predicts a 70 ms seek");
    ui.context.currentTime+=delay; ui.tick(); await settle();
    assert.deepEqual(ui.stops,[]);
    const firstNew=ui.starts.length;
    ui.complete(3,"b",applicationFrame); await settle();
    const first=ui.starts[firstNew]!;
    assert(first.when>=ui.context.currentTime && first.when<=.15);
    assert(Math.abs(first.when-first.offset-applicationFrame/48000)<1e-9);
    assert(Math.abs(ui.requests[4]!.body.startSeconds-(applicationFrame/48000+.1))<1e-9,
      "the next packet is adjacent even when the replacement was late");
    await ui.transport.destroy();
  }
});

test("a stalled quick Canvas edit catches up with adjacent audio across the old reserve", async () => {
  const ui=await player();
  ui.sendState({canvas:{}});
  ui.transport.setLoop({start:0,end:4});
  await ui.transport.play(); await settle();
  ui.complete(0); await settle();
  ui.context.currentTime=.02; ui.complete(1); await settle();
  ui.sendState({revision:"revision-2",canvas:{}}); await settle();
  ui.candidateReady(0,2); await settle();
  ui.context.currentTime=.04; ui.complete(2); await settle();
  const frame=ui.requests[3]!.body.applicationFrame;
  for(let i=0;i<18;i++) {ui.context.currentTime+=.01; ui.tick(); await settle();}
  assert(ui.transport.currentTime()>frame/48000+.1,"old audio has outlived the first replacement");
  ui.complete(3,"b",frame); await settle();
  assert.equal(Math.round(ui.requests[4]!.body.startSeconds*48000),frame+4800);
  assert.deepEqual(ui.stops,[]);
  ui.context.currentTime+=.02; ui.tick(); await settle();
  const firstNew=ui.starts.length;
  ui.complete(4,"b"); await settle();
  const first=ui.starts[firstNew]!;
  assert.equal(Math.round((first.when-first.offset)*48000),frame+4800);
  assert.equal(Math.max(...ui.stopTimes.values()),first.when);
  assert.equal(Math.round(ui.requests[5]!.body.startSeconds*48000),frame+9600);
  assert.equal(ui.debug().highWater.pendingDemands,1);
  assert(ui.debug().highWater.scheduledSources<=4);
  await ui.transport.destroy();
});

test("Stable Canvas keeps playing through a 180 ms stall without replaying a late edit", async () => {
  const ui=await player();
  ui.sendState({canvas:{}});
  assert.ok(ui.transport.selectListeningPolicy("stable"));
  ui.transport.setLoop({start:0,end:10});
  await ui.transport.play();await settle();
  for(let i=0;i<4;i++){ui.complete(i);await settle();}
  const last=ui.starts.at(-1)!;
  const through=last.when+last.duration;
  assert.ok(through>.25 && through<=.35+1e-9);
  assert.equal(ui.starts.length,4);
  assert.equal(ui.requests.length,5);
  ui.context.currentTime=.01;
  ui.sendState({revision:"revision-2",canvas:{}});
  await settle();ui.candidateReady(0,2);await settle();
  ui.complete(4);await settle();
  const commit=ui.requests[5]!.body;
  assert.equal(commit.applyGeneration,2);
  assert.ok(commit.applicationFrame/48000<.09);
  assert.equal(commit.responsiveCanvas,undefined);
  ui.context.currentTime=.19;
  ui.complete(5,"b",commit.applicationFrame);await settle();
  assert.deepEqual(ui.stops,[]);
  assert.ok(Math.abs(ui.requests[6]!.body.startSeconds-through)<1e-9);
  ui.complete(6,"b");await settle();
  assert.ok(Math.abs(ui.starts[4]!.when-through)<1e-9);
  await ui.transport.destroy();
});

test("Interactive ended notification replenishes lead before the next UI tick", async () => {
  const ui = await player();
  ui.element("play").fire("click");await settle();ui.complete(0);await settle();
  ui.complete(1);await settle();
  assert.equal(ui.requests.length,2);
  const first=ui.starts[0]!;ui.context.currentTime=first.when+first.duration;
  first.source.onended!();await settle();
  assert.equal(ui.requests.length,3,"a freed source refills without waiting for the 33 ms display tick");
  ui.complete(2);await settle();
  assert(ui.debug().highWater.scheduledSources<=4);
  assert(ui.starts.at(-1)!.when+ui.starts.at(-1)!.duration-ui.context.currentTime<=.15+1e-9);
  ui.transport.destroy();
});


test("Stable listening keeps the larger lead bounded and cannot change during playback", async () => {
  for (const nativeSampleRate of [44_100, 48_000, 96_000]) {
    const ui = await player({nativeSampleRate});
    assert.equal(ui.transport.selectListeningPolicy('stable'), true);
    ui.element('play').fire('click'); await settle();
    let completed = 0, maximumLead = 0;
    for (let step = 0; step < 80; step++) {
      while (completed < ui.requests.length) {ui.complete(completed++); await settle();}
      for (const source of ui.starts) {
        assert(source.duration <= .1 + 1/nativeSampleRate);
        const lead=source.when + source.duration - ui.context.currentTime;
        assert(lead <= .35 + 1e-9); maximumLead=Math.max(maximumLead,lead);
      }
      assert.equal(ui.transport.selectListeningPolicy('responsive'),false);
      ui.context.currentTime += .025; ui.tick(); await settle();
    }
    assert(maximumLead > .2, 'Stable must actually use the additional lead');
    assert.equal(ui.debug().caps.aheadSeconds,.35);
    assert(ui.debug().highWater.scheduledSources<=4);
    ui.transport.pause();
    assert.equal(ui.transport.selectListeningPolicy('responsive'),true);
    assert.equal(ui.debug().caps.aheadSeconds,.15);
  }
});

test('Stable live mix joins the fully queued old take at the native cursor',async()=>{
 const ui=await player();assert.equal(ui.transport.selectListeningPolicy('stable'),true);
 ui.element('play').fire('click');await settle();
 let completed=0;
 while(completed<ui.requests.length){ui.complete(completed++);await settle();}
 const boundary=ui.requests[completed-1]!.body.endSeconds;
 assert(boundary>.2,'exercise a queue beyond the Responsive lead');
 const stops=ui.stops.length;
 const change=ui.transport.applyMix(0,[{kind:'bus',id:'main',trimDb:-6,mute:false,solo:false}]);await settle();
 assert.equal(ui.mixes.length,1);ui.completeMix(0,Math.round(boundary*48000));await settle();
 assert.equal(ui.requests[completed]!.body.startSeconds,boundary);
 ui.complete(completed,'b');await change;await settle();
 assert.equal(ui.stops.length,stops);
 assert.equal(ui.transport.getSnapshot().takeId,'sha256:'+'a'.repeat(64));
 ui.context.currentTime=boundary-.001;ui.tick();await settle();
 assert.equal(ui.transport.getSnapshot().takeId,'sha256:'+'a'.repeat(64));
 ui.context.currentTime=boundary+.001;ui.tick();await settle();
 assert.equal(ui.transport.getSnapshot().takeId,'sha256:'+'b'.repeat(64));
 for(let i=1;i<ui.starts.length;i++)assert(Math.abs(ui.starts[i]!.when-ui.starts[i-1]!.when-ui.starts[i-1]!.duration)<1e-9,'Stable mix adoption remains contiguous');
 assert.equal(ui.stops.length,stops);assert(ui.debug().highWater.scheduledSources<=4);
 await ui.transport.destroy();
});

test('a long Interactive loop replays its native take within the decoded buffer limits', async () => {
  const ui = await player({loopBuffers: true});
  await settle();
  ui.element('loop-start').value = '0';
  ui.element('loop-end').value = '4';
  ui.element('loop-enabled').checked = true;
  ui.element('play').fire('click');
  await settle();
  let completed = 0, firstPass = 0;
  for (let tick = 0; tick < 380; tick++) {
    while (completed < ui.requests.length) {
      const {startSeconds,endSeconds} = ui.requests[completed]!.body;
      const firstBin = Math.floor(startSeconds * 50 + 1e-8);
      const count = Math.ceil(endSeconds * 50 - 1e-8) - firstBin;
      const db = Array.from({length:count},(_,i)=>-1-(i+firstBin)%50);
      ui.complete(completed++,"a",undefined,[["clip","loop",db]]); await settle();
    }
    const bin = Math.floor(ui.transport.currentTime()*50+1e-8);
    assert.equal(ui.transport.channelLevels()?.db('["clip","loop"]'),-1-bin%50);
    if (tick === 165) firstPass = completed;
    ui.context.currentTime += .025;
    ui.tick();
    await settle();
  }
  assert(firstPass > 32, 'first pass must exceed the original excerpt count limit');
  assert.equal(completed, firstPass, 'repeated wraps use decoded PCM without another native demand');
  for (let i = 1; i < ui.starts.length; i++) {
    const prior = ui.starts[i - 1]!, current = ui.starts[i]!;
    assert(Math.abs(current.when - prior.when - prior.duration) <= 1 / 48000);
  }
  const {caps, highWater} = ui.debug();
  for (const key of ['decodedBytes', 'decodedExcerpts', 'scheduledSources', 'pendingDemands']) {
    assert(highWater[key] <= caps[key]);
  }
  await ui.transport.destroy();
});

const memoryFailure = {code:"RESOURCE_LIMIT", message:"Live session exceeds the available memory", details:{reason:"session-state-limit"}};
test("a cold handoff buffers continuous loop audio and skips superseded preparations", async () => {
  const ui = await player({duration: 4});
  ui.transport.setLoop({start:0,end:4});
  void ui.transport.play(); await settle();
  ui.complete(0); await settle(); ui.complete(1); await settle();
  const edit = (generation:number) => ui.sendState({revision:`revision-${generation}`,generation,canvas:{}});
  const restart = (index:number, generation:number) => ui.candidates[index]!.resolve({ok:true,
    json:async()=>({ok:true,revision:`revision-${generation}`,generation,status:{state:"reinitialize"}})});
  edit(2); await settle();
  edit(3); edit(4);
  restart(0,2);
  await new Promise(resolve=>setTimeout(resolve,10)); await settle();
  assert.equal(ui.candidates[1]!.body.revision,"revision-4");
  restart(1,4); await settle();
  for (let count=0; count<8 && !ui.requests.at(-1)!.body.applyGeneration; count++) {
    assert.equal(ui.requests.at(-1)!.body.revision,"revision-1");
    // Even the maximum lead would run out before all reads complete.
    ui.context.currentTime+=.055; ui.tick(); await settle();
    ui.complete(ui.requests.length-1); await settle();
  }
  const commit = ui.requests.length-1;
  const request = ui.requests[commit]!.body;
  assert.equal(request.applyGeneration,4);
  const lead = request.applicationFrame/48000-ui.context.currentTime;
  assert(lead > .2 && lead <= .35);
  for(let i=1;i<=8;i++) { ui.context.currentTime+=.025; ui.tick(); await settle(); }
  assert.equal(ui.requests.length,commit+1);
  ui.complete(commit,"b",request.applicationFrame); await settle();
  while (ui.context.currentTime < request.applicationFrame/48000+.01) {
    ui.context.currentTime+=.025; ui.tick(); await settle();
  }
  assert.equal(ui.transport.getSnapshot().revision,"revision-4");
  assert.equal(ui.transport.getSnapshot().playing,true);
  assert.equal(ui.transport.getSnapshot().liveLimit,undefined);
  assert(ui.starts.some(s=>Math.abs(s.when-request.applicationFrame/48000)<1e-8));
  for (const [i,start] of ui.starts.entries()) {
    if (i) assert(Math.abs(start.when-ui.starts[i-1]!.when-ui.starts[i-1]!.duration)<1e-8);
  }
  // Idle time restores the discardable reserve, never the committed lead.
  for (let i=commit+1; i<ui.requests.length && i<=commit+7; i++) {
    ui.complete(i,"b"); await settle();
  }
  const tail=ui.starts.at(-1)!;
  assert(tail.when+tail.duration-ui.context.currentTime<=.15+1e-9);
  const spare=ui.requests.at(-1)!.body.endSeconds-tail.when-tail.duration;
  assert(spare>.2-1e-9 && spare<=.6+1e-9);
  assert(ui.debug().highWater.scheduledSources<=4);
  assert(ui.debug().highWater.pendingDemands<=1);
  await ui.transport.destroy();
});

test("a drained queue resumes from a late old packet before committing a cold open", async () => {
  const ui=await player({duration:4});
  ui.transport.setLoop({start:0,end:4});
  void ui.transport.play(); await settle();
  ui.complete(0); await settle();
  ui.sendState({revision:"revision-2",generation:2,canvas:{}}); await settle();
  ui.candidates[0]!.resolve({ok:true,json:async()=>({ok:true,generation:2,status:{state:"reinitialize"}})});
  await settle();
  ui.context.currentTime=.1; ui.tick(); await settle();
  assert.equal(ui.transport.currentTime(),.075);
  ui.complete(1); await settle();
  assert.equal(ui.starts[1]!.when,.1);
  assert.equal(ui.starts[1]!.offset,0);
  assert.equal(ui.requests[2]!.body.revision,"revision-1");
  assert.equal(ui.requests[2]!.body.startSeconds,.15);
  // Rendering a 100 ms packet in 400 ms can never grow the reserve.
  ui.context.currentTime=.5; ui.tick(); await settle();
  ui.complete(2); await settle();
  assert.equal(ui.requests[3]!.body.applyGeneration,2);
  assert.equal(ui.requests[3]!.body.applicationFrame,12000);
  await ui.transport.destroy();
});

test("repeated cold Canvas edits adapt to the measured open without interrupting the loop", async () => {
  const ui=await player();
  ui.sendState({canvas:{}});
  ui.transport.setLoop({start:0,end:4});
  await ui.transport.play(); await settle();
  let completed=0;
  const refill=async(take:string)=>{
    while (completed<ui.requests.length && !ui.requests[completed]!.body.applyGeneration) {
      ui.complete(completed++,take); await settle();
    }
  };
  await refill("a");
  for (const [index,take,next] of [[0,"a","b"],[1,"b","c"]] as const) {
    const generation=index+2;
    ui.sendState({revision:`revision-${generation}`,generation,canvas:{}}); await settle();
    ui.candidates[index]!.resolve({ok:true,json:async()=>({ok:true,generation,status:{state:"reinitialize"}})});
    await settle(); await refill(take);
    const frame=ui.requests[completed]!.body.applicationFrame;
    const lead=frame/48000-ui.context.currentTime;
    if(index===0) assert.equal(lead,.35);
    else assert(lead>.18 && lead<.28,"the prior open took 180 ms including transfer and decode");
    for(let i=0;i<9;i++) {ui.context.currentTime+=.02; ui.tick(); await settle();}
    ui.complete(completed++,next,frame); await settle();
    while (ui.context.currentTime<frame/48000+.02) {
      ui.context.currentTime+=.02; ui.tick(); await settle(); await refill(next);
    }
    assert.equal(ui.transport.getSnapshot().revision,`revision-${generation}`);
  }
  for(let i=1;i<ui.starts.length;i++){
    const prior=ui.starts[i-1]!;
    assert(Math.abs(ui.starts[i]!.when-prior.when-prior.duration)<1e-9);
  }
  assert.equal(ui.debug().highWater.pendingDemands,1);
  assert(ui.debug().highWater.scheduledSources<=4);
  await ui.transport.destroy();
});

test("a slow Canvas replacement keeps its first packet and avoids a second native seek", async () => {
  for (const [cold,delay,loopEnd] of [[true,.605,4], [true,.7,4], [true,.46,.5], [false,.32,4]] as const) {
    const ui = await player({duration:4});
    ui.sendState({canvas:{}});
    ui.transport.setLoop({start:0,end:loopEnd});
    void ui.transport.play(); await settle();
    ui.complete(0); await settle();
    // The native worker delivers 100 ms of sound in 65 ms. A second seek
    // after a 605 ms open cost another 410 ms in the Midnight Signal trace.
    ui.context.currentTime=.065;
    ui.complete(1); await settle();
    ui.sendState({revision:"revision-2",generation:2,canvas:{}}); await settle();
    if (cold) ui.candidates[0]!.resolve({ok:true,json:async()=>({ok:true,generation:2,status:{state:"reinitialize"}})});
    else ui.candidateReady(0,2);
    await settle();
    for (let count=0; count<8 && !ui.requests.at(-1)!.body.applyGeneration; count++) {
      ui.complete(ui.requests.length-1); await settle();
    }
    const commit = ui.requests.length-1;
    const frame = ui.requests[commit]!.body.applicationFrame;
    const cut = loopEnd === .5 ? loopEnd : frame/48000;
    assert.equal(ui.requests[commit]!.body.applyGeneration,2);
    if (loopEnd === .5) assert.equal(frame,0);
    assert(cut>.065+Math.min(delay,.4) && cut<=.715+1e-9);
    const advance = async (until:number) => {
      while(ui.context.currentTime < until) {
        ui.context.currentTime=Math.min(until,ui.context.currentTime+.01);
        ui.tick(); await settle();
      }
    };
    await advance(.065+delay);
    assert.equal(ui.requests.length,commit+1);
    ui.complete(commit,"b",frame); await settle();
    const first = ui.starts.at(-1)!;
    assert(Math.abs(first.when-Math.max(.065+delay,cut))<1e-9);
    assert.equal(first.offset,0);
    const refill=ui.requests[commit+1]!.body;
    assert.equal(refill.revision,"revision-2");
    assert(Math.abs(refill.startSeconds-(frame/48000+(frame===0?.075:.1)))<1e-9);
    if (delay === .605) await advance(.065+delay+.114);
    ui.complete(commit+1,"b"); await settle();
    await advance(first.when+first.duration);
    const next=ui.starts[ui.starts.indexOf(first)+1]!;
    assert(Math.abs(next.when-first.when-first.duration)<1e-9);
    assert(ui.debug().highWater.scheduledSources<=4);
    assert(ui.debug().highWater.pendingDemands<=1);
    await ui.transport.destroy();
  }
});

test("a quick Canvas edit cannot replay old frames if its entire queue drained before decode", async () => {
  const ui=await player();
  ui.sendState({canvas:{}});
  ui.transport.setLoop({start:0,end:10});
  void ui.transport.play(); await settle();
  ui.complete(0); await settle(); ui.complete(1); await settle();
  ui.context.currentTime=.01;
  ui.sendState({revision:"revision-2",canvas:{}}); await settle();
  ui.candidateReady(0,2); await settle(); ui.complete(2); await settle();
  const cut = ui.requests[3]!.body.applicationFrame;
  assert(cut>0 && cut<.05*48000);
  ui.context.currentTime=.2; ui.tick(); await settle();
  assert.equal(ui.transport.currentTime(),.15);
  ui.complete(3,"b",cut); await settle();
  assert.equal(ui.requests[4]!.body.startSeconds,.15);
  await ui.transport.destroy();
});

test("a retired worker that cannot reopen holds the clock and retries the new revision live", async () => {
  const ui=await player({duration:4});
  void ui.transport.play(); await settle();
  ui.complete(0); await settle(); ui.complete(1); await settle();
  ui.context.currentTime=.05;
  ui.transport.pause();
  ui.sendState({revision:"revision-2",generation:2}); await settle();
  ui.candidates[0]!.resolve({ok:true,json:async()=>({ok:true,generation:2,status:{state:"reinitialize"}})});
  await settle();
  const commit=ui.requests.at(-1)!;
  assert.equal(commit.body.applicationFrame,2400);
  commit.resolve({ok:false,json:async()=>({error:memoryFailure})}); await settle();
  ui.candidates[1]!.resolve({ok:false,json:async()=>({error:{code:"NATIVE_SESSION_NOT_READY"}})});
  await settle();
  const held=ui.transport.getSnapshot();
  assert.equal(held.playing,false);
  assert.equal(held.liveLimit,memoryFailure.message);
  assert.equal(held.takeId,null);
  const starts=ui.starts.length;
  void ui.transport.retryLive(); await settle();
  const retry=ui.requests.at(-1)!;
  assert.equal(retry.body.revision,"revision-2");
  assert.equal(retry.body.startSeconds,held.position);
  assert.equal(retry.body.playbackMode,"interactive");
  assert.equal(ui.starts.length,starts);
  ui.complete(ui.requests.length-1,"b"); await settle();
  assert.equal(ui.transport.getSnapshot().liveLimit,undefined);
  assert.equal(ui.transport.getSnapshot().revision,"revision-2");
  assert(ui.starts.length>starts);
  await ui.transport.destroy();
});

test("an initial live mix refusal offers offline playback and a saved edit returns to live audio", async () => {
  const ui = await player({duration:2});
  const read = ui.transport.readMix();
  await settle();
  ui.mixes[0]!.resolve({ok:false, json:async()=>({error:memoryFailure})});
  await assert.rejects(read, /available memory/);
  assert.equal(ui.transport.getSnapshot().liveLimit,memoryFailure.message);
  void ui.transport.listenRendered();
  await settle();
  assert.equal(ui.requests[0]!.body.playbackMode,"offline");
  assert.equal(ui.requests[0]!.body.playbackProfile,"offline-master-v1");
  assert.equal("offline" in ui.requests[0]!.body,false);
  assert.equal(ui.requests[0]!.body.revision,"revision-1");
  ui.complete(0); await settle();
  assert.equal(ui.transport.getSnapshot().mode,"offline");
  assert.equal(ui.starts.length,1);
  await assert.rejects(ui.transport.readMix(),/requires the current ready project/);
  ui.sendState({buildStatus:"error",buildError:{message:"invalid save"}});
  assert.equal(ui.transport.getSnapshot().revision,"revision-1");
  assert.equal(ui.transport.getSnapshot().playing,true);
  ui.sendState({revision:"revision-2",generation:3});
  await settle();
  assert.equal(ui.requests[1]!.body.playbackMode,"interactive");
  assert.equal(ui.requests[1]!.body.offline,undefined);
  ui.complete(1); await settle();
  assert.equal(ui.transport.getSnapshot().mode,"interactive");
  assert.equal(ui.transport.getSnapshot().revision,"revision-2");
  assert.equal(ui.transport.getSnapshot().liveLimit,undefined);
  assert.equal(ui.starts.length,2);
  await ui.transport.destroy();
});

test("a failed live revision preserves the prior take and renders only the requested revision on demand", async () => {
  const ui = await player({duration:2});
  void ui.transport.play(); await settle();
  ui.complete(0); await settle();
  ui.sendState({revision:"revision-2",generation:2});
  await settle();
  ui.candidates[0]!.resolve({ok:true,json:async()=>({ok:true,status:{state:"failed",error:memoryFailure}})});
  await settle();
  assert.equal(ui.transport.getSnapshot().liveLimit,memoryFailure.message);
  assert.equal(ui.transport.getSnapshot().playing,true);
  assert.equal(ui.transport.getSnapshot().revision,"revision-1");
  assert.equal(ui.requests.some(request=>request.body.playbackMode==="offline"),false);
  ui.transport.pause();
  void ui.transport.play(); await settle();
  assert.equal(ui.transport.getSnapshot().playing,true);
  assert.equal(ui.transport.getSnapshot().revision,"revision-1");
  void ui.transport.listenRendered(); await settle();
  const next=ui.requests.at(-1)!;
  assert.equal(next.body.revision,"revision-2");
  assert.equal(next.body.playbackMode,"offline");
  ui.complete(ui.requests.length-1);await settle();
  assert.equal(ui.transport.getSnapshot().revision,"revision-2");
  assert.equal(ui.transport.getSnapshot().mode,"offline");
  assert.equal(ui.transport.getSnapshot().playing,true);
  await ui.transport.destroy();
});

test("other resource failures stay visible without an offline recovery suggestion", async () => {
  const ui=await player();
  void ui.transport.play();await settle();
  ui.requests[0]!.resolve({ok:false,json:async()=>({error:{code:"RESOURCE_LIMIT",message:"all workers busy"}})});
  await settle();
  assert.equal(ui.transport.getSnapshot().liveLimit,undefined);
  assert.equal(ui.transport.getSnapshot().status.detail,"all workers busy");
  assert.equal(ui.requests.length,1);
  await ui.transport.destroy();
});

test("returning from a rendered loop reopens live playback even with decoded audio on hand", async () => {
  const ui=await player({duration:2});
  ui.transport.setLoop({start:0,end:.05});
  void ui.transport.play(); await settle();
  ui.complete(0); await settle();
  void ui.transport.listenRendered(); await settle();
  const offline=ui.requests.length-1;
  assert.equal(ui.requests[offline]!.body.playbackMode,"offline");
  assert.equal(ui.requests[offline]!.body.endSeconds,.05);
  ui.complete(offline); await settle();
  assert.equal(ui.transport.getSnapshot().mode,"offline");
  void ui.transport.retryLive(); await settle();
  assert.equal(ui.requests[offline+1]!.body.playbackMode,"interactive");
  ui.complete(offline+1,"b"); await settle();
  assert.equal(ui.transport.getSnapshot().mode,"interactive");
  assert.equal(ui.transport.getSnapshot().takeId,"sha256:"+"b".repeat(64));
  assert.equal(ui.transport.getSnapshot().loop.end,.05);
  await ui.transport.destroy();
});

test("a failed offline comparison leaves the live take selectable and exposes the error", async () => {
  const ui=await player({duration:2});
  void ui.transport.play();await settle();
  ui.complete(0);await settle();
  void ui.transport.listenRendered();await settle();
  ui.requests.at(-1)!.reject(new Error("offline artifact transfer failed"));await settle();
  const state=ui.transport.getSnapshot();
  assert.equal(state.requestedMode,"interactive");
  assert.equal(state.status.kind,"error");
  assert.match(state.status.detail,/offline artifact transfer failed/);
  void ui.transport.play();await settle();
  assert.equal(ui.transport.getSnapshot().playing,true);
  assert.equal(ui.transport.getSnapshot().revision,"revision-1");
  await ui.transport.destroy();
});

test("a profile or backend mismatch cannot substitute live audio for a render or vice versa", async () => {
  for (const mode of ["interactive", "offline"]) {
    for (const mismatch of ["playbackProfile", "backend"]) {
      const ui = await player();
      if (mode === "interactive") void ui.transport.play();
      else void ui.transport.listenRendered();
      await settle();
      const request = ui.requests[0]!;
      const {revision, transportEpoch, playbackMode, playbackProfile} = request.body;
      assert.equal(playbackMode, mode);
      assert.equal(playbackProfile, mode === "interactive" ? "interactive-audition-v3" : "offline-master-v1");
      assert(!("offline" in request.body));
      request.resolve({ok:true,json:async()=>({ok:true,revision,transportEpoch,excerpt:{
        revision,playbackMode,playbackProfile,
        startFrame:0,endFrame:Math.round(request.body.endSeconds * 48_000),
        sampleRate:48_000,channels:2,playbackDurationFrames:480_000,url:"/audio/0",
        backend:mode === "interactive" ? "native-session" : "offline-render",
        takeId:mode === "interactive" ? "sha256:" + "a".repeat(64) : null,
        transportPolicy:mode === "interactive" ? "interactive-reset-v3" : null,
        [mismatch]:mismatch === "playbackProfile" ? "obsolete-profile" : mode === "interactive" ? "offline-render" : "native-session",
      }})});
      await settle();
      assert.equal(ui.transport.getSnapshot().status.kind, "error");
      assert.match(ui.transport.getSnapshot().status.detail, mismatch === "playbackProfile"
        ? /requested playback profile/ : mode === "interactive" ? /Interactive response/ : /offline master/);
      assert.equal(ui.transport.getSnapshot().liveLimit, undefined);
      assert.equal(ui.starts.length, 0);
      assert.equal(ui.requests.length, 1);
      await ui.transport.destroy();
    }
  }
});

test("a short rendered loop reuses its authored PCM without live fades or clock gaps", async () => {
  const ui = await player();
  ui.transport.setLoop({start:0,end:.01});
  void ui.transport.listenRendered();
  await settle();
  ui.complete(0); await settle();
  for (let index = 0; index < 12; index++) {
    ui.context.currentTime += .033;
    ui.tick(); await settle();
    assert(ui.transport.currentTime() >= 0 && ui.transport.currentTime() <= .01);
  }
  assert.equal(ui.requests.length, 1);
  assert(ui.starts.length > 4);
  for (const [index, item] of ui.starts.entries()) {
    assert.equal(item.source.loop, true);
    assert.equal(item.source.loopEnd, .01);
    assert.equal(item.source.gain, ui.context.destination);
    if (index) {
      const previous = ui.starts[index - 1]!;
      assert(Math.abs(previous.when + previous.duration - item.when) < 1e-9);
    }
  }
  await ui.transport.destroy();
});
