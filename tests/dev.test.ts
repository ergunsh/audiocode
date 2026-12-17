import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:net";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { startDev, stopDev } from "./support/dev-process.js";
import { NativeDevSession } from "../packages/sdk/src/dev/native-session.js";
import { startDevServer } from "../packages/sdk/src/dev/server.js";
import {
  arrange, audioClip, beats, bipolar, bpm, bus, cents, compressor, convolve, dB, dbfs, dbtp, delay, delayFx,
  distortion, env, eq, hz, impulse, instrument, kick808, limiter, master, mix, ms, norm, pan, project, q, ratio,
  registry, reverb, s, sample, player, saturate, sec, send, section, sine, standalone, subtractive,
} from "../packages/sdk/src/index.js";
import { render } from "../packages/sdk/src/runtime.js";
import { prepareProject } from "../packages/sdk/src/runtime.js";

const execFileAsync = promisify(execFile);
const EXACT_REQUEST = { playbackMode: "exact", playbackProfile: "exact-playback-v1" } as const;

function adjacentFloat(value: number, direction: -1 | 1): number {
  const bytes = new ArrayBuffer(8);
  const view = new DataView(bytes);
  view.setFloat64(0, value);
  const bits = view.getBigUint64(0);
  view.setBigUint64(0, direction < 0 ? bits - 1n : bits + 1n);
  return view.getFloat64(0);
}

function rawStatus(port: number, host: string, path: string): Promise<number> {
  return new Promise((resolveStatus, reject) => {
    const request = httpRequest({ hostname: "127.0.0.1", port, path, headers: { Host: host } }, (response) => {
      response.resume();
      response.on("end", () => resolveStatus(response.statusCode ?? 0));
    });
    request.on("error", reject);
    request.end();
  });
}

async function authenticate(startupUrl: string): Promise<{ origin: string; headers: { Origin: string; Cookie: string } }> {
  const browserUrl = new URL(startupUrl);
  const capability = new URLSearchParams(browserUrl.hash.slice(1)).get("bootstrap");
  assert(capability);
  const origin = browserUrl.origin;
  const response = await fetch(`${origin}/api/bootstrap`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify({ capability }),
  });
  assert.equal(response.status, 200);
  return { origin, headers: { Origin: origin, Cookie: (response.headers.get("set-cookie") ?? "").split(";")[0]! } };
}

async function devState(origin: string, headers: { Origin: string; Cookie: string }): Promise<Record<string, unknown>> {
  const response = await fetch(`${origin}/api/state`, { headers });
  assert.equal(response.status, 200);
  return ((await response.json()) as { state: Record<string, unknown> }).state;
}

async function waitForState(
  origin: string,
  headers: { Origin: string; Cookie: string },
  predicate: (state: Record<string, unknown>) => boolean,
  description: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 15_000;
  let latest: Record<string, unknown> = {};
  while (Date.now() < deadline) {
    latest = await devState(origin, headers);
    if (predicate(latest)) return latest;
    await new Promise((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`timed out waiting for ${description}: ${JSON.stringify(latest)}`);
}

async function waitForStableState(
  origin: string,
  headers: { Origin: string; Cookie: string },
  predicate: (state: Record<string, unknown>) => boolean,
  description: string,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 15_000;
  let candidate = await waitForState(origin, headers, predicate, description);
  while (Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 250));
    const latest = await devState(origin, headers);
    if (predicate(latest)
      && latest.generation === candidate.generation
      && latest.revision === candidate.revision) {
      return latest;
    }
    candidate = await waitForState(origin, headers, predicate, description);
  }
  throw new Error(`timed out waiting for stable ${description}: ${JSON.stringify(candidate)}`);
}

test("project coordinator serves an authenticated exact excerpt player and shuts down cleanly", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-e2e-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `import { standalone, sine, hz, dB, sec } from ${JSON.stringify(packageUrl)};\nexport default standalone(sine(hz(330)).gain(dB(-12)).id("dev-tone"), { duration: sec(0.08) });\n`);
  const started = await startDev(projectPath);
  try {
    assert.equal(started.stdoutLines.length, 1, "long-lived CLI emits one startup JSON value");
    assert.equal(started.startup.projectPath, projectPath);
    assert.equal(started.startup.pid, started.child.pid);
    const browserUrl = new URL(started.startup.url);
    const capability = new URLSearchParams(browserUrl.hash.slice(1)).get("bootstrap");
    assert(capability && capability.length >= 32);
    const origin = browserUrl.origin;

    const page = await fetch(origin);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    const html = await page.text();
    assert.match(html, /AudioCode companion/i);
    const assets = [...html.matchAll(/(?:src|href)="(\/assets\/[^" ]+)"/g)].map(match => match[1]!);
    assert(assets.some(asset => asset.endsWith(".js")) && assets.some(asset => asset.endsWith(".css")));
    for (const asset of assets) assert.equal((await fetch(`${origin}${asset}`)).status, 200);
    assert.equal((await fetch(`${origin}/assets/not-present.js`)).status, 404);
    assert.equal((await fetch(`${origin}/assets/%2e%2e/package.json`)).status, 404);
    const favicon = await fetch(`${origin}/favicon.ico`);
    assert.equal(favicon.status, 204);
    assert.equal(await favicon.text(), "");
    assert.equal(await rawStatus(Number(browserUrl.port), "attacker.invalid", "/favicon.ico"), 403);
    assert.equal(await rawStatus(Number(browserUrl.port), "attacker.invalid", "/api/state"), 403);

    const bootstrapResponse = await fetch(`${origin}/api/bootstrap`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ capability }),
    });
    assert.equal(bootstrapResponse.status, 200);
    const sessionCookie = (bootstrapResponse.headers.get("set-cookie") ?? "").split(";")[0]!;
    assert.match(sessionCookie, new RegExp(`^audiocode_session_${browserUrl.port}=[A-Za-z0-9_-]+$`));
    assert.equal((await fetch(`${origin}/api/bootstrap`, {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ capability }),
    })).status, 403, "bootstrap capability is one-use");

    const headers = { Origin: origin, Cookie: sessionCookie };
    assert.equal((await fetch(`${origin}/api/state`, { headers: { ...headers, Origin: "http://attacker.invalid" } })).status, 403);
    const stateResponse = await fetch(`${origin}/api/state`, { headers });
    assert.equal(stateResponse.status, 200);
    const state = (await stateResponse.json()) as { state: {
      protocol: string;
      durationFrames: number;
      sampleRate: number;
      buildStatus: string;
      resourceCaps: Record<string, number>;
      resourceUsage: { highWater: Record<string, number> };
    } };
    assert.equal(state.state.protocol, "excerpt-player-v22");
    assert.equal(state.state.durationFrames, 3_840);
    assert.equal(state.state.sampleRate, 48_000);
    assert.equal(state.state.buildStatus, "ready");
    assert.deepEqual(state.state.resourceCaps, {
      eventClients: 8,
      playbackClients: 8,
      activeRenders: 8,
      revisions: 8,
      excerptHandles: 128,
      excerptBytes: 128 * 1024 * 1024,
      nativeStateBytesPerClient: 16 * 1024 * 1024,
      nativeResponseBytes: 1024 * 1024,
      durationEntries: 16,
      unsupportedEntries: 16,
    });

    const missingMode = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ startSeconds: 0, endSeconds: 0.01 }),
    });
    assert.equal(missingMode.status, 400);
    assert.equal(((await missingMode.json()) as { error: { code: string } }).error.code, "INVALID_PLAYBACK_MODE");
    const mismatchedProfile = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ playbackMode: "fast", playbackProfile: "exact-playback-v1", startSeconds: 0, endSeconds: 0.01 }),
    });
    assert.equal(mismatchedProfile.status, 400);
    assert.equal(((await mismatchedProfile.json()) as { error: { code: string } }).error.code, "INVALID_PLAYBACK_PROFILE");

    const demand = async (startSeconds = 0.01, endSeconds = 0.03, offline = false) => {
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ ...EXACT_REQUEST, startSeconds, endSeconds, requestId: "test-request", ...(offline && {offline}) }),
      });
      assert.equal(response.status, 200);
      return await response.json() as { excerpt: {
        url: string;
        frames: number;
        startFrame: number;
        endFrame: number;
        cached: boolean;
        backend: string;
        playbackMode: string;
        playbackProfile: string;
        profileHash: string;
        contentHash: string;
      } };
    };
    const first = await demand();
    assert.equal(first.excerpt.startFrame, 480);
    assert.equal(first.excerpt.endFrame, 1_440);
    assert.equal(first.excerpt.frames, 960);
    assert.equal(first.excerpt.cached, false);
    const audio = await fetch(`${origin}${first.excerpt.url}`, { headers });
    assert.equal(audio.status, 200);
    const wav = Buffer.from(await audio.arrayBuffer());
    assert.equal(wav.toString("ascii", 0, 4), "RIFF");
    assert.equal(wav.readUInt32LE(40) / 8, 960, "stereo f32 WAV contains the exact requested frame count");
    assert.equal((await demand()).excerpt.cached, true, "same exact range is a verified zero-DSP render hit");
    assert.equal(first.excerpt.backend, "native-session");
    const forced = await demand(0.01, 0.03, true);
    assert.equal(forced.excerpt.backend, "exact-render", "a rendered listen bypasses a cached native excerpt");
    const rendered = await fetch(`${origin}${forced.excerpt.url}`, {headers});
    assert.deepEqual(Buffer.from(await rendered.arrayBuffer()), wav);
    const fastResponse = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        playbackMode: "fast",
        playbackProfile: "limiter-envelope-audition-v1",
        startSeconds: 0.01,
        endSeconds: 0.03,
        transportEpoch: 10,
      }),
    });
    assert.equal(fastResponse.status, 200);
    const fast = (await fastResponse.json()) as { excerpt: typeof first.excerpt & { accuracy: string } };
    assert.equal(fast.excerpt.playbackMode, "fast");
    assert.equal(fast.excerpt.playbackProfile, "limiter-envelope-audition-v1");
    assert.equal(fast.excerpt.accuracy, "approximate");
    assert.equal(fast.excerpt.cached, false, "Exact cache entries never satisfy Fast audition");
    assert.notEqual(fast.excerpt.profileHash, first.excerpt.profileHash);
    assert.equal(fast.excerpt.contentHash, first.excerpt.contentHash, "mode identity is isolated even when PCM happens to match");
    const fastTiedResponse = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        playbackMode: "fast",
        playbackProfile: "limiter-envelope-audition-v1",
        startSeconds: 2.5 / 48_000,
        endSeconds: 10 / 48_000,
        transportEpoch: 11,
      }),
    });
    assert.equal(fastTiedResponse.status, 200);
    const fastTied = (await fastTiedResponse.json()) as { excerpt: typeof first.excerpt };
    assert.deepEqual(
      {
        startFrame: fastTied.excerpt.startFrame,
        endFrame: fastTied.excerpt.endFrame,
        frames: fastTied.excerpt.frames,
      },
      { startFrame: 2, endFrame: 10, frames: 8 },
      "Fast session pre-roll and native demand share ties-to-even frame rounding",
    );
    const fastNineResponse = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        playbackMode: "fast",
        playbackProfile: "limiter-envelope-audition-v1",
        startSeconds: 9.5 / 48_000,
        endSeconds: 20 / 48_000,
        transportEpoch: 12,
      }),
    });
    assert.equal(fastNineResponse.status, 200);
    const fastNine = (await fastNineResponse.json()) as { excerpt: typeof first.excerpt };
    assert.deepEqual(
      {
        startFrame: fastNine.excerpt.startFrame,
        endFrame: fastNine.excerpt.endFrame,
        frames: fastNine.excerpt.frames,
      },
      { startFrame: 9, endFrame: 20, frames: 11 },
      "a backward 9.5-frame seek reuses the native-normalized frame for reopen, pre-roll, and demand",
    );
    const tied = await demand(0.5 / 48_000, 1.5 / 48_000);
    assert.deepEqual(
      { startFrame: tied.excerpt.startFrame, endFrame: tied.excerpt.endFrame, frames: tied.excerpt.frames },
      { startFrame: 0, endFrame: 2, frames: 2 },
      "the dev protocol reports the native planner's ties-to-even frame range",
    );
    assert.equal((await fetch(`${origin}/api/audio/${"A".repeat(32)}`, { headers })).status, 404);
  } finally {
    await stopDev(started);
  }
  assert.equal(started.stdoutLines.length, 1, "shutdown adds no second stdout JSON value");
  assert.deepEqual(started.stderrLines, []);
  assert.equal((await readFile(resolve("dist/dev/companion/index.html"), "utf8")).includes("AudioCode companion"), true);
});

test("audiocode dev reports an occupied explicit port as one structured startup error", async () => {
  const blocker = createServer();
  await new Promise<void>((resolveListening) => blocker.listen(0, "127.0.0.1", resolveListening));
  const address = blocker.address();
  assert(address && typeof address !== "string");
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-port-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `import { standalone, sine, hz, sec } from ${JSON.stringify(packageUrl)};\nexport default standalone(sine(hz(220)).id("port-tone"), { duration: sec(0.02) });\n`);
  const child = spawn(process.execPath, [resolve("dist/cli.js"), "dev", projectPath, "--no-open", "--port", String(address.port), "--json"]);
  const stdout: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk));
  const code = await new Promise<number | null>((resolveExit) => child.once("exit", resolveExit));
  blocker.close();
  const lines = Buffer.concat(stdout).toString("utf8").trim().split("\n");
  assert.equal(code, 1);
  assert.equal(lines.length, 1);
  const failure = JSON.parse(lines[0]!) as { ok: false; error: { code: string; message: string } };
  assert.equal(failure.ok, false);
  assert.equal(failure.error.code, "DEV_SERVER_START_FAILED");
  assert.match(failure.error.message, /already in use/);
});

test("playback clients retain independent render cancellation and native session state", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-clients-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `import { standalone, sine, hz, dB, sec } from ${JSON.stringify(packageUrl)};\nexport default standalone(sine(hz(220)).gain(dB(-12)).id("client-tone"), { duration: sec(5) });\n`);
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const demand = async (clientId: string, playbackMode: "exact" | "fast", startSeconds: number, endSeconds: number) => {
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          playbackMode,
          playbackProfile: playbackMode === "exact" ? "exact-playback-v1" : "limiter-envelope-audition-v1",
          revision: "revision-1",
          transportEpoch: 1,
          startSeconds,
          endSeconds,
        }),
      });
      assert.equal(response.status, 200);
      return await response.json() as { excerpt: { processedFromFrame: number; processedToFrame: number } };
    };
    const [alpha, beta] = await Promise.all([
      demand("client-alpha", "exact", 0, 0.25),
      demand("client-beta", "fast", 0, 0.25),
    ]);
    assert.equal(alpha.excerpt.processedFromFrame, 0);
    assert.equal(beta.excerpt.processedFromFrame, 0);
    const afterParallel = await devState(origin, headers) as {
      resourceUsage: { playbackClients: number; highWater: { activeRenders: number; playbackClients: number } };
    };
    assert.equal(afterParallel.resourceUsage.playbackClients, 2);
    assert.equal(afterParallel.resourceUsage.highWater.activeRenders, 2);
    assert.equal(afterParallel.resourceUsage.highWater.playbackClients, 2);

    const cancelled = await fetch(`${origin}/api/cancel`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ clientId: "client-alpha", transportEpoch: 2 }),
    });
    assert.equal(cancelled.status, 200);
    const betaNext = await demand("client-beta", "fast", 0.25, 0.5);
    assert.equal(betaNext.excerpt.processedFromFrame, 12_000, "cancelling alpha preserves beta's retained cursor");
    assert.equal(betaNext.excerpt.processedToFrame, 24_000);
    const afterCancel = await devState(origin, headers) as { resourceUsage: { playbackClients: number } };
    assert.equal(afterCancel.resourceUsage.playbackClients, 1);
  } finally {
    await stopDev(started);
  }
});

for (const playbackMode of ["fast", "exact"] as const) for (const cancelled of [true, false]) {
  test(`${playbackMode} native closure during range preparation ${cancelled ? "honors cancellation" : "preserves an uncancelled failure"}`, { timeout: 15_000 }, async (t) => {
    const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-cancel-preparation-"));
    const projectPath = resolve(root, "song.ts");
    const packageUrl = new URL("../packages/sdk/src/index.js", import.meta.url).href;
    await writeFile(projectPath, `import { standalone, sine, hz, dB, sec } from ${JSON.stringify(packageUrl)};
export default standalone(sine(hz(220)).gain(dB(-12)).id("cancel-tone"), { duration: sec(5) });
`);
    let entered!: (session: NativeDevSession) => void;
    const preparing = new Promise<NativeDevSession>((resolveEntered) => { entered = resolveEntered; });
    let release!: () => void;
    const gate = new Promise<void>((resolveGate) => { release = resolveGate; });
    let closed!: () => void;
    const nativeClosed = new Promise<void>((resolveClosed) => { closed = resolveClosed; });
    const normalizeRange = NativeDevSession.prototype.normalizeRange;
    const close = NativeDevSession.prototype.close;
    // Only hold scheduling: the SDK program, server and native protocol are real.
    const heldRange = t.mock.method(NativeDevSession.prototype, "normalizeRange", async function (this: NativeDevSession, ...args: Parameters<typeof normalizeRange>) {
      entered(this);
      await gate;
      return normalizeRange.apply(this, args);
    });
    const observedClose = t.mock.method(NativeDevSession.prototype, "close", async function (this: NativeDevSession) {
      try { return await close.call(this); } finally { closed(); }
    });
    const server = await startDevServer({ projectPath, open: false });
    try {
      const { origin, headers } = await authenticate(server.browserUrl);
      const demand = () => fetch(`${origin}/api/excerpts`, {
        method: "POST", headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ clientId: "preparation-client", revision: "revision-1", transportEpoch: 1,
          playbackMode, playbackProfile: playbackMode === "fast" ? "limiter-envelope-audition-v1" : "exact-playback-v1",
          startSeconds: 0, endSeconds: 0.25 }),
      });
      const pending = demand();
      const session = await preparing;
      if (cancelled) {
        const response = await fetch(`${origin}/api/cancel`, {
          method: "POST", headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ clientId: "preparation-client", transportEpoch: 2 }),
        });
        assert.equal(response.status, 200);
        await nativeClosed;
      } else {
        await session.close();
      }
      release();
      const response = await pending;
      const result = await response.json() as { ok: boolean; revision?: string; transportEpoch?: number; error: { code: string } };
      assert.equal(result.ok, false);
      assert.equal(result.error.code, cancelled ? "CANCELLED" : "NATIVE_SESSION_CLOSED");
      assert.equal(response.status, cancelled ? 200 : 400);
      if (cancelled) {
        assert.equal(result.revision, "revision-1");
        assert.equal(result.transportEpoch, 1);
      }
      const state = await devState(origin, headers) as { renderStatus: string; error: unknown; resourceUsage: { activeRenders: number } };
      assert.equal(state.renderStatus, cancelled ? "idle" : "error");
      assert.equal(state.resourceUsage.activeRenders, 0);
      if (cancelled) assert.equal(state.error, null);
      heldRange.mock.restore();
      observedClose.mock.restore();
      const recovered = await demand();
      assert.equal(recovered.status, 200);
      const audio = await recovered.json() as { ok: boolean; excerpt: { url: string; frames: number } };
      assert.equal(audio.ok, true);
      assert.equal(audio.excerpt.frames, 12_000);
      const wav = await fetch(`${origin}${audio.excerpt.url}`, { headers });
      const bytes = Buffer.from(await wav.arrayBuffer());
      assert.equal(wav.status, 200);
      assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
      assert.ok(bytes.byteLength > 12_000 * 2 * 4, "recovery delivers real stereo float audio");
      const oracle = await render(standalone(sine(hz(220)).gain(dB(-12)).id("cancel-tone"), {
        duration: sec(5), executionContext: { projectRoot: root, artifactRoot: resolve(root, "oracle") },
      }), "master", { range: sec(0, 0.25), sampleRate: 48_000, quality: "preview", intent: "preview", encoding: "wav-f32", tail: "truncate" });
      assert.deepEqual(bytes, await readFile(oracle.path), "recovered playback matches the independent ordinary render");
    } finally {
      release();
      heldRange.mock.restore();
      observedClose.mock.restore();
      await server.close();
    }
  });
}

test("Fast clip bus inputs produce native excerpts under the requested profile", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-fast-clip-route-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `
import { arrange, audioClip, beats, bpm, bus, hz, master, ms, project, section, sine } from ${JSON.stringify(packageUrl)};
const source = sine(hz(220)).freeze({ duration: ms(20) }).id("routed-fast-source");
const clip = audioClip(source, { duration: beats(0.02) }).id("routed-fast-clip");
const song = arrange(section("routed-fast-section", { length: beats(0.02), layers: [clip] })).id("routed-fast-song");
export default project({ arrangement: song, master: master({ input: bus({ id: "routed-fast-bus", input: clip }) }), tempo: bpm(60) });
`);
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const response = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        playbackMode: "fast",
        playbackProfile: "limiter-envelope-audition-v1",
        revision: "revision-1",
        transportEpoch: 1,
        startSeconds: 0,
        endSeconds: 0.01,
      }),
    });
    assert.equal(response.status, 200);
    const delivered = (await response.json()) as { excerpt: { url: string; playbackMode: string; playbackProfile: string; frames: number } };
    assert.equal(delivered.excerpt.playbackMode, "fast");
    assert.equal(delivered.excerpt.playbackProfile, "limiter-envelope-audition-v1");
    assert.equal(delivered.excerpt.frames, 480);
    const audio = await fetch(`${origin}${delivered.excerpt.url}`, {headers});
    assert.equal(audio.status, 200);
    const bytes = Buffer.from(await audio.arrayBuffer());
    assert.equal(bytes.length, 44 + 480 * 8);
    let peak = 0;
    for (let offset = 44; offset < bytes.length; offset += 4) {
      const sample = bytes.readFloatLE(offset);assert.ok(Number.isFinite(sample));peak = Math.max(peak, Math.abs(sample));
    }
    assert.ok(peak > .1);
  } finally {
    await stopDev(started);
  }
});

test("checkpoint byte admission preserves more than 256 declared voices and exact restored PCM", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-voice-bytes-"));
  const voice = subtractive({ oscillators: [{ wave: "sine" }] }).voices(257);
  const part = s(voice).pattern("x*2").cycles(2).gain(dB(-18));
  const song = standalone(part, { executionContext: { projectRoot: root } });
  const prepared = await prepareProject(song);
  assert.ok(prepared.prepared);
  const reference = await render(song, "master", { range: sec(0, 1.02) });
  const bytes = await readFile(reference.path);
  const previousAudit = process.env.AUDIOCODE_EXECUTION_AUDIT;
  let session: NativeDevSession;
  try {
    process.env.AUDIOCODE_EXECUTION_AUDIT = "1";
    session = await NativeDevSession.open(prepared.prepared, 48000, "fast");
  } finally {
    if (previousAudit === undefined) delete process.env.AUDIOCODE_EXECUTION_AUDIT;
    else process.env.AUDIOCODE_EXECUTION_AUDIT = previousAudit;
  }
  try {
    const first = await session.advanceFrames(0, 48000);
    assert.equal(first.executionAudit?.work.peakPlayableVoices, 1);
    assert.equal(first.executionAudit?.work.peakGhostVoices, 0);
    assert.deepEqual(first.bytes.subarray(44), bytes.subarray(44, 44 + 48000 * 8));
    const next = await session.advanceFrames(48000, 48960);
    const restored = await session.seekFrames(48000);
    assert.equal(restored.restoredFrame, 48000);
    assert.ok(restored.checkpointStateBytes > 0 && restored.checkpointStateBytes < 16 * 1024 * 1024);
    const replay = await session.advanceFrames(48000, 48960);
    assert.deepEqual(replay.bytes, next.bytes);
    assert.deepEqual(next.bytes.subarray(44), bytes.subarray(44 + 48000 * 8));
  } finally {
    await session.close();
  }
});

test("reachable voice pools preserve declared polyphony and nonlinear release PCM", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-reachable-voices-"));
  const voice = instrument(v => saturate(sine(v.note).gain(dB(-18)), norm(.2)), {
    ampEnvelope: env.adsr({attack: ms(5), decay: ms(20), sustain: norm(.7), release: ms(300)}),
  }).voices(1024, {steal: "none"}).id("reachable-voice");
  const song = standalone(s(voice).pattern("x ~ x ~").cycles(2), {
    executionContext: {projectRoot: root},
  });
  const {prepared} = await prepareProject(song);
  const ir = JSON.parse(await readFile(prepared.irPath, "utf8")) as {instruments: Record<string, {maxVoices: number}>};
  assert.equal(ir.instruments["reachable-voice"]!.maxVoices, 1024);
  const reference = await readFile((await render(song, "master", {range: sec(0, 1.02)})).path);
  const pin = JSON.parse(await readFile(resolve("benchmarks/responsive-audition/voice-capacity-pcm.json"), "utf8")) as {frames: number; pcmHash: string};
  assert.equal((reference.length - 44) / 8, pin.frames);
  assert.equal(`sha256:${createHash("sha256").update(reference.subarray(44)).digest("hex")}`, pin.pcmHash, "ordinary PCM preserves the independently captured full-pool result");
  const session = await NativeDevSession.open(prepared, 48000, "fast");
  try {
    assert.ok(session.opened.completeStateBytesBound < 256 * 1024);
    const first = await session.advanceFrames(0, 48000);
    const next = await session.advanceFrames(48000, 48960);
    assert.deepEqual(Buffer.concat([first.bytes.subarray(44), next.bytes.subarray(44)]), reference.subarray(44));
    assert.equal((await session.seekFrames(48000)).restoredFrame, 48000);
    assert.deepEqual((await session.advanceFrames(48000, 48960)).bytes, next.bytes);
  } finally {
    await session.close();
  }
});

test("Interactive live-state admission counts dense sample definitions once and keeps every placement", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-sample-plan-"));
  const voice = player(sine(hz(377)).gain(dB(-24)).freeze({duration: ms(160)}), {
    mode: "gated",
    ampEnvelope: env.adsr({attack: ms(2), decay: ms(5), sustain: norm(.6), release: ms(20)}),
  }).voices(2).id("shared-sample");
  const pattern = Array(20).fill("x").join(" ");
  const arrangement = arrange(...Array.from({length: 48}, (_, bar) => section(`bar-${bar}`, {
    length: beats(4),
    layers: Array.from({length: 8}, (_, part) =>
      s(voice).pattern(pattern).cycle(beats(4)).id(`part-${bar}-${part}`)),
  })));
  const song = project({tempo: bpm(120), arrangement,
    master: master({input: bus({id: "main", input: arrangement})}), executionContext: {projectRoot: root}});
  try {
    const {prepared} = await prepareProject(song);
    const ir = JSON.parse(await readFile(prepared.irPath, "utf8")) as {patterns: Record<string, {events: unknown[]}>};
    assert.equal(Object.values(ir.patterns).reduce((count, item) => count + item.events.length, 0), 7680);
    const session = await NativeDevSession.open(prepared, 48_000, "interactive");
    try {
      assert.ok(session.opened.preparationBytesBound <= 64 * 1024 * 1024);
      const first = await session.advanceFrames(0, 3600);
      assert.ok(first.bytes.subarray(44).some(value => value !== 0));
      for (const seconds of [48, 94, 0]) {
        const frame = seconds * 48_000;
        await session.seekFrames(frame);
        const block = await session.advanceFrames(frame, frame + 3600);
        assert.deepEqual(block.bytes.subarray(44), first.bytes.subarray(44));
      }
    } finally { await session.close(); }
  } finally { await rm(root, {recursive: true, force: true}); }
});

function exceedsSessionStateLimit(error: unknown): boolean {
  const failure = error as {code?: string; details?: {reason?: string; completeStateBytesBound?: number; limitBytes?: number}};
  assert.equal(failure.code, "RESOURCE_LIMIT");
  assert.equal(failure.details?.reason, "session-state-limit");
  assert.equal(failure.details?.limitBytes, 16 * 1024 * 1024);
  assert.ok((failure.details?.completeStateBytesBound ?? 0) > 16 * 1024 * 1024);
  return true;
}

test("Interactive counts live delay and reverb buffers while checkpoint playback bounds their JSON", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-effect-state-"));
  const part = s(kick808()).pattern("x ~ ~ ~").id("part");
  const arrangement = arrange(section("loop", {length: beats(16), layers: [part]}));
  const prepare = async (delayMs: number, predelayMs: number) => (await prepareProject(project({
    tempo: bpm(120), arrangement,
    master: master({
      input: bus({id: "main", input: arrangement, chain: [
        delayFx({time: ms(delayMs), feedback: norm(.25), mix: norm(.3), maxTail: ms(30_000)}),
      ]}),
      chain: [reverb({size: norm(.7), predelay: ms(predelayMs), decay: ms(1200),
        damping: norm(.5), mix: norm(.2), maxTail: ms(30_000)})],
    }),
    executionContext: {projectRoot: root},
  }))).prepared;
  try {
    // Each serialized effect fits separately, but their combined checkpoint exceeds 16 MiB.
    const prepared = await prepare(4000, 5000);
    await assert.rejects(() => NativeDevSession.open(prepared, 48000, "fast"), exceedsSessionStateLimit);
    const session = await NativeDevSession.open(prepared, 48000, "interactive");
    try {
      const bound = session.opened.effectStateBytesBound;
      assert.ok(bound >= (4 + 5) * 48000 * 2 * 4, "include both stereo histories");
      assert.ok(bound < 5 * 1024 * 1024, "exclude JSON expansion of both histories");
      await session.seekFrames(0);
      const first = await session.advanceFrames(0, 3600);
      assert.ok(first.bytes.subarray(44).some(byte => byte !== 0));
      await session.seekFrames(0);
      const repeated = await session.advanceFrames(0, 3600);
      assert.deepEqual(repeated.bytes.subarray(44), first.bytes.subarray(44));
    } finally { await session.close(); }

    // Two 23-second stereo buffers exceed the same limit even as raw f32 samples.
    const large = await prepare(23_000, 23_000);
    await assert.rejects(() => NativeDevSession.open(large, 48000, "interactive"), exceedsSessionStateLimit);
  } finally { await rm(root, {recursive: true, force: true}); }
});

test("Interactive budgets standalone layers and voice pools by their live state", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-standalone-state-"));
  const voice = subtractive({
    oscillators: [{wave: "sine"}, {wave: "triangle"}, {wave: "saw"}, {wave: "square"}],
    filter: {cutoff: hz(900), resonance: norm(.1)},
    ampEnvelope: env.adsr({attack: ms(2), decay: ms(20), sustain: norm(.7), release: ms(4000)}),
  });
  const prepare = async (count: number, voices: number) => {
    const instrument = voice.voices(voices);
    const layers = Array.from({length: count}, (_, i) =>
      s(instrument).pattern(voices === 1 ? "x ~ ~ ~" : `x*${voices}`).gain(dB(-80)).id(`part-${i}`));
    return (await prepareProject(standalone(layers, {tempo: bpm(120), executionContext: {projectRoot: root}}))).prepared;
  };
  try {
    // Many independent layers exercise final admission. Overlapping releases
    // in a few layers would already exceed the serialized voice preflight.
    for (const [layers, voices] of [[2200, 1], [4, 900]] as const) {
      const prepared = await prepare(layers, voices);
      if (voices > 1) {
        await assert.rejects(() => NativeDevSession.open(prepared, 48000, "fast"), {
          code: "RESOURCE_LIMIT", message: /voice state reservation/, details: {reason: "session-state-limit"},
        });
      }
      const session = await NativeDevSession.open(prepared, 48000, "interactive");
      try {
        assert.ok(session.opened.completeStateBytesBound < 16 * 1024 * 1024);
        const first = await session.advanceFrames(0, 512);
        assert.ok(first.bytes.subarray(44).some(byte => byte !== 0));
        await session.seekFrames(0);
        assert.deepEqual((await session.advanceFrames(0, 512)).bytes, first.bytes);
      } finally { await session.close(); }
    }
    const oversized = await prepare(2800, 1);
    await assert.rejects(() => NativeDevSession.open(oversized, 48000, "interactive"), exceedsSessionStateLimit);
  } finally { await rm(root, {recursive: true, force: true}); }
});

test("Interactive keeps the last take through excessive compressor lookahead and resumes after rendered listening", async t => {
  const {resolveProject} = await import("../packages/sdk/src/project-loader.js");
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-compressor-limit-"));
  const projectPath = resolve(root, "song.ts");
  const sdk = new URL("../packages/sdk/src/index.js", import.meta.url).href;
  const save = (lookahead: number) => writeFile(projectPath, `
    import {arrange, beats, bpm, bus, compressor, dbfs, kick808, master, ms, project, ratio, s, section} from ${JSON.stringify(sdk)};
    const arrangement = arrange(section("loop", {length: beats(4), layers: [s(kick808()).pattern("x ~ ~ ~").id("part")]}));
    export default project({tempo: bpm(120), arrangement,
      master: master({input: bus({id: "main", input: arrangement}), chain: [
        compressor({threshold: dbfs(-18), ratio: ratio(2), attack: ms(3), release: ms(40), lookahead: ms(${lookahead})}),
      ]}),
    });
  `);
  const reference = async () => {
    const {project} = await resolveProject(projectPath);
    const offline = await render(project, "master", {sampleRate: 48000, intent: "preview", encoding: "wav-f32"});
    return (await readFile(offline.path)).subarray(44);
  };
  await save(2);
  const server = await startDevServer({projectPath, open: false});
  t.after(async () => { await server.close(); await rm(root, {recursive: true, force: true}); });
  const {origin, headers} = await authenticate(server.browserUrl);
  const post = async (path: string, body: object, expected = 200) => {
    const response = await fetch(origin + path, {method: "POST", headers: {...headers, "Content-Type": "application/json"},
      body: JSON.stringify({clientId: "listener", ...body})});
    const result = await response.json();
    assert.equal(response.status, expected, JSON.stringify(result));
    return result;
  };
  const play = async (revision: unknown, startSeconds = 0, offline = false) => {
    const mode = offline ? {...EXACT_REQUEST, offline} : {playbackMode: "interactive", playbackProfile: "interactive-audition-v3"};
    const {excerpt} = await post("/api/excerpts", {...mode, revision, startSeconds, ...(offline && {endSeconds: .075})});
    assert.equal(excerpt.revision, revision);
    assert.equal(excerpt.backend, offline ? "exact-render" : "native-session");
    const audio = await fetch(origin + excerpt.url, {headers});
    assert.equal(audio.status, 200);
    return {take: excerpt.takeId, pcm: Buffer.from(await audio.arrayBuffer()).subarray(44)};
  };
  const edit = async (lookahead: number, previous: unknown) => {
    await save(lookahead);
    return waitForStableState(origin, headers, state => state.buildStatus === "ready" && state.revision !== previous,
      `${lookahead} ms compressor lookahead`);
  };

  const original = await devState(origin, headers);
  const short = await reference();
  const first = await play(original.revision);
  assert.deepEqual(first.pcm, short.subarray(0, 3600 * 8));
  const changed = await edit(60, original.revision);
  const failure = {code: "RESOURCE_LIMIT", details: {reason: "session-latency-limit"}};
  const refusal = await post("/api/mix", {action: "state", revision: changed.revision,
    projectHash: changed.projectHash, clientId: "new-listener"}, 413);
  assert.partialDeepStrictEqual(refusal.error, failure);

  const candidate = (action: string) => post("/api/candidate", {revision: changed.revision, action});
  let {status} = await candidate("prepare");
  for (let attempt = 0; status.state === "preparing" && attempt < 200; attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    status = (await candidate("status")).status;
  }
  assert.equal(status.state, "failed");
  assert.partialDeepStrictEqual(status.error, failure);
  const next = await play(original.revision, .075);
  assert.equal(next.take, first.take);
  assert.deepEqual(next.pcm, short.subarray(3600 * 8, 8400 * 8));

  const rendered = await play(changed.revision, 0, true);
  assert.equal(rendered.take, null);
  assert.ok(rendered.pcm.some(byte => byte !== 0));
  assert.notDeepEqual(rendered.pcm, first.pcm);
  assert.deepEqual(rendered.pcm, (await reference()).subarray(0, 3600 * 8));
  const restored = await edit(2, changed.revision);
  assert.deepEqual((await play(restored.revision)).pcm, first.pcm);
  const renders = resolve(root, ".audio", "renders");
  const manifests = (await readdir(renders)).filter(name => name.endsWith(".manifest.json"));
  assert.ok(manifests.length > 0);
  for (const name of manifests) {
    assert.equal(JSON.parse(await readFile(resolve(renders, name), "utf8")).intent, "preview");
  }
});

test("Interactive live-state admission does not charge unused serialized synth checkpoints", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-live-state-"));
  const voice = subtractive({
    oscillators: [{wave: "sine"}, {wave: "triangle"}, {wave: "saw"}, {wave: "square"}],
    filter: {cutoff: hz(900), resonance: norm(.1)},
  }).voices(1);
  const arrangement = arrange(...Array.from({length: 200}, (_, bar) => section(`bar-${bar}`, {
    length: beats(4),
    layers: Array.from({length: 12}, (_, part) => s(voice).pattern("x ~ ~ ~").id(`part-${bar}-${part}`)),
  })));
  const song = project({tempo: bpm(96), arrangement,
    master: master({input: bus({id: "main", input: arrangement})}), executionContext: {projectRoot: root}});
  try {
    const {prepared} = await prepareProject(song);
    await assert.rejects(() => NativeDevSession.open(prepared, 48000, "fast"), exceedsSessionStateLimit);
    const session = await NativeDevSession.open(prepared, 48000, "interactive");
    try {
      assert.ok(session.opened.completeStateBytesBound < 16 * 1024 * 1024);
      for (const seconds of [0, 180, 490, 13]) {
        const frame = seconds * 48000;
        await session.seekFrames(frame);
        const audio = await session.advanceFrames(frame, frame + 3600);
        assert.equal(audio.frames, 3600);
        const pcm = audio.bytes.subarray(44);
        let peak = 0;
        for (let offset = 0; offset < pcm.length; offset += 4) {
          const sample = pcm.readFloatLE(offset);
          assert.ok(Number.isFinite(sample));
          peak = Math.max(peak, Math.abs(sample));
        }
        assert.ok(peak > 0, `native PCM at ${seconds}s`);
      }
      const revised = project({tempo: bpm(96), arrangement,
        master: master({input: bus({id: "main", input: arrangement, gain: dB(-3)})}),
        executionContext: {projectRoot: root}});
      await session.prepareRevision((await prepareProject(revised)).prepared, 1);
      let status = await session.candidateStatus(1);
      for (let attempt = 0; status.state === "preparing" && attempt < 200; attempt++) {
        // The active worker continues delivering while a separate thread builds
        // a candidate. Only activation can make that candidate produce PCM.
        const frame = session.opened.cursorFrame;
        assert.equal((await session.advanceFrames(frame, frame + 512)).frames, 512);
        await new Promise(resolve => setTimeout(resolve, 5));
        status = await session.candidateStatus(1);
      }
      assert.equal(status.state, "ready", JSON.stringify(status));
      if (status.state !== "ready") throw Error("candidate was not prepared");
      const activeBytes = session.opened.pendingPcmBytesBound;
      const candidateBytes = status.candidate.pendingPcmBytesBound;
      assert.ok(activeBytes + candidateBytes > 16 * 1024 * 1024, "regresses duplicate future-workspace charging");
      assert.ok(Math.max(activeBytes, candidateBytes) <= 16 * 1024 * 1024);
      assert.equal((await session.applyRevision(1)).classification, "fader");
      const frame = session.opened.cursorFrame;
      assert.equal((await session.advanceFrames(frame, frame + 3600)).frames, 3600);
    } finally { await session.close(); }
  } finally { await rm(root, {recursive: true, force: true}); }
});

test("checkpoint byte admission falls back for Exact and refuses oversized Fast state", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-checkpoint-voice-bound-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `
import { standalone, s, instrument, sine, saturate, env, ms, norm, dB } from ${JSON.stringify(packageUrl)};
const voice = instrument(v => saturate(sine(v.note), norm(.2)), {
  ampEnvelope: env.adsr({attack: ms(0), decay: ms(0), sustain: norm(1), release: ms(5000)}),
}).voices(1024, { steal: "oldest" }).id("oversized-checkpoint-voice");
export default standalone(s(voice).pattern("x*1024").cycles(2).gain(dB(-60)).id("oversized-checkpoint-layer"));
`);
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const exactResponse = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...EXACT_REQUEST,
        revision: "revision-1",
        transportEpoch: 1,
        startSeconds: 0,
        endSeconds: 0.02,
      }),
    });
    assert.equal(exactResponse.status, 200);
    const exact = await exactResponse.json() as { excerpt: { backend: string } };
    assert.equal(exact.excerpt.backend, "exact-render", "oversized checkpoint state keeps the ordinary Exact path");

    const fastResponse = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        playbackMode: "fast",
        playbackProfile: "limiter-envelope-audition-v1",
        revision: "revision-1",
        transportEpoch: 2,
        startSeconds: 0,
        endSeconds: 0.02,
      }),
    });
    const fastFailure = await fastResponse.json() as { error: { code: string } };
    assert.equal(fastResponse.status, 400, JSON.stringify(fastFailure));
    assert.equal(fastFailure.error.code, "UNSUPPORTED_FAST_AUDITION");
  } finally {
    await stopDev(started);
  }
});

test("Fast serial authored effects reach the player server while Exact keeps ordinary fallback", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-fast-serial-server-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `
import { arrange, beats, bpm, bus, compressor, dB, dbfs, eq, hz, kick808, master, ms, norm, project, q, ratio, reverb, s, section } from ${JSON.stringify(packageUrl)};
const part = s(kick808().id("server-serial-kick")).pattern("x").id("server-serial-part");
const song = arrange(section("server-serial-section", { length: beats(1), layers: [part] })).id("server-serial-song");
const tone = eq([{ type: "highpass", frequency: hz(35), q: q(0.8) }]).id("server-serial-eq");
const dynamics = compressor({ threshold: dbfs(-18), ratio: ratio(2), attack: ms(3), release: ms(40), lookahead: ms(2) }).id("server-serial-compressor");
const room = reverb({ size: norm(0.35), decay: ms(120), damping: norm(0.4), predelay: ms(2), mix: norm(0.2), maxTail: ms(40) }).id("server-serial-room");
export default project({ arrangement: song, master: master({ input: bus({ id: "server-serial-main", input: song, chain: [tone], gain: dB(-1) }), chain: [dynamics, room] }), tempo: bpm(300) });
`);
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const requestMode = async (playbackMode: "exact" | "fast", transportEpoch: number) => {
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          playbackMode,
          playbackProfile: playbackMode === "exact" ? "exact-playback-v1" : "limiter-envelope-audition-v1",
          revision: "revision-1",
          transportEpoch,
          startSeconds: 0,
          endSeconds: 0.02,
        }),
      });
      assert.equal(response.status, 200);
      return (await response.json()) as { excerpt: {
        backend: string;
        playbackMode: string;
        accuracy: string;
        playbackDurationFrames: number;
        work?: { sourceFrames: number; effectFrames: number; effectStateBytesBound: number };
      } };
    };
    const fast = await requestMode("fast", 1);
    assert.equal(fast.excerpt.backend, "native-session");
    assert.equal(fast.excerpt.playbackMode, "fast");
    assert.equal(fast.excerpt.accuracy, "approximate");
    assert(fast.excerpt.work && fast.excerpt.work.effectFrames > 0);
    assert(fast.excerpt.work && fast.excerpt.work.effectStateBytesBound > 0);
    const state = (await devState(origin, headers)) as { durationFrames: number; sampleRate: number };
    assert(fast.excerpt.playbackDurationFrames > state.durationFrames, "Fast exposes the finite routed tail");

    const tailResponse = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        playbackMode: "fast",
        playbackProfile: "limiter-envelope-audition-v1",
        revision: "revision-1",
        transportEpoch: 2,
        startSeconds: state.durationFrames / state.sampleRate,
        endSeconds: (state.durationFrames + 240) / state.sampleRate,
      }),
    });
    assert.equal(tailResponse.status, 200);
    const tail = (await tailResponse.json()) as { excerpt: {
      endFrame: number;
      processedFromFrame: number;
      work: { sourceFrames: number };
    } };
    assert.equal(tail.excerpt.endFrame, state.durationFrames + 240);
    assert.equal(tail.excerpt.processedFromFrame, 960);
    assert.equal(
      tail.excerpt.work.sourceFrames,
      8_544,
      "aggregated preparation work is exposed while the project-end tail adds no duplicate source frames",
    );

    const exact = await requestMode("exact", 3);
    assert.equal(exact.excerpt.backend, "exact-render");
    assert.equal(exact.excerpt.playbackMode, "exact");
    assert.equal(exact.excerpt.accuracy, "exact");
  } finally {
    await stopDev(started);
  }
});

test("the 150-second routed benchmark returns Fast audio before full-song DSP", async () => {
  const started = await startDev(resolve("benchmarks/dev-loop/routed.ts"));
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const state = await devState(origin, headers) as { durationFrames: number; sampleRate: number };
    assert(state.durationFrames >= 150 * state.sampleRate);
    const response = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        playbackMode: "fast",
        playbackProfile: "limiter-envelope-audition-v1",
        revision: "revision-1",
        transportEpoch: 1,
        startSeconds: 0,
        endSeconds: 0.05,
      }),
    });
    assert.equal(response.status, 200);
    const value = await response.json() as { excerpt: {
      backend: string;
      playbackDurationFrames: number;
      work: { sourceFrames: number; timelineFrames: number; effectFrames: number };
    } };
    assert.equal(value.excerpt.backend, "native-session");
    assert(value.excerpt.playbackDurationFrames > state.durationFrames);
    // The source voices and parallel drum send each declare 800 frames of
    // nonlinear delay. Cold preparation includes both while processing only
    // the demanded excerpt plus bounded route lookahead.
    assert(value.excerpt.work.sourceFrames <= Math.ceil(0.06 * state.sampleRate) + 1_600);
    assert.equal(value.excerpt.work.timelineFrames, value.excerpt.work.sourceFrames);
    assert(value.excerpt.work.sourceFrames < state.durationFrames / 1_000);
    assert(value.excerpt.work.effectFrames > value.excerpt.work.sourceFrames);
  } finally {
    await stopDev(started);
  }
});

test("complete routed checkpoints restore late and backward Fast demands without prefix work", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-routed-checkpoint-"));
  const environment = {
    AUDIOCODE_BENCH_PROJECT_ROOT: root,
    AUDIOCODE_BENCH_ARTIFACT_ROOT: resolve(root, ".audio"),
  };
  const request = async (
    origin: string,
    headers: { Origin: string; Cookie: string },
    startSeconds: number,
    endSeconds: number,
    transportEpoch: number,
  ) => {
    const response = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        playbackMode: "fast",
        playbackProfile: "limiter-envelope-audition-v1",
        revision: "revision-1",
        transportEpoch,
        startSeconds,
        endSeconds,
      }),
    });
    assert.equal(response.status, 200);
    return (await response.json()) as { excerpt: {
      url: string;
      restoredFromFrame: number | null;
      checkpointHash: string | null;
      checkpointStateBytes: number;
      work: { sourceFrames: number; timelineFrames: number; effectFrames: number };
    } };
  };

  const producer = await startDev(
    resolve("benchmarks/dev-loop/routed.ts"),
    undefined,
    resolve("tests/support/dev-server.mjs"),
    environment,
  );
  let uninterrupted: Buffer;
  try {
    const authenticated = await authenticate(producer.startup.url);
    for (let start = 0, epoch = 1; start < 120; start += 2, epoch += 1) {
      await request(authenticated.origin, authenticated.headers, start, start + 2, epoch);
    }
    const value = await request(authenticated.origin, authenticated.headers, 120, 120.05, 61);
    uninterrupted = Buffer.from(await (
      await fetch(`${authenticated.origin}${value.excerpt.url}`, { headers: authenticated.headers })
    ).arrayBuffer());
    let cursor = 120.05;
    let epoch = 62;
    while (cursor < 150) {
      const end = Math.min(150, cursor + 2);
      await request(authenticated.origin, authenticated.headers, cursor, end, epoch);
      cursor = end;
      epoch += 1;
    }
  } finally {
    await stopDev(producer);
  }

  const schemaDirectory = resolve(root, ".audio", "cache", "schema-2_28");
  const profiles = (await readdir(schemaDirectory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("profile-"));
  assert.equal(profiles.length, 1);
  const states = (await readdir(resolve(schemaDirectory, profiles[0]!.name, "states"), {
    withFileTypes: true,
  })).filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));
  assert.equal(states.length, 128, "complete checkpoint retention is capped deterministically");
  // This scenario must exercise restored source/route state, independently of
  // PR-12's pre-fader PCM reuse. Remove only this owned test's dependency PCM.
  const dependencyRoot = resolve(schemaDirectory, profiles[0]!.name, "dependencies");
  assert.ok((await readdir(dependencyRoot)).length > 0);
  await rm(dependencyRoot, { recursive: true });

  const restarted = await startDev(
    resolve("benchmarks/dev-loop/routed.ts"),
    undefined,
    resolve("tests/support/dev-server.mjs"),
    environment,
  );
  try {
    const authenticated = await authenticate(restarted.startup.url);
    const value = await request(authenticated.origin, authenticated.headers, 120, 120.05, 1);
    assert.equal(value.excerpt.restoredFromFrame, 120 * 48_000);
    assert(value.excerpt.checkpointHash && value.excerpt.checkpointStateBytes > 0);
    assert.equal(value.excerpt.work.sourceFrames, Math.round(0.05 * 48_000));
    assert(value.excerpt.work.timelineFrames < 120 * 48_000 / 1_000);
    assert(value.excerpt.work.effectFrames < 120 * 48_000);
    const restored = Buffer.from(await (
      await fetch(`${authenticated.origin}${value.excerpt.url}`, { headers: authenticated.headers })
    ).arrayBuffer());
    assert.deepEqual(restored, uninterrupted, "120-second process restart restore preserves Fast PCM");

    const checkpointRoot = resolve(
      schemaDirectory,
      profiles[0]!.name,
      "states",
      value.excerpt.checkpointHash!.slice("sha256:".length),
    );
    const statePath = resolve(checkpointRoot, "state.json");
    const manifestPath = resolve(checkpointRoot, "manifest.json");
    const state = JSON.parse(await readFile(statePath, "utf8")) as {
      route: { nodes: Array<{ width: null | { state: null | { lowSideBits: string } } }> };
    };
    const statefulWidth = state.route.nodes
      .map((node) => node.width?.state)
      .find((widthState) => widthState !== null && widthState !== undefined);
    assert(statefulWidth, "the routed corpus checkpoint retains mono-below width state");
    statefulWidth.lowSideBits = "9221120237041090560";
    const stateBytes = Buffer.from(`${JSON.stringify(state)}\n`);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
      stateHash: string;
      stateBytes: number;
    };
    manifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
    manifest.stateBytes = stateBytes.byteLength;
    await writeFile(statePath, stateBytes);
    await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

    const backward = await request(authenticated.origin, authenticated.headers, 120, 120.04, 2);
    assert.equal(
      backward.excerpt.restoredFromFrame,
      119 * 48_000,
      "self-consistent invalid nested route state falls back atomically",
    );
    const repeated = Buffer.from(await (
      await fetch(`${authenticated.origin}${backward.excerpt.url}`, { headers: authenticated.headers })
    ).arrayBuffer());
    assert.deepEqual(
      repeated.subarray(44),
      uninterrupted.subarray(44, 44 + Math.round(0.04 * 48_000) * 8),
      "120-second backward restore repeats exact Fast PCM",
    );
  } finally {
    await stopDev(restarted);
  }
});

test("standalone native session chunks concatenate to the ordinary full render", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-session-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `import { standalone, sine, hz, dB, sec } from ${JSON.stringify(packageUrl)};\nexport default standalone(sine(hz(275)).gain(dB(-9)).id("session-tone"), { duration: sec(4.25) });\n`);
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const chunks: Buffer[] = [];
    const ranges = [[0, 2], [2, 4], [4, 4.25]] as const;
    for (const [index, [startSeconds, endSeconds]] of ranges.entries()) {
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ ...EXACT_REQUEST, revision: "revision-1", transportEpoch: index + 1, startSeconds, endSeconds }),
      });
      assert.equal(response.status, 200);
      const value = await response.json() as {
        excerpt: {
          backend: string;
          url: string;
          startFrame: number;
          endFrame: number;
          processedFromFrame: number;
          processedToFrame: number;
        };
      };
      assert.equal(value.excerpt.backend, "native-session");
      assert.equal(value.excerpt.startFrame, Math.round(startSeconds * 48_000));
      assert.equal(value.excerpt.endFrame, Math.round(endSeconds * 48_000));
      assert.equal(value.excerpt.processedFromFrame, value.excerpt.startFrame);
      assert.equal(value.excerpt.processedToFrame, value.excerpt.endFrame);
      const wav = Buffer.from(await (await fetch(`${origin}${value.excerpt.url}`, { headers })).arrayBuffer());
      chunks.push(wav.subarray(44));
    }

    const { stdout } = await execFileAsync(process.execPath, [
      resolve("dist/cli.js"), "render", "master", projectPath,
      "--range", "seconds:0..4.25", "--json",
    ], { encoding: "utf8" });
    const rendered = JSON.parse(stdout) as { path: string };
    const oracle = await readFile(rendered.path);
    assert.deepEqual(Buffer.concat(chunks), oracle.subarray(44), "session partition PCM equals the ordinary full-render oracle");

    let cancellationSignal = sine(hz(275));
    for (let index = 0; index < 96; index += 1) cancellationSignal = cancellationSignal.gain(dB(-0.01));
    const direct = standalone(cancellationSignal.id("cancel-session-tone"), {
      duration: sec(4.25),
      executionContext: { projectRoot: root, artifactRoot: resolve(root, ".direct-audio") },
    });
    const cancellable = await NativeDevSession.open((await prepareProject(direct)).prepared);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      cancellable.advance(0, 2, controller.signal),
      (error: unknown) => (error as { code?: string }).code === "CANCELLED",
    );
    const cancelledAt = await cancellable.close();
    assert(
      cancelledAt !== undefined && cancelledAt < 96_000 && cancelledAt % 512 === 0,
      `cancel stopped before completion at native block boundary ${cancelledAt}`,
    );
  } finally {
    await stopDev(started);
  }
});

test("complete graph session checkpoints restore exact suffix PCM across native restart", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-complete-checkpoint-"));
  const authored = standalone(delay(
    sine(hz(281)).gain(dB(-15)),
    { time: ms(13), feedback: norm(0.37), damping: norm(0.2), maxTail: ms(80) },
  ).id("complete-session-delay"), {
    duration: sec(4.25),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".audio") },
  });
  const prepared = (await prepareProject(authored)).prepared;
  const first = await NativeDevSession.open(prepared);
  const racing = await NativeDevSession.open(prepared);
  try {
    const [firstAudio, racedAudio] = await Promise.all([
      first.advanceFrames(0, 96_000),
      racing.advanceFrames(0, 96_000),
    ]);
    assert.deepEqual(firstAudio.bytes, racedAudio.bytes, "same-key checkpoint publishers preserve identical PCM");
    await first.advanceFrames(96_000, 144_000);
  } finally {
    await Promise.all([first.close(), racing.close()]);
  }

  const restored = await NativeDevSession.open(prepared);
  let checkpointHash = "";
  const engineProfileHash = restored.opened.engineProfileHash;
  try {
    const seek = await restored.seekFrames(120_000);
    assert.equal(seek.restoredFrame, 96_000);
    assert.equal(seek.cursorFrame, 96_000);
    assert(seek.checkpointHash && seek.checkpointStateBytes > 0);
    checkpointHash = seek.checkpointHash;
    await restored.advanceFrames(96_000, 120_000);
    const suffix = await restored.advanceFrames(120_000, 144_000);
    const oracle = await render(authored, "master", {
      range: sec(2.5, 3), quality: "preview", intent: "preview", encoding: "wav-f32", tail: "truncate",
    });
    assert.deepEqual(suffix.bytes, await readFile(oracle.path), "restored dev PCM equals the ordinary exact range");
  } finally {
    await restored.close();
  }

  const fast = await NativeDevSession.open(prepared, 48_000, "fast", "limiter-envelope-audition-v1");
  try {
    const isolated = await fast.seekFrames(120_000);
    assert.equal(isolated.restoredFrame, null, "Exact checkpoints cannot satisfy Fast audition");
    assert.equal(isolated.cursorFrame, 0);
  } finally {
    await fast.close();
  }

  const profileDigest = engineProfileHash.slice("sha256:".length);
  const checkpointDigest = checkpointHash.slice("sha256:".length);
  const statePath = resolve(
    prepared.artifactRoot,
    "cache",
    "schema-2_28",
    `profile-${profileDigest}`,
    "states",
    checkpointDigest,
    "state.json",
  );
  await writeFile(statePath, "{\"corrupt\":true}\n");
  const fallback = await NativeDevSession.open(prepared);
  try {
    const seek = await fallback.seekFrames(120_000);
    assert.equal(seek.restoredFrame, 48_000, "corrupt newest state is quarantined before an older verified fallback");
  } finally {
    await fallback.close();
  }
});

test("complete graph session checkpoints restore exact suffix PCM at every supported sample rate", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-complete-checkpoint-rates-"));
  const authored = standalone(delay(
    sine(hz(317)).gain(dB(-17)),
    { time: ms(11), feedback: norm(0.29), damping: norm(0.18), maxTail: ms(70) },
  ).id("complete-session-delay-rates"), {
    duration: sec(4.25),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".audio") },
  });
  const prepared = (await prepareProject(authored)).prepared;

  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const producer = await NativeDevSession.open(prepared, sampleRate);
    try {
      let cursor = 0;
      while (cursor < sampleRate * 2) {
        const end = Math.min(sampleRate * 2, cursor + producer.opened.maxAdvanceFrames);
        await producer.advanceFrames(cursor, end);
        cursor = end;
      }
    } finally {
      await producer.close();
    }

    const restored = await NativeDevSession.open(prepared, sampleRate);
    try {
      const suffixStart = Math.round(sampleRate * 2.5);
      const suffixEnd = sampleRate * 3;
      const seek = await restored.seekFrames(suffixStart);
      assert.equal(seek.restoredFrame, sampleRate * 2);
      await restored.advanceFrames(sampleRate * 2, suffixStart);
      const suffix = await restored.advanceFrames(suffixStart, suffixEnd);
      const oracle = await render(authored, "master", {
        sampleRate,
        range: sec(2.5, 3),
        quality: "preview",
        intent: "preview",
        encoding: "wav-f32",
        tail: "truncate",
      });
      assert.deepEqual(suffix.bytes, await readFile(oracle.path), `${sampleRate} Hz restored PCM is exact`);
    } finally {
      await restored.close();
    }
  }
});

test("dev coordinator restores a persistent graph checkpoint after process restart", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-checkpoint-restart-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `
import { standalone, sine, delay, hz, dB, ms, norm, sec } from ${JSON.stringify(packageUrl)};
export default standalone(delay(sine(hz(263)).gain(dB(-16)), {
  time: ms(17), feedback: norm(0.31), damping: norm(0.24), maxTail: ms(90),
}).id("restart-checkpoint-delay"), { duration: sec(4.25) });
`);

  const first = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(first.startup.url);
    const response = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...EXACT_REQUEST,
        clientId: "checkpoint-producer",
        revision: "revision-1",
        transportEpoch: 1,
        startSeconds: 0,
        endSeconds: 2,
      }),
    });
    assert.equal(response.status, 200);
  } finally {
    await stopDev(first);
  }

  const restarted = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(restarted.startup.url);
    const response = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...EXACT_REQUEST,
        clientId: "checkpoint-consumer",
        revision: "revision-1",
        transportEpoch: 1,
        startSeconds: 2.5,
        endSeconds: 3,
      }),
    });
    assert.equal(response.status, 200);
    const value = await response.json() as { excerpt: {
      url: string;
      restoredFromFrame: number;
      checkpointHash: string;
      checkpointStateBytes: number;
      processedFromFrame: number;
      processedToFrame: number;
    } };
    assert.equal(value.excerpt.restoredFromFrame, 96_000);
    assert.match(value.excerpt.checkpointHash, /^sha256:[a-f0-9]{64}$/);
    assert(value.excerpt.checkpointStateBytes > 0);
    assert.equal(value.excerpt.processedFromFrame, 96_000, "preparation accounting begins at the restored checkpoint");
    assert.equal(value.excerpt.processedToFrame, 144_000);

    const nativeWav = Buffer.from(await (await fetch(`${origin}${value.excerpt.url}`, { headers })).arrayBuffer());
    const { stdout } = await execFileAsync(process.execPath, [
      resolve("dist/cli.js"), "render", "master", projectPath,
      "--range", "seconds:2.5..3", "--tail", "truncate", "--json",
    ], { encoding: "utf8" });
    const rendered = JSON.parse(stdout) as { path: string };
    assert.deepEqual(nativeWav, await readFile(rendered.path), "coordinator restart restore preserves exact PCM");
  } finally {
    await stopDev(restarted);
  }
});

test("dev coordinator restores persistent playable and arrangement source checkpoints", async () => {
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  for (const sourceKind of ["playable", "arrangement"] as const) {
    const root = await mkdtemp(resolve(tmpdir(), `audiocode-dev-${sourceKind}-checkpoint-restart-`));
    const projectPath = resolve(root, "song.ts");
    const program = sourceKind === "playable"
      ? `
import { standalone, s, subtractive, env, ms, norm, dB } from ${JSON.stringify(packageUrl)};
const voice = subtractive({
  oscillators: [{ wave: "saw" }],
  ampEnvelope: env.adsr({ attack: ms(4), decay: ms(30), sustain: norm(0.65), release: ms(180) }),
}).voices(1, { steal: "oldest" }).id("coordinator-playable-voice");
export default standalone(s(voice).pattern("x x x x").cycles(8).gain(dB(-15)).id("coordinator-playable"));
`
      : `
import { project, arrange, section, s, subtractive, env, ms, norm, dB, beats, bpm, bus, master } from ${JSON.stringify(packageUrl)};
const voice = subtractive({
  oscillators: [{ wave: "triangle" }],
  ampEnvelope: env.adsr({ attack: ms(3), decay: ms(35), sustain: norm(0.6), release: ms(160) }),
}).voices(2, { steal: "quietest" }).id("coordinator-arrangement-voice");
const layer = s(voice).pattern("x ~ x x").gain(dB(-16)).id("coordinator-arrangement-layer");
const song = arrange(section("coordinator-section", { length: beats(2), layers: [layer] }).repeat(4)).id("coordinator-song");
export default project({ arrangement: song, master: master({ input: bus({ id: "coordinator-main", input: song }) }), tempo: bpm(120) });
`;
    await writeFile(projectPath, program);

    const produce = await startDev(projectPath);
    try {
      const { origin, headers } = await authenticate(produce.startup.url);
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...EXACT_REQUEST,
          clientId: `${sourceKind}-producer`,
          revision: "revision-1",
          transportEpoch: 1,
          startSeconds: 0,
          endSeconds: 2,
        }),
      });
      assert.equal(response.status, 200);
    } finally {
      await stopDev(produce);
    }

    const consume = await startDev(projectPath);
    try {
      const { origin, headers } = await authenticate(consume.startup.url);
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...EXACT_REQUEST,
          clientId: `${sourceKind}-consumer`,
          revision: "revision-1",
          transportEpoch: 1,
          startSeconds: 2.5,
          endSeconds: 3,
        }),
      });
      assert.equal(response.status, 200);
      const value = await response.json() as { excerpt: {
        restoredFromFrame: number;
        processedFromFrame: number;
        processedToFrame: number;
      } };
      assert.equal(value.excerpt.restoredFromFrame, 96_000, `${sourceKind} coordinator restores two-second state`);
      assert.equal(
        value.excerpt.processedFromFrame,
        96_000,
        `${sourceKind} preparation accounting begins at the restored checkpoint`,
      );
      assert.equal(value.excerpt.processedToFrame, 144_000);
    } finally {
      await stopDev(consume);
    }
  }
});

test("shared standalone graph execution carries convolution through ordinary and dev drivers", async () => {
  const impulseRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-shared-graph-ir-"));
  const impulseWav = await render(standalone(mix(
    pan(impulse(), bipolar(-1), { law: "linear" }),
    pan(impulse(), bipolar(1), { law: "linear" }),
  ), {
    duration: sec(0.005),
    executionContext: { projectRoot: impulseRoot },
  }), "master");
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-shared-graph-"));
  await registry(root).import(impulseWav.path, { as: "irs/dev-session" });
  const authored = standalone(convolve(
    sine(hz(237)).gain(dB(-15)),
    sample("irs/dev-session"),
    { mix: norm(0.4) },
  ).id("shared-convolution"), {
    duration: sec(0.03),
    executionContext: { projectRoot: root },
  });
  const prepared = (await prepareProject(authored)).prepared;

  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    for (const mode of ["exact", "fast"] as const) {
      const ordinary = await render(authored, "master", {
        sampleRate,
        quality: "preview",
        intent: "preview",
        encoding: "wav-f32",
        tail: mode === "exact" ? "truncate" : "auto",
      });
      const oracle = await readFile(ordinary.path);
      const oracleFrames = oracle.readUInt32LE(40) / 8;
      const session = await NativeDevSession.open(
        prepared,
        sampleRate,
        mode,
        mode === "exact" ? "exact-playback-v1" : "limiter-envelope-audition-v1",
      );
      try {
        assert.equal(session.opened.capability, "standalone-graph-v2");
        assert.equal(session.opened.durationFrames, oracleFrames);
        assert.equal(
          session.opened.routeTailFrames,
          mode === "exact" ? 0 : oracleFrames - session.opened.sourceDurationFrames,
        );
        const chunks: Buffer[] = [];
        let cursor = 0;
        let partition = 1;
        let sourceWork = 0;
        while (cursor < oracleFrames) {
          const end = Math.min(oracleFrames, cursor + partition);
          const chunk = await session.advanceFrames(cursor, end);
          chunks.push(chunk.bytes.subarray(44));
          sourceWork += chunk.work.sourceFrames;
          cursor = end;
          partition = partition % 512 + 1;
        }
        assert.equal(sourceWork, oracleFrames, "shared graph state advances every demanded frame once");
        assert.equal(await session.close(), oracleFrames);
        assert.deepEqual(
          Buffer.concat(chunks),
          oracle.subarray(44),
          `${sampleRate} Hz ${mode} convolution matches ordinary PCM under nonuniform partitions`,
        );
      } finally {
        session.kill();
      }
    }
  }

  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `
import { convolve, dB, hz, norm, sample, sec, sine, standalone } from ${JSON.stringify(packageUrl)};
export default standalone(convolve(
  sine(hz(237)).gain(dB(-15)),
  sample("irs/dev-session"),
  { mix: norm(0.4) },
).id("shared-convolution-server"), { duration: sec(0.03), executionContext: { projectRoot: import.meta.dirname } });
`);
  const ordinary = await render(authored, "master", {
    sampleRate: 48_000,
    quality: "preview",
    intent: "preview",
    encoding: "wav-f32",
    tail: "auto",
  });
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const response = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        playbackMode: "fast",
        playbackProfile: "limiter-envelope-audition-v1",
        transportEpoch: 1,
        startSeconds: 0,
        endSeconds: 0.01,
      }),
    });
    assert.equal(response.status, 200);
    const delivered = (await response.json()) as {
      excerpt: { backend: string; url: string; startFrame: number; endFrame: number };
    };
    assert.equal(delivered.excerpt.backend, "native-session");
    assert.deepEqual([delivered.excerpt.startFrame, delivered.excerpt.endFrame], [0, 480]);
    const audioResponse = await fetch(`${origin}${delivered.excerpt.url}`, { headers });
    assert.equal(audioResponse.status, 200);
    const deliveredWav = Buffer.from(await audioResponse.arrayBuffer());
    const ordinaryWav = await readFile(ordinary.path);
    assert.deepEqual(deliveredWav.subarray(44), ordinaryWav.subarray(44, 44 + 480 * 8));
  } finally {
    await stopDev(started);
  }
});

test("shared graph execution retains direct samples and materializations across drivers", async () => {
  const sourceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-shared-assets-source-"));
  const sourceWav = await render(standalone(impulse(), {
    duration: sec(0.007),
    executionContext: { projectRoot: sourceRoot },
  }), "master");
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-shared-assets-"));
  await registry(root).import(sourceWav.path, { as: "samples/shared" });
  const cases = [
    ["sample", standalone(sample("samples/shared"), { executionContext: { projectRoot: root } })],
    ["materialization", standalone(
      sine(hz(313)).gain(dB(-12)).freeze({ duration: ms(17) }),
      { executionContext: { projectRoot: root } },
    )],
  ] as const;

  for (const [label, authored] of cases) {
    const prepared = (await prepareProject(authored)).prepared;
    for (const sampleRate of [44_100, 48_000, 96_000] as const) {
      const ordinary = await render(authored, "master", {
        sampleRate,
        quality: "preview",
        intent: "preview",
        encoding: "wav-f32",
        tail: "truncate",
      });
      const oracle = await readFile(ordinary.path);
      const frames = oracle.readUInt32LE(40) / 8;
      const session = await NativeDevSession.open(prepared, sampleRate);
      try {
        assert.equal(session.opened.capability, "standalone-graph-v2");
        assert.equal(session.opened.durationFrames, frames);
        const chunks: Buffer[] = [];
        let cursor = 0;
        for (const size of [1, 37, 509, 7_919]) {
          if (cursor >= frames) break;
          const end = Math.min(frames, cursor + size);
          chunks.push((await session.advanceFrames(cursor, end)).bytes.subarray(44));
          cursor = end;
        }
        if (cursor < frames) {
          chunks.push((await session.advanceFrames(cursor, frames)).bytes.subarray(44));
        }
        assert.equal(await session.close(), frames);
        assert.deepEqual(
          Buffer.concat(chunks),
          oracle.subarray(44),
          `${label} ${sampleRate} Hz partitions match ordinary PCM`,
        );
      } finally {
        session.kill();
      }
    }
  }
});

test("shared graph PCM admits a long repeated clip timeline without duplicating its source", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-shared-clip-bytes-"));
  const signal = sine(hz(311)).gain(dB(-18));
  const source = await render(standalone(signal, { duration: sec(2), executionContext: { projectRoot: root } }), "master");
  const reference = (await readFile(source.path)).subarray(44);
  await registry(root).import(source.path, { as: "shared/tone" });
  for (const audioSource of [sample("shared/tone"), signal.freeze({ duration: ms(2000) })]) {
    const clip = audioClip(audioSource, { duration: beats(2) }).id("shared-long-clip");
    const song = arrange(section("shared-long-section", { length: beats(2), layers: [clip] }).repeat(100));
    const authored = project({ arrangement: song, tempo: bpm(60),
      master: master({ input: bus({ id: "shared-long-root", input: song }) }), executionContext: { projectRoot: root } });
    const { prepared } = await prepareProject(authored);
    const previousAudit = process.env.AUDIOCODE_EXECUTION_AUDIT;
    let session: NativeDevSession;
    try {
      process.env.AUDIOCODE_EXECUTION_AUDIT = "1";
      session = await NativeDevSession.open(prepared, 48000, "fast");
    } finally {
      if (previousAudit === undefined) delete process.env.AUDIOCODE_EXECUTION_AUDIT;
      else process.env.AUDIOCODE_EXECUTION_AUDIT = previousAudit;
    }
    try {
      assert.equal(session.opened.sourceDurationFrames, 200 * 48000);
      assert.ok(session.opened.sourceDurationFrames * 8 > 64 * 1024 * 1024, "old timeline-byte proxy would refuse this score");
      const chunks: Buffer[] = [];
      let cursor = 0;
      for (const end of [4800, 48000, 96000, 100800]) {
        const audio = await session.advanceFrames(cursor, end);
        if (audio.executionAudit?.peakRssBytes != null) {
          assert.ok(audio.executionAudit.peakRssBytes < 64 * 1024 * 1024,
            "100 placements retain one small PCM object, not 100 source copies");
        }
        chunks.push(audio.bytes.subarray(44)); cursor = end;
      }
      assert.deepEqual(Buffer.concat(chunks), Buffer.concat([reference, reference.subarray(0, 4800 * 8)]),
        "independent source PCM repeats with separate placement cursors");
      const restored = await session.seekFrames(96000);
      assert.equal(restored.restoredFrame, 96000);
      assert.deepEqual((await session.advanceFrames(96000, 100800)).bytes.subarray(44), reference.subarray(0, 4800 * 8));
    } finally { await session.close(); }
  }
});

test("the server delivers one shared playable and repeated mixed-clip timeline", async () => {
  const sourceRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-shared-timeline-source-"));
  const sourceWav = await render(standalone(impulse(), {
    duration: sec(0.012),
    executionContext: { projectRoot: sourceRoot },
  }), "master");
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-shared-timeline-"));
  await registry(root).import(sourceWav.path, { as: "samples/timeline" });
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `
import { arrange, audioClip, beats, bpm, bus, dB, hz, kick808, master, ms, project, s, sample, section, sine } from ${JSON.stringify(packageUrl)};
const hit = s(kick808({ decay: ms(18) }).id("shared-timeline-hit")).pattern("x ~").gain(dB(-12)).id("shared-timeline-pattern");
const frozen = sine(hz(401)).gain(dB(-18)).freeze({ duration: ms(30) }).id("shared-timeline-frozen");
const frozenClip = audioClip(frozen, { start: beats(0.01), duration: beats(0.03) }).id("shared-timeline-frozen-clip");
const sampleClip = audioClip(sample("samples/timeline"), { start: beats(0.05), duration: beats(0.02) }).id("shared-timeline-sample-clip");
const song = arrange(section("shared-timeline-section", { length: beats(0.1), layers: [hit, frozenClip, sampleClip] }).repeat(2)).id("shared-timeline-song");
export default project({ arrangement: song, master: master({ input: bus({ id: "shared-timeline-main", input: song }) }), tempo: bpm(60), executionContext: { projectRoot: import.meta.dirname } });
`);
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const response = await fetch(`${origin}/api/excerpts`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        playbackMode: "exact",
        playbackProfile: "exact-playback-v1",
        transportEpoch: 1,
        startSeconds: 0,
        endSeconds: 0.05,
      }),
    });
    assert.equal(response.status, 200);
    const delivered = (await response.json()) as {
      excerpt: { backend: string; url: string; startFrame: number; endFrame: number; work: { timelineFrames: number; clipFrames: number } };
    };
    assert.equal(delivered.excerpt.backend, "native-session");
    assert.deepEqual([delivered.excerpt.startFrame, delivered.excerpt.endFrame], [0, 2_400]);
    assert.equal(delivered.excerpt.work.timelineFrames, 3_200, "timeline work includes the 800-frame voice delay");
    assert(delivered.excerpt.work.clipFrames > 0);
    const audio = await fetch(`${origin}${delivered.excerpt.url}`, { headers });
    assert.equal(audio.status, 200);
    assert.equal(audio.headers.get("cache-control"), "private, immutable, max-age=31536000");
    assert.equal(Buffer.from(await audio.arrayBuffer()).readUInt32LE(40) / 8, 2_400);
  } finally {
    await stopDev(started);
  }
});

test("native range normalization owns fractional seek frames across rates and wire boundaries", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-native-range-"));
  const authored = standalone(sine(hz(317)).gain(dB(-9)).id("native-range-tone"), {
    duration: sec(0.01),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".audio") },
  });
  const prepared = (await prepareProject(authored)).prepared;

  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const ordinary = await render(authored, "master", {
      sampleRate,
      quality: "preview",
      intent: "preview",
      encoding: "wav-f32",
      tail: "truncate",
    });
    const oracle = await readFile(ordinary.path);
    const half = 9.5 / sampleRate;
    const ranges = [
      [2.5 / sampleRate, 20 / sampleRate],
      [adjacentFloat(half, -1), 20 / sampleRate],
      [half, 20 / sampleRate],
      [adjacentFloat(half, 1), 20 / sampleRate],
      [4 / sampleRate, 12.5 / sampleRate],
    ] as const;
    const halfFrames: number[] = [];
    for (const [index, [startSeconds, endSeconds]] of ranges.entries()) {
      const session = await NativeDevSession.open(
        prepared,
        sampleRate,
        "fast",
        "limiter-envelope-audition-v1",
      );
      try {
        const normalized = await session.normalizeRange(startSeconds, endSeconds);
        if (index >= 1 && index <= 3) halfFrames.push(normalized.startFrame);
        if (normalized.startFrame > 0) {
          await session.advanceFrames(0, normalized.startFrame);
        }
        const audio = await session.advanceFrames(normalized.startFrame, normalized.endFrame);
        assert.deepEqual(
          [audio.startFrame, audio.endFrame, audio.frames, audio.bytes.readUInt32LE(40) / 8],
          [normalized.startFrame, normalized.endFrame, normalized.frames, normalized.frames],
          `${sampleRate} Hz normalized interval survives the native wire unchanged`,
        );
        assert.deepEqual(
          audio.bytes.subarray(44),
          oracle.subarray(44 + normalized.startFrame * 8, 44 + normalized.endFrame * 8),
          `${sampleRate} Hz normalized PCM matches the independent ordinary full-render slice`,
        );
      } finally {
        session.kill();
      }
    }
    assert(halfFrames[0]! <= halfFrames[1]! && halfFrames[1]! <= halfFrames[2]!, `${sampleRate} Hz adjacent floats normalize monotonically`);

    const invalid = await NativeDevSession.open(
      prepared,
      sampleRate,
      "fast",
      "limiter-envelope-audition-v1",
    );
    try {
      await assert.rejects(
        invalid.normalizeRange(3 / sampleRate, 3 / sampleRate),
        (error: unknown) => (error as { code?: string }).code === "INVALID_TIME_RANGE",
      );
      await assert.rejects(
        invalid.advanceFrames(0.5, 2),
        (error: unknown) => (error as { code?: string }).code === "INVALID_TIME_RANGE",
      );
    } finally {
      invalid.kill();
    }
  }
});

test("Fast limiter audition is partition-invariant, mode-distinct, and leaves Exact rendering unchanged", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-fast-limiter-"));
  const ceiling = limiter({ ceiling: dbtp(-18), release: ms(80) }).id("fast-master-limiter");
  const voice = subtractive({
    oscillators: [{ wave: "square" }],
    ampEnvelope: env.adsr({ attack: ms(1), decay: ms(12), sustain: norm(0.9), release: ms(20) }),
  }).voices(1, { steal: "oldest" }).id("fast-limiter-voice");
  const phrase = s(voice).pattern("x").id("fast-limiter-phrase");
  const song = arrange(section("fast-limiter-section", { length: beats(1), layers: [phrase] })).id("fast-limiter-song");
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "fast-main", input: song }), chain: [ceiling] }),
    tempo: bpm(300),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".audio") },
  });
  const prepared = (await prepareProject(authored)).prepared;

  await assert.rejects(
    NativeDevSession.open(prepared, 48_000, "exact", "exact-playback-v1"),
    (error: unknown) => (error as { code?: string }).code === "UNSUPPORTED_DEV_SESSION",
  );
  await assert.rejects(
    NativeDevSession.open(prepared, 48_000, "fast", "exact-playback-v1"),
    (error: unknown) => (error as { code?: string }).code === "INVALID_PLAYBACK_PROFILE",
  );

  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const whole = await NativeDevSession.open(prepared, sampleRate, "fast", "limiter-envelope-audition-v1");
    const partitioned = await NativeDevSession.open(prepared, sampleRate, "fast", "limiter-envelope-audition-v1");
    try {
      assert.equal(whole.opened.playbackMode, "fast");
      assert.equal(whole.opened.playbackProfile, "limiter-envelope-audition-v1");
      assert.notEqual(whole.opened.profileHash, whole.opened.engineProfileHash);
      const durationFrames = whole.opened.durationFrames;
      const oracle = await whole.advance(0, durationFrames / sampleRate);
      const chunks: Buffer[] = [];
      const sizes = [1, 37, 509, 128, 7, 512];
      let cursor = 0;
      let index = 0;
      while (cursor < durationFrames) {
        const end = Math.min(durationFrames, cursor + sizes[index % sizes.length]!);
        const chunk = await partitioned.advance(cursor / sampleRate, end / sampleRate);
        assert.equal(chunk.playbackMode, "fast");
        assert(chunk.work.limiterRetainedFrames <= Math.ceil(sampleRate * 0.005) + 24);
        chunks.push(chunk.bytes.subarray(44));
        cursor = end;
        index += 1;
      }
      assert.deepEqual(Buffer.concat(chunks), oracle.bytes.subarray(44), `${sampleRate} Hz Fast PCM is partition-invariant`);

      const exact = await render(authored, "master", {
        sampleRate,
        quality: "preview",
        intent: "preview",
        encoding: "wav-f32",
        tail: "truncate",
      });
      const exactWav = await readFile(exact.path);
      assert.notDeepEqual(oracle.bytes.subarray(44), exactWav.subarray(44), "Fast omits Exact whole-output correction");
    } finally {
      whole.kill();
      partitioned.kill();
    }
  }

  const longSong = arrange(
    section("fast-long-section", { length: beats(750), layers: [phrase] }),
  ).id("fast-long-song");
  const longProject = project({
    arrangement: longSong,
    master: master({ input: bus({ id: "fast-long-main", input: longSong }), chain: [ceiling] }),
    tempo: bpm(300),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".long-audio") },
  });
  const longSession = await NativeDevSession.open(
    (await prepareProject(longProject)).prepared,
    48_000,
    "fast",
    "limiter-envelope-audition-v1",
  );
  try {
    assert(longSession.opened.durationFrames >= 150 * 48_000);
    const firstAudio = await longSession.advance(0, 0.05);
    assert(firstAudio.work.sourceFrames <= Math.ceil(0.055 * 48_000));
    assert(firstAudio.work.sourceFrames < longSession.opened.durationFrames / 1_000, "first Fast audio precedes full-project DSP");
  } finally {
    longSession.kill();
  }
});

test("Fast serial bus and master effects equal an independent ordinary-render oracle", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-fast-serial-"));
  const voice = subtractive({
    oscillators: [{ wave: "saw" }, { wave: "triangle", detune: cents(5), level: dB(-9) }],
    ampEnvelope: env.adsr({ attack: ms(2), decay: ms(20), sustain: norm(0.75), release: ms(35) }),
  }).voices(2, { steal: "oldest" }).id("serial-voice");
  const phrase = s(voice).pattern("x x").id("serial-phrase");
  const song = arrange(section("serial-section", { length: beats(1), layers: [phrase] }).repeat(12)).id("serial-song");
  const rootEq = eq([{ type: "highpass", frequency: hz(45), q: q(0.8) }]).id("serial-root-eq");
  const rootCompressor = compressor({
    threshold: dbfs(-20),
    ratio: ratio(3),
    attack: ms(4),
    release: ms(45),
    knee: dB(2),
    lookahead: ms(3),
  }).id("serial-root-compressor");
  const rootDelay = delayFx({
    time: ms(9),
    feedback: norm(0.24),
    damping: norm(0.2),
    stereo: "ping-pong",
    mix: norm(0.3),
    maxTail: ms(60),
  }).id("serial-root-delay");
  const masterDrive = distortion({ drive: norm(0.23), kind: "tube", mix: norm(0.31) }).id("serial-master-drive");
  const masterRoom = reverb({
    size: norm(0.42),
    decay: ms(800),
    damping: norm(0.35),
    predelay: ms(4),
    mix: norm(0.2),
    maxTail: ms(1_200),
  }).id("serial-master-room");
  const authored = project({
    arrangement: song,
    master: master({
      input: bus({
        id: "serial-main",
        input: song,
        chain: [rootEq, rootCompressor, rootDelay],
        gain: dB(-2),
        pan: bipolar(0.17),
      }),
      chain: [masterDrive, masterRoom],
    }),
    tempo: bpm(300),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".audio") },
  });
  const prepared = (await prepareProject(authored)).prepared;

  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const ordinary = await render(authored, "master", {
      sampleRate,
      quality: "preview",
      intent: "preview",
      encoding: "wav-f32",
      tail: "auto",
    });
    const oracle = await readFile(ordinary.path);
    const session = await NativeDevSession.open(
      prepared,
      sampleRate,
      "fast",
      "limiter-envelope-audition-v1",
    );
    try {
      assert(session.opened.routeLatencyFrames > 0);
      assert(session.opened.routeTailFrames > 0);
      assert.equal(
        session.opened.durationFrames,
        session.opened.sourceDurationFrames + session.opened.routeTailFrames,
      );
      assert.equal(session.opened.durationFrames, oracle.readUInt32LE(40) / 8);
      assert(session.opened.effectStateBytesBound > 0 && session.opened.effectStateBytesBound <= 16 * 1024 * 1024);
      const chunks: Buffer[] = [];
      const sizes = [1, 511, 73, 257, 19, 512];
      let cursor = 0;
      let index = 0;
      let totalSourceFrames = 0;
      let totalTimelineFrames = 0;
      let totalEffectFrames = 0;
      while (cursor < session.opened.durationFrames) {
        const end = Math.min(session.opened.durationFrames, cursor + sizes[index % sizes.length]!);
        const chunk = await session.advance(cursor / sampleRate, end / sampleRate);
        assert.equal(chunk.work.effectStateBytesBound, session.opened.effectStateBytesBound);
        assert(chunk.work.effectRetainedFrames <= session.opened.effectStateBytesBound / 8);
        totalSourceFrames += chunk.work.sourceFrames;
        totalTimelineFrames += chunk.work.timelineFrames;
        totalEffectFrames += chunk.work.effectFrames;
        chunks.push(chunk.bytes.subarray(44));
        cursor = end;
        index += 1;
      }
      assert.equal(totalSourceFrames, session.opened.sourceDurationFrames, "source advances exactly once before the finite tail");
      assert.equal(totalTimelineFrames, session.opened.sourceDurationFrames, "timeline advances exactly once before the finite tail");
      assert(totalEffectFrames >= session.opened.durationFrames * 5);
      const actual = Buffer.concat(chunks);
      const expected = oracle.subarray(44);
      const firstDifference = actual.findIndex((byte, byteIndex) => byte !== expected[byteIndex]);
      assert.deepEqual(
        actual,
        expected,
        `${sampleRate} Hz serial Fast chunks equal the ordinary no-limiter oracle; first differing PCM frame ${Math.floor(firstDifference / 8)}`,
      );
    } finally {
      await session.close();
    }

    const restored = await NativeDevSession.open(
      prepared,
      sampleRate,
      "fast",
      "limiter-envelope-audition-v1",
    );
    try {
      const checkpointFrame = sampleRate * 3;
      const excerptEnd = checkpointFrame + Math.round(sampleRate * 0.05);
      assert(checkpointFrame > restored.opened.sourceDurationFrames);
      assert(excerptEnd < restored.opened.durationFrames);
      const seek = await restored.seekFrames(checkpointFrame);
      assert.equal(seek.restoredFrame, checkpointFrame);
      const suffix = await restored.advanceFrames(checkpointFrame, excerptEnd);
      assert.equal(suffix.work.sourceFrames, 0, "restored finite tail consumes no source twice");
      assert.deepEqual(
        suffix.bytes.subarray(44),
        oracle.subarray(44 + checkpointFrame * 8, 44 + excerptEnd * 8),
        `${sampleRate} Hz root/master checkpoint preserves finite-tail progress`,
      );
    } finally {
      await restored.close();
    }
  }
});

test("Fast send return preserves one shared source tap, pre/post fader semantics, and its final tail", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-fast-send-"));
  for (const preFader of [true, false]) {
    const kick = s(subtractive({
      oscillators: [{ wave: "triangle" }],
      ampEnvelope: env.adsr({ attack: ms(2), decay: ms(25), sustain: norm(0.65), release: ms(45) }),
    }).voices(2, { steal: "oldest" }).id(`send-voice-${preFader}`))
      .pattern("x x").id(`send-part-${preFader}`);
    const song = arrange(section(`send-section-${preFader}`, { length: beats(1), layers: [kick] }))
      .id(`send-song-${preFader}`);
    const source = bus({
      id: `send-source-${preFader}`,
      input: kick,
      chain: [compressor({
        threshold: dbfs(-18), ratio: ratio(2.5), attack: ms(3), release: ms(40), lookahead: ms(2),
      }).id(`send-compressor-${preFader}`)],
      gain: dB(-3),
      pan: bipolar(0.2),
    });
    const wet = send({
      id: `send-return-${preFader}`,
      source,
      level: dB(-8),
      preFader,
      chain: [
        delayFx({ time: ms(7), feedback: norm(0.22), damping: norm(0.3), stereo: "ping-pong", mix: norm(0.7), maxTail: ms(45) })
          .id(`send-delay-${preFader}`),
        reverb({ size: norm(0.35), decay: ms(160), damping: norm(0.4), predelay: ms(2), mix: norm(0.25), maxTail: ms(55) })
          .id(`send-reverb-${preFader}`),
      ],
      gain: dB(-2),
      pan: bipolar(-0.15),
    });
    const authored = project({
      arrangement: song,
      master: master({
        input: bus({ id: `send-main-${preFader}`, input: [source, wet], chain: [eq([{ type: "highpass", frequency: hz(30) }]).id(`send-main-eq-${preFader}`)] }),
        chain: [distortion({ drive: norm(0.16), kind: "tube", mix: norm(0.22) }).id(`send-master-drive-${preFader}`)],
      }),
      tempo: bpm(300),
      executionContext: { projectRoot: root, artifactRoot: resolve(root, `.audio-${preFader}`) },
    });
    const prepared = (await prepareProject(authored)).prepared;
    for (const sampleRate of [44_100, 48_000, 96_000] as const) {
      const ordinary = await render(authored, "master", {
        sampleRate, quality: "preview", intent: "preview", encoding: "wav-f32", tail: "auto",
      });
      const expected = (await readFile(ordinary.path)).subarray(44);
      const session = await NativeDevSession.open(prepared, sampleRate, "fast", "limiter-envelope-audition-v1");
      try {
        assert(session.opened.routeLatencyFrames > 0);
        assert(session.opened.routeTailFrames > 0);
        assert.equal(session.opened.durationFrames, expected.byteLength / 8);
        const chunks: Buffer[] = [];
        let cursor = 0;
        let sourceFrames = 0;
        const sizes = [37, 511, 128, 19, 257];
        let index = 0;
        while (cursor < session.opened.durationFrames) {
          const end = Math.min(session.opened.durationFrames, cursor + sizes[index % sizes.length]!);
          const chunk = await session.advance(cursor / sampleRate, end / sampleRate);
          sourceFrames += chunk.work.sourceFrames;
          chunks.push(chunk.bytes.subarray(44));
          cursor = end;
          index += 1;
        }
        assert.equal(sourceFrames, session.opened.sourceDurationFrames, "shared source advances once across dry and wet branches");
        assert.deepEqual(Buffer.concat(chunks), expected, `${sampleRate} Hz ${preFader ? "pre" : "post"}-fader send parity`);
      } finally {
        session.kill();
      }
    }
  }
});

test("Fast general route and checkpoints retain effects, ducking, width, sends, and compensation", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-fast-route-"));
  const kick = s(kick808({ decay: ms(90) }).id("route-kick"))
    .pattern("x ~ x ~").gain(dB(-12)).id("route-kick-part");
  const hats = s(subtractive({
    oscillators: [{ wave: "square" }],
    ampEnvelope: env.adsr({ attack: ms(1), decay: ms(12), sustain: norm(0.35), release: ms(30) }),
  }).voices(2, { steal: "oldest" }).id("route-hats"))
    .pattern("x x x x").gain(dB(-21)).id("route-hats-part");
  const bass = s(subtractive({
    oscillators: [{ wave: "triangle" }],
    ampEnvelope: env.adsr({ attack: ms(2), decay: ms(25), sustain: norm(0.7), release: ms(55) }),
  }).voices(1, { steal: "oldest" }).id("route-bass"))
    .pattern("x ~ ~ ~").gain(dB(-17)).id("route-bass-part");
  const ghost = s(kick808({ decay: ms(55) }).id("route-ghost"))
    .pattern("x ~ ~ x").id("route-ghost-part");
  const song = arrange(section("route-section", { length: beats(1), layers: [kick, hats, bass] }).repeat(12))
    .id("route-song");
  const drums = bus({
    id: "route-drums",
    input: kick,
    chain: [
      eq([{ type: "highpass", frequency: hz(28) }]).id("route-drum-eq"),
      compressor({
        threshold: dbfs(-19), ratio: ratio(3), attack: ms(4), release: ms(55),
        lookahead: ms(5), knee: dB(2),
      }).id("route-drum-compressor"),
    ],
    gain: dB(-2),
    pan: bipolar(0.08),
  });
  const cymbals = bus({
    id: "route-cymbals",
    input: hats,
    chain: [eq([{ type: "highpass", frequency: hz(420) }]).id("route-cymbal-eq")],
    pan: bipolar(0.14),
  }).duck(ghost, {
    amount: dB(-4), attack: ms(3), release: ms(70), hold: ms(12),
    detector: "peak", band: hz(30, 180),
  }).width(norm(0.76), { monoBelow: hz(190) });
  const bassBus = bus({
    id: "route-bass-bus",
    input: bass,
    chain: [eq([{ type: "lowpass", frequency: hz(2_100) }]).id("route-bass-eq")],
    gain: dB(-2),
  });
  const parallel = send({
    id: "route-parallel",
    source: drums,
    level: dB(-10),
    preFader: true,
    chain: [
      compressor({
        threshold: dbfs(-24), ratio: ratio(5), attack: ms(2), release: ms(45),
        lookahead: ms(2), knee: dB(3),
      }).id("route-parallel-compressor"),
      distortion({ drive: norm(0.28), kind: "tube", mix: norm(0.35) }).id("route-parallel-drive"),
    ],
    gain: dB(-3),
    pan: bipolar(-0.11),
  });
  const echo = send({
    id: "route-echo",
    source: drums,
    level: dB(-13),
    chain: [
      delayFx({
        time: ms(7), feedback: norm(0.25), damping: norm(0.3), stereo: "ping-pong",
        mix: norm(0.7), maxTail: ms(45),
      }).id("route-delay"),
      reverb({
        size: norm(0.35), decay: ms(140), damping: norm(0.4), predelay: ms(2),
        mix: norm(0.24), maxTail: ms(55),
      }).id("route-room"),
    ],
  });
  const authored = project({
    arrangement: song,
    master: master({
      input: bus({
        id: "route-main",
        input: [drums, cymbals, bassBus, parallel, echo],
        chain: [eq([{ type: "highpass", frequency: hz(22) }]).id("route-main-eq")],
      }),
      chain: [compressor({
        threshold: dbfs(-12), ratio: ratio(1.5), attack: ms(18), release: ms(90),
        lookahead: ms(2),
      }).id("route-master-compressor")],
    }),
    tempo: bpm(300),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".audio") },
  });
  const prepared = (await prepareProject(authored)).prepared;

  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const ordinary = await render(authored, "master", {
      sampleRate, quality: "preview", intent: "preview", encoding: "wav-f32", tail: "auto",
    });
    const expected = (await readFile(ordinary.path)).subarray(44);
    const recursive = await render(authored, "route-main", {
      sampleRate, quality: "preview", intent: "preview", encoding: "wav-f32", tail: "auto",
    });
    assert.deepEqual(
      expected,
      (await readFile(recursive.path)).subarray(44),
      `${sampleRate} Hz shared route plan preserves the named-target boundary`,
    );
    const session = await NativeDevSession.open(
      prepared,
      sampleRate,
      "fast",
      "limiter-envelope-audition-v1",
    );
    const racing = sampleRate === 48_000
      ? await NativeDevSession.open(prepared, sampleRate, "fast", "limiter-envelope-audition-v1")
      : undefined;
    try {
      assert(session.opened.routeLatencyFrames >= Math.round(sampleRate * 0.007));
      assert(session.opened.routeTailFrames >= Math.round(sampleRate * 0.1));
      assert.equal(session.opened.durationFrames, expected.byteLength / 8);
      assert(session.opened.effectStateBytesBound > 0 && session.opened.effectStateBytesBound <= 16 * 1024 * 1024);
      const chunks: Buffer[] = [];
      const sizes = [1, 511, 37, 257, 19, 512, 73];
      let cursor = 0;
      let index = 0;
      let sourceFrames = 0;
      let timelineFrames = 0;
      while (cursor < session.opened.durationFrames) {
        const end = Math.min(session.opened.durationFrames, cursor + sizes[index % sizes.length]!);
        const pending = session.advanceFrames(cursor, end);
        let chunk;
        if (racing) {
          const [first, second] = await Promise.all([pending, racing.advanceFrames(cursor, end)]);
          assert.deepEqual(first.bytes, second.bytes, "same-key routed publishers preserve PCM");
          chunk = first;
        } else {
          chunk = await pending;
        }
        chunks.push(chunk.bytes.subarray(44));
        sourceFrames += chunk.work.sourceFrames;
        timelineFrames += chunk.work.timelineFrames;
        cursor = end;
        index += 1;
      }
      assert.equal(sourceFrames, session.opened.sourceDurationFrames + 800, "shared routed sources advance once including their saturation delay");
      assert.equal(timelineFrames, session.opened.sourceDurationFrames + 800, "the routed timeline advances once including source compensation");
      const actual = Buffer.concat(chunks);
      const firstDifference = actual.findIndex((byte, byteIndex) => byte !== expected[byteIndex]);
      assert.deepEqual(
        actual,
        expected,
        `${sampleRate} Hz routed Fast PCM equals ordinary no-limiter PCM; first differing frame ${Math.floor(firstDifference / 8)}`,
      );
    } finally {
      await Promise.all([session.close(), racing?.close()]);
    }

    // Keep complete state, but require source DSP after restoring it. Combined
    // checkpoint plus dependency reuse has separate complete-score coverage.
    const dependencyRoot = resolve(root, ".audio", "cache", "schema-2_28",
      `profile-${session.opened.engineProfileHash.slice("sha256:".length)}`, "dependencies");
    assert.ok((await readdir(dependencyRoot)).length > 0);
    await rm(dependencyRoot, { recursive: true });
    const restored = await NativeDevSession.open(
      prepared,
      sampleRate,
      "fast",
      "limiter-envelope-audition-v1",
    );
    try {
      const checkpointFrame = sampleRate * 2;
      const excerptEnd = checkpointFrame + Math.round(sampleRate * 0.05);
      const seek = await restored.seekFrames(checkpointFrame);
      assert.equal(seek.restoredFrame, checkpointFrame);
      assert(seek.checkpointHash && seek.checkpointStateBytes > 0);
      const suffix = await restored.advanceFrames(checkpointFrame, excerptEnd);
      assert.deepEqual(
        suffix.bytes.subarray(44),
        expected.subarray(checkpointFrame * 8, excerptEnd * 8),
        `${sampleRate} Hz complete routed checkpoint preserves the exact Fast suffix`,
      );
      assert.equal(suffix.work.sourceFrames, excerptEnd - checkpointFrame);
      assert(suffix.work.effectFrames < checkpointFrame);
    } finally {
      await restored.close();
    }
  }
});

test("shared Exact route plan preserves limiter barriers at nonlinear and branch consumers", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-exact-route-plan-"));
  const lead = s(subtractive({
    oscillators: [{ wave: "square" }, { wave: "saw", detune: cents(7), level: dB(-3) }],
    ampEnvelope: env.adsr({ attack: ms(1), decay: ms(18), sustain: norm(0.92), release: ms(35) }),
  }).voices(2, { steal: "oldest" }).id("barrier-lead-voice"))
    .pattern("x x x x").gain(dB(-1)).id("barrier-lead");
  const trigger = s(kick808({ decay: ms(70) }).id("barrier-trigger-voice"))
    .pattern("x ~ x ~").gain(dB(-3)).id("barrier-trigger");
  const song = arrange(section("barrier-section", { length: beats(1), layers: [lead, trigger] }))
    .id("barrier-song");

  const nonlinearRoot = bus({
    id: "barrier-nonlinear-root",
    input: song,
    chain: [
      limiter({ ceiling: dbtp(-18), release: ms(55) }).id("barrier-before-drive"),
      distortion({ drive: norm(0.82), kind: "fold", mix: norm(1) }).id("barrier-drive"),
    ],
  });
  const nonlinear = project({
    arrangement: song,
    master: master({ input: nonlinearRoot }),
    tempo: bpm(300),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".nonlinear") },
  });

  const limitedBranch = bus({
    id: "barrier-shared-branch",
    input: lead,
    chain: [limiter({ ceiling: dbtp(-20), release: ms(60) }).id("barrier-branch-limiter")],
    gain: dB(-2),
  });
  const branchSend = send({
    id: "barrier-branch-send",
    source: limitedBranch,
    level: dB(-5),
    preFader: false,
    chain: [distortion({ drive: norm(0.55), kind: "tube", mix: norm(0.7) }).id("barrier-send-drive")],
  });
  const duckedConsumer = bus({
    id: "barrier-ducked-consumer",
    input: trigger,
  }).duck(limitedBranch, {
    amount: dB(-8), attack: ms(2), release: ms(45), hold: ms(5), detector: "peak",
  });
  const branchRoot = bus({
    id: "barrier-branch-root",
    input: [limitedBranch, branchSend, duckedConsumer],
  });
  const branchConsumers = project({
    arrangement: song,
    master: master({ input: branchRoot }),
    tempo: bpm(300),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".branch") },
  });

  const left = bus({
    id: "barrier-left",
    input: lead,
    chain: [limiter({ ceiling: dbtp(-16), release: ms(42) }).id("barrier-left-limiter")],
  });
  const right = bus({
    id: "barrier-right",
    input: trigger,
    chain: [limiter({ ceiling: dbtp(-14), release: ms(38) }).id("barrier-right-limiter")],
  });
  const multipleRoot = bus({
    id: "barrier-multiple-root",
    input: [left, right],
    chain: [limiter({ ceiling: dbtp(-12), release: ms(50) }).id("barrier-root-limiter")],
  });
  const multipleLocations = project({
    arrangement: song,
    master: master({ input: multipleRoot }),
    tempo: bpm(300),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".multiple") },
  });

  for (const [name, authored, rootTarget] of [
    ["limiter-to-nonlinear", nonlinear, "barrier-nonlinear-root"],
    ["limiter-branch-send-and-detector", branchConsumers, "barrier-branch-root"],
    ["multiple-limiter-locations", multipleLocations, "barrier-multiple-root"],
  ] as const) {
    for (const sampleRate of [44_100, 48_000, 96_000] as const) {
      const shared = await render(authored, "master", {
        sampleRate, quality: "preview", intent: "preview", encoding: "wav-f32", tail: "truncate",
      });
      const recursive = await render(authored, rootTarget, {
        sampleRate, quality: "preview", intent: "preview", encoding: "wav-f32", tail: "truncate",
      });
      const actual = (await readFile(shared.path)).subarray(44);
      const expected = (await readFile(recursive.path)).subarray(44);
      assert(actual.some((byte) => byte !== 0), `${name} produced audible PCM`);
      assert.deepEqual(
        actual,
        expected,
        `${sampleRate} Hz ${name} shared plan preserves the named-target boundary`,
      );
    }
  }
});

test("Fast routed ducking resolves placed-pattern and processed-bus detectors exactly", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-fast-duck-route-"));
  for (const detectorKind of ["placed", "bus"] as const) {
    const trigger = s(kick808({ decay: ms(65) }).id(`duck-trigger-${detectorKind}`))
      .pattern("x ~ x ~").gain(dB(-18)).id(`duck-trigger-part-${detectorKind}`);
    const program = s(subtractive({
      oscillators: [{ wave: "saw" }],
      ampEnvelope: env.adsr({ attack: ms(2), decay: ms(20), sustain: norm(0.6), release: ms(45) }),
    }).voices(2, { steal: "oldest" }).id(`duck-program-${detectorKind}`))
      .pattern("x x x x").gain(dB(-16)).id(`duck-program-part-${detectorKind}`);
    const song = arrange(section(`duck-section-${detectorKind}`, {
      length: beats(1), layers: [trigger, program],
    })).id(`duck-song-${detectorKind}`);
    const detectorBus = bus({
      id: `duck-detector-bus-${detectorKind}`,
      input: trigger,
      chain: [compressor({
        threshold: dbfs(-22), ratio: ratio(2), attack: ms(2), release: ms(30),
        lookahead: ms(5),
      }).id(`duck-detector-compressor-${detectorKind}`)],
      gain: dB(-3),
      pan: bipolar(-0.1),
    });
    const ducked = bus({
      id: `duck-program-bus-${detectorKind}`,
      input: program,
      chain: [eq([{ type: "highpass", frequency: hz(80) }]).id(`duck-program-eq-${detectorKind}`)],
      pan: bipolar(0.12),
    }).duck(detectorKind === "bus" ? detectorBus : trigger, {
      amount: dB(-6), attack: ms(4), release: ms(65), hold: ms(9), detector: "rms",
    });
    const authored = project({
      arrangement: song,
      master: master({ input: bus({
        id: `duck-root-${detectorKind}`,
        input: [detectorBus, ducked],
      }) }),
      tempo: bpm(300),
      executionContext: {
        projectRoot: root,
        artifactRoot: resolve(root, `.audio-${detectorKind}`),
      },
    });
    const prepared = (await prepareProject(authored)).prepared;
    for (const sampleRate of [44_100, 48_000, 96_000] as const) {
      const ordinary = await render(authored, "master", {
        sampleRate, quality: "preview", intent: "preview", encoding: "wav-f32", tail: "auto",
      });
      const expected = (await readFile(ordinary.path)).subarray(44);
      const session = await NativeDevSession.open(
        prepared,
        sampleRate,
        "fast",
        "limiter-envelope-audition-v1",
      );
      try {
        const chunks: Buffer[] = [];
        let cursor = 0;
        let partition = 1;
        while (cursor < session.opened.durationFrames) {
          const end = Math.min(session.opened.durationFrames, cursor + partition);
          chunks.push((await session.advanceFrames(cursor, end)).bytes.subarray(44));
          cursor = end;
          partition = partition % 512 + 1;
        }
        assert.deepEqual(
          Buffer.concat(chunks),
          expected,
          `${sampleRate} Hz ${detectorKind} detector route matches ordinary PCM`,
        );
      } finally {
        session.kill();
      }
    }
  }
});

test("playable native sessions retain event, allocator, and voice state across sample rates and partitions", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-playable-session-"));
  const lead = subtractive({
    oscillators: [{ wave: "saw" }, { wave: "square", detune: cents(7), level: dB(-9) }],
    ampEnvelope: env.adsr({ attack: ms(3), decay: ms(45), sustain: norm(0.72), release: ms(180) }),
  }).voices(2, { steal: "oldest" }).id("session-lead");
  const phrase = s(lead).pattern("x x x x").cycles(2).gain(dB(-12)).id("session-phrase");
  const project = standalone(phrase, {
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".audio") },
  });
  const prepared = (await prepareProject(project)).prepared;

  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const ordinary = await render(project, "master", {
      sampleRate,
      quality: "preview",
      intent: "preview",
      encoding: "wav-f32",
      tail: "truncate",
    });
    const oracle = await readFile(ordinary.path);
    const session = await NativeDevSession.open(prepared, sampleRate);
    try {
      assert.equal(session.opened.capability, "playable-timeline-v1");
      assert.equal(session.opened.durationFrames, oracle.readUInt32LE(40) / 8);
      const partitionFrames = [0.371, 0.742, 1.337].map((seconds) => Math.round(sampleRate * seconds));
      const boundaries = [0];
      while (boundaries.at(-1)! < session.opened.durationFrames) {
        const size = partitionFrames[(boundaries.length - 1) % partitionFrames.length]!;
        boundaries.push(Math.min(session.opened.durationFrames, boundaries.at(-1)! + size));
      }
      const chunks: Buffer[] = [];
      for (let index = 1; index < boundaries.length; index += 1) {
        const start = boundaries[index - 1]!;
        const end = boundaries[index]!;
        const result = await session.advance(start / sampleRate, end / sampleRate);
        assert.equal(result.processedFromFrame, start);
        assert.equal(result.processedToFrame, end);
        const {
          dependencyPublishedFrames,
          dependencyReusedFrames,
          branchPublishedFrames,
          branchReusedFrames,
          ...legacyWork
        } = result.work;
        assert.equal(dependencyReusedFrames, 0);
        assert.equal(branchReusedFrames, 0);
        assert.equal(branchPublishedFrames, 0);
        assert(Number.isSafeInteger(dependencyPublishedFrames) && dependencyPublishedFrames >= 0);
        assert.deepEqual(legacyWork, {
          sourceFrames: end - start,
          timelineFrames: end - start,
          clipFrames: 0,
          limiterFrames: 0,
          limiterRetainedFrames: 0,
          effectFrames: 0,
          effectRetainedFrames: 0,
          // Empty source and master chains each reserve a 256-byte envelope.
          effectStateBytesBound: 512,
        });
        chunks.push(result.bytes.subarray(44));
      }
      assert.equal(await session.close(), session.opened.durationFrames);
      assert.deepEqual(
        Buffer.concat(chunks),
        oracle.subarray(44),
        `${sampleRate} Hz partitioned playable PCM equals the ordinary renderer`,
      );
    } finally {
      session.kill();
    }
  }
});

test("arrangement native sessions retain repeated playable and finite clip cursors", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-arrangement-session-"));
  const voice = subtractive({
    oscillators: [{ wave: "triangle" }],
    ampEnvelope: env.adsr({ attack: ms(2), decay: ms(30), sustain: norm(0.6), release: ms(90) }),
  }).voices(2, { steal: "oldest" }).id("arrangement-voice");
  const playable = s(voice).pattern("x ~ x x").gain(dB(-15)).id("arrangement-pattern");
  const frozen = sine(hz(310)).gain(dB(-18)).freeze({ duration: ms(300) }).id("session-frozen");
  const placed = audioClip(frozen, {
    start: beats(0.5),
    duration: beats(1.25),
    gain: dB(-4),
  }).id("session-clip");
  const song = arrange(
    section("session-section", { length: beats(4), layers: [playable, placed] }).repeat(2),
  ).id("session-arrangement");
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "session-main", input: song, gain: dB(-2), pan: bipolar(0.2) }) }),
    tempo: bpm(137),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".audio") },
  });
  const ordinary = await render(authored, "master", {
    sampleRate: 48_000,
    quality: "preview",
    intent: "preview",
    encoding: "wav-f32",
    tail: "truncate",
  });
  const oracle = await readFile(ordinary.path);
  const session = await NativeDevSession.open((await prepareProject(authored)).prepared);
  try {
    assert.equal(session.opened.capability, "arrangement-timeline-v1");
    assert.equal(session.opened.durationFrames, oracle.readUInt32LE(40) / 8);
    const chunks: Buffer[] = [];
    let timelineFrames = 0;
    let clipFrames = 0;
    let cursor = 0;
    const sizes = [17_777, 41_113, 63_331];
    let index = 0;
    while (cursor < session.opened.durationFrames) {
      const end = Math.min(session.opened.durationFrames, cursor + sizes[index % sizes.length]!);
      const chunk = await session.advance(cursor / 48_000, end / 48_000);
      assert.deepEqual(
        [chunk.processedFromFrame, chunk.processedToFrame],
        [cursor, end],
      );
      chunks.push(chunk.bytes.subarray(44));
      timelineFrames += chunk.work.timelineFrames;
      clipFrames += chunk.work.clipFrames;
      cursor = end;
      index += 1;
    }
    assert.equal(await session.close(), session.opened.durationFrames);
    assert.equal(timelineFrames, session.opened.durationFrames, "timeline advances exactly once");
    assert(clipFrames > 0 && clipFrames < timelineFrames, "clip work counts only placed overlap frames");
    assert.deepEqual(
      Buffer.concat(chunks),
      oracle.subarray(44),
      "partitioned arrangement PCM equals the ordinary routed render",
    );
  } finally {
    session.kill();
  }
});

test("playable session checkpoints restore voice stealing and release state across restart", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-playable-checkpoint-"));
  const voice = subtractive({
    oscillators: [
      { wave: "saw" },
      { wave: "noise", level: dB(-18) },
    ],
    ampEnvelope: env.adsr({ attack: ms(7), decay: ms(55), sustain: norm(0.64), release: ms(320) }),
  }).voices(1, { steal: "oldest" }).id("checkpoint-playable-voice");
  const phrase = s(voice).pattern("x x x x").cycles(8).gain(dB(-15)).id("checkpoint-playable-pattern");
  const authored = standalone(phrase, {
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".audio") },
  });
  const prepared = (await prepareProject(authored)).prepared;
  let exactCheckpointHash = "";
  let engineProfileHash = "";

  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const producer = await NativeDevSession.open(prepared, sampleRate);
    const racing = sampleRate === 48_000 ? await NativeDevSession.open(prepared, sampleRate) : undefined;
    try {
      let cursor = 0;
      while (cursor < sampleRate * 2) {
        const end = Math.min(sampleRate * 2, cursor + producer.opened.maxAdvanceFrames);
        const produced = producer.advanceFrames(cursor, end);
        if (racing) {
          const [first, second] = await Promise.all([produced, racing.advanceFrames(cursor, end)]);
          assert.deepEqual(first.bytes, second.bytes, "same-key playable checkpoint publishers preserve PCM");
        } else {
          await produced;
        }
        cursor = end;
      }
    } finally {
      await Promise.all([producer.close(), racing?.close()]);
    }

    const restored = await NativeDevSession.open(prepared, sampleRate);
    try {
      const requestedStart = Math.round(sampleRate * 2.5);
      const requestedEnd = sampleRate * 3;
      const seek = await restored.seekFrames(requestedStart);
      assert.equal(seek.restoredFrame, sampleRate * 2);
      if (sampleRate === 48_000) {
        exactCheckpointHash = seek.checkpointHash!;
        engineProfileHash = restored.opened.engineProfileHash;
      }
      const preRoll = await restored.advanceFrames(sampleRate * 2, requestedStart);
      assert.equal(preRoll.work.sourceFrames, requestedStart - sampleRate * 2);
      assert.equal(preRoll.work.timelineFrames, requestedStart - sampleRate * 2);
      const suffix = await restored.advanceFrames(requestedStart, requestedEnd);
      const oracle = await render(authored, "master", {
        sampleRate,
        range: sec(2.5, 3),
        quality: "preview",
        intent: "preview",
        encoding: "wav-f32",
        tail: "truncate",
      });
      assert.deepEqual(suffix.bytes, await readFile(oracle.path), `${sampleRate} Hz playable restore is exact`);
      if (sampleRate === 48_000) {
        const backward = await restored.seekFrames(requestedStart);
        assert.equal(backward.restoredFrame, sampleRate * 2, "backward playable seek restores the same boundary");
        await restored.advanceFrames(sampleRate * 2, requestedStart);
        const repeated = await restored.advanceFrames(requestedStart, requestedEnd);
        assert.deepEqual(repeated.bytes, suffix.bytes, "backward playable restore repeats exact PCM");
      }
    } finally {
      await restored.close();
    }
  }

  const fast = await NativeDevSession.open(prepared, 48_000, "fast", "limiter-envelope-audition-v1");
  try {
    const isolated = await fast.seekFrames(120_000);
    assert.equal(isolated.restoredFrame, null, "Exact playable state cannot satisfy Fast mode");
  } finally {
    await fast.close();
  }

  const checkpointRoot = resolve(
    prepared.artifactRoot,
    "cache",
    "schema-2_28",
    `profile-${engineProfileHash.slice("sha256:".length)}`,
    "states",
    exactCheckpointHash.slice("sha256:".length),
  );
  const statePath = resolve(checkpointRoot, "state.json");
  const manifestPath = resolve(checkpointRoot, "manifest.json");
  const state = JSON.parse(await readFile(statePath, "utf8")) as {
    source: {
      layers: Array<{ program: { voices: Array<null | { oscillators: Array<{ phaseBits: number; bandPhaseBits: number }> }> } }>;
    };
  };
  const activeVoice = state.source.layers[0]!.program.voices.find((voiceState) => voiceState !== null);
  assert(activeVoice, "the two-second checkpoint retains an active playable voice");
  activeVoice.oscillators[0]!.phaseBits = 0x7fc0_0000;
  const stateBytes = Buffer.from(`${JSON.stringify(state)}\n`);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as { stateHash: string; stateBytes: number };
  manifest.stateHash = `sha256:${createHash("sha256").update(stateBytes).digest("hex")}`;
  manifest.stateBytes = stateBytes.byteLength;
  await writeFile(statePath, stateBytes);
  await writeFile(manifestPath, `${JSON.stringify(manifest)}\n`);

  const fallback = await NativeDevSession.open(prepared, 48_000);
  try {
    const seek = await fallback.seekFrames(120_000);
    assert.equal(seek.restoredFrame, 48_000, "self-consistent invalid nested voice state falls back atomically");
  } finally {
    await fallback.close();
  }
});

test("arrangement session checkpoints restore repeated events and active clip graph state", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-arrangement-checkpoint-"));
  const voice = subtractive({
    oscillators: [{ wave: "triangle" }],
    ampEnvelope: env.adsr({ attack: ms(3), decay: ms(40), sustain: norm(0.58), release: ms(140) }),
  }).voices(2, { steal: "quietest" }).id("checkpoint-arrangement-voice");
  const playable = s(voice).pattern("x x ~ x").gain(dB(-16)).id("checkpoint-arrangement-pattern");
  const frozen = delay(
    sine(hz(347)).gain(dB(-19)),
    { time: ms(9), feedback: norm(0.22), damping: norm(0.3), maxTail: ms(45) },
  ).freeze({ duration: ms(900) }).id("checkpoint-arrangement-frozen");
  const placed = audioClip(frozen, {
    start: beats(0.5),
    duration: beats(2.5),
    gain: dB(-3),
  }).id("checkpoint-arrangement-clip");
  const song = arrange(
    section("checkpoint-arrangement-section", { length: beats(4), layers: [playable, placed] }).repeat(2),
  ).id("checkpoint-arrangement-song");
  const authored = project({
    arrangement: song,
    master: master({ input: bus({ id: "checkpoint-arrangement-main", input: song, gain: dB(-2) }) }),
    tempo: bpm(137),
    executionContext: { projectRoot: root, artifactRoot: resolve(root, ".audio") },
  });
  const prepared = (await prepareProject(authored)).prepared;

  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const producer = await NativeDevSession.open(prepared, sampleRate);
    try {
      let cursor = 0;
      while (cursor < sampleRate * 2) {
        const end = Math.min(sampleRate * 2, cursor + producer.opened.maxAdvanceFrames);
        await producer.advanceFrames(cursor, end);
        cursor = end;
      }
    } finally {
      await producer.close();
    }

    const restored = await NativeDevSession.open(prepared, sampleRate);
    try {
      const requestedStart = Math.round(sampleRate * 2.25);
      const requestedEnd = Math.round(sampleRate * 2.75);
      const seek = await restored.seekFrames(requestedStart);
      assert.equal(seek.restoredFrame, sampleRate * 2);
      const preRoll = await restored.advanceFrames(sampleRate * 2, requestedStart);
      assert.equal(preRoll.work.timelineFrames, requestedStart - sampleRate * 2);
      assert(preRoll.work.clipFrames > 0, "pre-roll advances only the active repeated clip suffix");
      const suffix = await restored.advanceFrames(requestedStart, requestedEnd);
      const oracle = await render(authored, "master", {
        sampleRate,
        range: sec(2.25, 2.75),
        quality: "preview",
        intent: "preview",
        encoding: "wav-f32",
        tail: "truncate",
      });
      assert.deepEqual(suffix.bytes, await readFile(oracle.path), `${sampleRate} Hz arrangement restore is exact`);
      if (sampleRate === 48_000) {
        const backward = await restored.seekFrames(requestedStart);
        assert.equal(backward.restoredFrame, sampleRate * 2, "backward arrangement seek restores the same boundary");
        await restored.advanceFrames(sampleRate * 2, requestedStart);
        const repeated = await restored.advanceFrames(requestedStart, requestedEnd);
        assert.deepEqual(repeated.bytes, suffix.bytes, "backward arrangement restore repeats exact PCM");
      }
    } finally {
      await restored.close();
    }
  }
});

test("root fader edits reuse immutable pre-fader PCM with exact output provenance and conservative fallback", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-root-fader-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-root-fader-store-"));
  const makeProject = (gain: number, panPosition: number, layerGain = -12, masterEffect = false) => {
    const part = s(kick808({ decay: ms(80) }).id("root-fader-voice"))
      .pattern("x ~ ~ ~ x ~ ~ ~")
      .cycles(4)
      .gain(dB(layerGain))
      .id("root-fader-part");
    const song = arrange(section("root-fader-section", {
      length: beats(8), layers: [part],
    })).id("root-fader-song");
    return project({
      arrangement: song,
      master: master({
        input: bus({
          id: "root-fader-main", input: song, gain: dB(gain), pan: bipolar(panPosition),
        }),
        chain: masterEffect ? [eq([{ type: "lowpass", frequency: hz(12_000), q: q(0.8) }]).id("root-fader-master-eq")] : [],
      }),
      tempo: bpm(60),
      executionContext: { projectRoot, artifactRoot },
    });
  };

  const baseline = await prepareProject(makeProject(-2, 0.15));
  const edited = await prepareProject(makeProject(-7, -0.3));
  assert.notEqual(baseline.prepared.projectHash, edited.prepared.projectHash);
  const producer = await NativeDevSession.open(baseline.prepared, 48_000, "exact");
  try {
    const first = await producer.advanceFrames(0, 96_000);
    const second = await producer.advanceFrames(96_000, 192_000);
    assert.equal(first.work.dependencyPublishedFrames + second.work.dependencyPublishedFrames, 192_000);
    assert.equal(first.work.dependencyReusedFrames + second.work.dependencyReusedFrames, 0);
  } finally {
    await producer.close();
  }

  const oldConsumer = await NativeDevSession.open(baseline.prepared, 48_000, "exact");
  const consumer = await NativeDevSession.open(edited.prepared, 48_000, "exact");
  const dependencyHash = consumer.opened.preFaderDependencyHash;
  const engineProfileHash = consumer.opened.engineProfileHash;
  let reusedObjects: readonly string[] = [];
  try {
    assert.equal(consumer.opened.preFaderDependencyHash, oldConsumer.opened.preFaderDependencyHash);
    const oldSeek = await oldConsumer.seekFrames(108_000);
    const newSeek = await consumer.seekFrames(108_000);
    assert.equal(oldSeek.cursorFrame, 96_000, "same-revision complete state remains the preferred restore");
    assert.equal(newSeek.cursorFrame, 108_000);
    assert.equal(newSeek.preFaderDependencyHash, consumer.opened.preFaderDependencyHash);
    await oldConsumer.advanceFrames(oldSeek.cursorFrame, 108_000);
    const oldAudio = await oldConsumer.advanceFrames(108_000, 180_000);
    const newAudio = await consumer.advanceFrames(108_000, 180_000);
    reusedObjects = newAudio.preFaderDependencyObjects;
    assert.notEqual(newAudio.contentHash, oldAudio.contentHash, "the edited fader publishes a distinct final identity");
    assert.equal(newAudio.work.sourceFrames, 0);
    assert.equal(newAudio.work.timelineFrames, 0);
    assert.equal(newAudio.work.clipFrames, 0);
    assert.equal(newAudio.work.effectFrames, 0);
    assert.equal(newAudio.work.dependencyReusedFrames, 72_000);
    assert.equal(newAudio.preFaderDependencyObjects.length, 2);
    const oracle = await render(makeProject(-7, -0.3), "master", {
      sampleRate: 48_000, range: sec(2.25, 3.75), quality: "preview",
      intent: "preview", encoding: "wav-f32", tail: "truncate",
    });
    assert.deepEqual(newAudio.bytes, await readFile(oracle.path), "re-fadered PCM equals an uninterrupted new-revision render");
  } finally {
    await oldConsumer.close();
    await consumer.close();
  }

  const changedUpstream = await NativeDevSession.open(
    (await prepareProject(makeProject(-7, -0.3, -11.5))).prepared,
    48_000,
    "exact",
  );
  const changedRate = await NativeDevSession.open(edited.prepared, 44_100, "exact");
  const changedMode = await NativeDevSession.open(edited.prepared, 48_000, "fast");
  const changedMaster = await NativeDevSession.open(
    (await prepareProject(makeProject(-7, -0.3, -12, true))).prepared,
    48_000,
    "fast",
  );
  try {
    assert.notEqual(changedUpstream.opened.preFaderDependencyHash, dependencyHash);
    assert.notEqual(changedRate.opened.preFaderDependencyHash, dependencyHash);
    assert.notEqual(changedMode.opened.preFaderDependencyHash, dependencyHash);
    assert.ok(changedMaster.opened.preFaderDependencyHash);
    assert.notEqual(changedMaster.opened.preFaderDependencyHash, dependencyHash);
    assert.equal((await changedMaster.seekFrames(108_000)).cursorFrame, 0);
    assert.equal((await changedUpstream.seekFrames(108_000)).cursorFrame, 0);
    assert.equal((await changedRate.seekFrames(99_225)).cursorFrame, 0);
    assert.equal((await changedMode.seekFrames(108_000)).cursorFrame, 0);
  } finally {
    await changedUpstream.close();
    await changedRate.close();
    await changedMode.close();
    await changedMaster.close();
  }

  const ir = JSON.parse(await readFile(edited.prepared.irPath, "utf8")) as { schemaVersion: string };
  const objectDigest = reusedObjects[0]!.slice("sha256:".length);
  const engineDigest = engineProfileHash.slice("sha256:".length);
  const objectPath = resolve(
    artifactRoot,
    "cache",
    `schema-${ir.schemaVersion.replaceAll(".", "_")}`,
    `profile-${engineDigest}`,
    "dependencies",
    objectDigest,
  );
  await writeFile(resolve(objectPath, "native.pcm"), "corrupt dependency PCM");
  const repairedRevision = await prepareProject(makeProject(-10, 0.4));
  const repaired = await NativeDevSession.open(repairedRevision.prepared, 48_000, "exact");
  try {
    assert.equal((await repaired.seekFrames(108_000)).cursorFrame, 0, "corrupt demanded block cannot restore a playhead");
    const cachedPrefix = await repaired.advanceFrames(0, 96_000);
    assert.equal(cachedPrefix.work.dependencyReusedFrames, 96_000);
    const fallback = await repaired.advanceFrames(96_000, 144_000);
    assert.equal(fallback.processedFromFrame, 0);
    assert.equal(fallback.work.sourceFrames, 144_800, "missing dependency rebuilds truthful source history and source delay");
    assert.equal(fallback.work.timelineFrames, 144_800);
    const oracle = await render(makeProject(-10, 0.4), "master", {
      sampleRate: 48_000, range: sec(2, 3), quality: "preview",
      intent: "preview", encoding: "wav-f32", tail: "truncate",
    });
    assert.deepEqual(fallback.bytes, await readFile(oracle.path));
  } finally {
    await repaired.close();
  }

  const racedProject = await prepareProject(makeProject(-2, 0.15, -10.75));
  const firstRace = await NativeDevSession.open(racedProject.prepared, 48_000, "exact");
  const secondRace = await NativeDevSession.open(racedProject.prepared, 48_000, "exact");
  try {
    const [first, second] = await Promise.all([
      firstRace.advanceFrames(0, 48_000),
      secondRace.advanceFrames(0, 48_000),
    ]);
    assert.deepEqual(first.bytes, second.bytes);
    assert.equal(
      first.work.dependencyPublishedFrames + second.work.dependencyPublishedFrames,
      48_000,
      "same-key publication is singular even when two native sessions race",
    );
  } finally {
    await firstRace.close();
    await secondRace.close();
  }
});

test("the player coordinator activates a root-fader revision from verified dependency PCM", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-root-fader-reload-"));
  const helperPath = resolve(root, "mix.ts");
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(helperPath, "export const rootGain = -2;\nexport const rootPan = 0.1;\n");
  await writeFile(projectPath, `import { arrange, beats, bipolar, bpm, bus, dB, kick808, master, ms, project, s, section } from ${JSON.stringify(packageUrl)};
import { rootGain, rootPan } from "./mix.ts";
const part = s(kick808({ decay: ms(80) }).id("reload-fader-voice")).pattern("x ~ ~ ~ x ~ ~ ~").cycles(4).gain(dB(-12)).id("reload-fader-part");
const song = arrange(section("reload-fader-section", { length: beats(8), layers: [part] })).id("reload-fader-song");
export default project({ arrangement: song, master: master({ input: bus({ id: "reload-fader-main", input: song, gain: dB(rootGain), pan: bipolar(rootPan) }) }), tempo: bpm(60), executionContext: { projectRoot: import.meta.dirname } });
`);
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const initial = await devState(origin, headers);
    const request = async (revision: string, epoch: number) => {
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...EXACT_REQUEST,
          revision,
          transportEpoch: epoch,
          startSeconds: 0,
          endSeconds: 2,
        }),
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        ok: boolean;
        revision: string;
        excerpt?: {
          contentHash: string;
          processedFromFrame: number;
          preFaderDependencyHash: string;
          preFaderDependencyObjects: string[];
          work: { sourceFrames: number; timelineFrames: number; effectFrames: number; dependencyReusedFrames: number };
        };
      };
      assert.equal(body.ok, true, JSON.stringify(body));
      assert(body.excerpt);
      return { ...body, excerpt: body.excerpt };
    };
    const baseline = await request(initial.revision as string, 1);
    assert.equal(baseline.excerpt.work.dependencyReusedFrames, 0);
    await writeFile(helperPath, "export const rootGain = -7;\nexport const rootPan = -0.3;\n");
    const edited = await waitForStableState(
      origin,
      headers,
      (state) => state.buildStatus === "ready" && state.revision !== initial.revision,
      "root fader revision",
    );
    const activated = await request(edited.revision as string, 2);
    assert.equal(activated.revision, edited.revision);
    assert.equal(activated.excerpt.preFaderDependencyHash, baseline.excerpt.preFaderDependencyHash);
    assert.equal(activated.excerpt.preFaderDependencyObjects.length, 2);
    assert.equal(activated.excerpt.work.dependencyReusedFrames, 96_000);
    assert.equal(activated.excerpt.work.sourceFrames, 0);
    assert.equal(activated.excerpt.work.timelineFrames, 0);
    assert.equal(activated.excerpt.work.effectFrames, 0);
    assert.notEqual(activated.excerpt.contentHash, baseline.excerpt.contentHash);
  } finally {
    await stopDev(started);
  }
});

test("pre-fader PCM retention stays at 128 fixed one-second blocks", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-dependency-bound-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-dependency-bound-store-"));
  const authored = standalone(sine(hz(197)).gain(dB(-18)).id("dependency-bound-tone"), {
    duration: sec(129),
    executionContext: { projectRoot, artifactRoot },
  });
  const prepared = await prepareProject(authored);
  const session = await NativeDevSession.open(prepared.prepared, 44_100, "exact");
  try {
    while (session.opened.cursorFrame < session.opened.durationFrames) {
      const start = session.opened.cursorFrame;
      await session.advanceFrames(start, Math.min(start + 88_200, session.opened.durationFrames));
    }
    const ir = JSON.parse(await readFile(prepared.prepared.irPath, "utf8")) as { schemaVersion: string };
    const dependencyRoot = resolve(
      artifactRoot,
      "cache",
      `schema-${ir.schemaVersion.replaceAll(".", "_")}`,
      `profile-${session.opened.engineProfileHash.slice("sha256:".length)}`,
      "dependencies",
    );
    const entries = (await readdir(dependencyRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    assert.equal(entries.length, 128);
    const pcmBytes = (await Promise.all(entries.map(async (entry) =>
      (await stat(resolve(dependencyRoot, entry.name, "native.pcm"))).size
    ))).reduce((sum, size) => sum + size, 0);
    assert.equal(pcmBytes, 128 * 44_100 * 2 * 4);
  } finally {
    await session.close();
  }
});

test("each routed branch dependency retains at most 128 fixed one-second blocks", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-branch-bound-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-branch-bound-store-"));
  const left = s(kick808({ decay: ms(25) }).id("branch-bound-left-voice"))
    .pattern("x ~ ~ ~")
    .cycles(4)
    .gain(dB(-18))
    .id("branch-bound-left-part");
  const right = s(kick808({ decay: ms(20), tune: hz(75) }).id("branch-bound-right-voice"))
    .pattern("~ ~ x ~")
    .cycles(4)
    .gain(dB(-18))
    .id("branch-bound-right-part");
  const song = arrange(section("branch-bound-section", {
    length: beats(129),
    layers: [left, right],
  })).id("branch-bound-song");
  const authored = project({
    arrangement: song,
    master: master({ input: bus({
      id: "branch-bound-root",
      input: [
        bus({ id: "branch-bound-left", input: left }),
        bus({
          id: "branch-bound-right",
          input: right,
          chain: [eq([{ type: "highpass", frequency: hz(45) }]).id("branch-bound-right-eq")],
        }),
      ],
    }) }),
    tempo: bpm(60),
    executionContext: { projectRoot, artifactRoot },
  });
  const prepared = await prepareProject(authored);
  const session = await NativeDevSession.open(prepared.prepared, 44_100, "fast");
  try {
    assert.equal(session.opened.routedBranchDependencies.length, 2);
    while (session.opened.cursorFrame < session.opened.durationFrames) {
      const start = session.opened.cursorFrame;
      await session.advanceFrames(start, Math.min(start + 88_200, session.opened.durationFrames));
    }
    const ir = JSON.parse(await readFile(prepared.prepared.irPath, "utf8")) as { schemaVersion: string };
    const dependencyRoot = resolve(
      artifactRoot,
      "cache",
      `schema-${ir.schemaVersion.replaceAll(".", "_")}`,
      `profile-${session.opened.engineProfileHash.slice("sha256:".length)}`,
      "dependencies",
    );
    const entries = (await readdir(dependencyRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    const manifests = await Promise.all(entries.map(async (entry) => ({
      entry,
      value: JSON.parse(await readFile(resolve(dependencyRoot, entry.name, "manifest.json"), "utf8")) as {
        kind: string;
        dependencyHash?: string;
        startFrame?: number;
      },
    })));
    for (const branch of session.opened.routedBranchDependencies) {
      const retained = manifests.filter(({ value }) =>
        value.kind === "routed-branch-pre-fader-pcm-block" && value.dependencyHash === branch.dependencyHash
      );
      assert.equal(retained.length, 128);
      assert.deepEqual(
        retained.map(({ value }) => value.startFrame).sort((a, b) => a! - b!),
        Array.from({ length: 128 }, (_, index) => (index + 1) * 44_100),
      );
      const pcmBytes = (await Promise.all(retained.map(async ({ entry }) =>
        (await stat(resolve(dependencyRoot, entry.name, "native.pcm"))).size
      ))).reduce((sum, size) => sum + size, 0);
      assert.equal(pcmBytes, 128 * 44_100 * 2 * 4);
    }
  } finally {
    await session.close();
  }
});

test("a disjoint routed edit reuses the unaffected branch and rebuilds downstream output", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-branch-reuse-"));
  const artifactRoot = await mkdtemp(resolve(tmpdir(), "audiocode-dev-branch-reuse-store-"));
  const makeProject = (options: {
    leftGain: number;
    rightCutoff?: number;
    sourceGain?: number;
    reverseInputs?: boolean;
    detectorLink?: boolean;
    sendConsumer?: boolean;
    masterChain?: boolean;
  }) => {
    const left = s(kick808({ decay: ms(90) }).id("branch-left-voice"))
      .pattern("x ~ ~ ~ x ~ ~ ~")
      .cycles(4)
      .gain(dB(options.sourceGain ?? -12))
      .id("branch-left-part");
    const right = s(kick808({ decay: ms(45), tune: hz(72) }).id("branch-right-voice"))
      .pattern("~ ~ x ~ ~ ~ x ~")
      .cycles(4)
      .gain(dB(-15))
      .id("branch-right-part");
    const song = arrange(section("branch-section", {
      length: beats(8), layers: [left, right],
    })).id("branch-song");
    let leftBus = bus({
      id: "branch-left",
      input: left,
      gain: dB(options.leftGain),
      chain: [eq([{ type: "lowpass", frequency: hz(4_500) }]).id("branch-left-eq")],
    });
    const rightBus = bus({
      id: "branch-right",
      input: right,
      chain: [eq([{
        type: "highpass",
        frequency: hz(options.rightCutoff ?? 55),
        q: q(0.8),
      }]).id("branch-right-eq")],
    });
    if (options.detectorLink) {
      leftBus = leftBus.duck(rightBus, {
        amount: dB(-4), attack: ms(2), release: ms(30), detector: "peak",
      });
    }
    const inputs = options.reverseInputs ? [rightBus, leftBus] : [leftBus, rightBus];
    if (options.sendConsumer) {
      inputs.push(send({
        id: "branch-send",
        source: rightBus,
        level: dB(-9),
        chain: [],
      }));
    }
    return project({
      arrangement: song,
      master: master({ input: bus({
        id: "branch-root",
        input: inputs,
      }), chain: options.masterChain
        ? [eq([{ type: "highpass", frequency: hz(24) }]).id("branch-master-eq")]
        : [] }),
      tempo: bpm(60),
      executionContext: { projectRoot, artifactRoot },
    });
  };

  const baselineProject = makeProject({ leftGain: -2 });
  const baselinePrepared = await prepareProject(baselineProject);
  const producer = await NativeDevSession.open(baselinePrepared.prepared, 48_000, "fast");
  let baselineHash = "";
  try {
    assert.equal(producer.opened.routedBranchDependencies.length, 2);
    const baseline = await producer.advanceFrames(0, 96_000);
    baselineHash = baseline.contentHash;
    assert.equal(baseline.work.branchReusedFrames, 0);
    assert.equal(baseline.work.branchPublishedFrames, 192_000);
    assert.equal(baseline.work.effectFrames, 193_600);
  } finally {
    await producer.close();
  }

  const editedProject = makeProject({ leftGain: -2, rightCutoff: 85 });
  const editedPrepared = await prepareProject(editedProject);
  const consumer = await NativeDevSession.open(editedPrepared.prepared, 48_000, "fast");
  let reusedLeftObjects: readonly string[] = [];
  try {
    const baselineDependencies = new Map(
      producer.opened.routedBranchDependencies.map((entry) => [entry.busId, entry.dependencyHash]),
    );
    const editedDependencies = new Map(
      consumer.opened.routedBranchDependencies.map((entry) => [entry.busId, entry.dependencyHash]),
    );
    assert.equal(editedDependencies.get("branch-left"), baselineDependencies.get("branch-left"));
    assert.notEqual(editedDependencies.get("branch-right"), baselineDependencies.get("branch-right"));
    const edited = await consumer.advanceFrames(0, 96_000);
    const right = edited.routedBranchDependencies.find((entry) => entry.busId === "branch-right")!;
    const left = edited.routedBranchDependencies.find((entry) => entry.busId === "branch-left")!;
    reusedLeftObjects = left.objectHashes!;
    assert.equal(left.reusedFrames, 96_000);
    assert.equal(left.objectHashes?.length, 2);
    assert.equal(right.reusedFrames, 0);
    assert.equal(right.publishedFrames, 96_000);
    assert.equal(edited.work.branchReusedFrames, 96_000);
    assert.equal(edited.work.effectFrames, 96_800, "only the changed branch EQ executes DSP");
    assert.equal(edited.work.sourceFrames, 96_800, "the changed branch still advances the shared production source");
    assert.notEqual(edited.contentHash, baselineHash);
    const oracle = await render(editedProject, "master", {
      sampleRate: 48_000, range: sec(0, 2), quality: "preview",
      intent: "preview", encoding: "wav-f32", tail: "auto",
    });
    assert.deepEqual(edited.bytes, await readFile(oracle.path));
    const partialFallback = await consumer.advanceFrames(96_000, 144_000);
    assert.equal(partialFallback.processedFromFrame, 0);
    assert.equal(partialFallback.work.sourceFrames, 144_800);
    assert.equal(partialFallback.work.effectFrames, 289_600, "missing later branch coverage rebuilds complete route state");
    const fallbackOracle = await render(editedProject, "master", {
      sampleRate: 48_000, range: sec(2, 3), quality: "preview",
      intent: "preview", encoding: "wav-f32", tail: "auto",
    });
    assert.deepEqual(partialFallback.bytes, await readFile(fallbackOracle.path));
  } finally {
    await consumer.close();
  }

  const globalEdit = await NativeDevSession.open(
    (await prepareProject(makeProject({ leftGain: -7, sourceGain: -11.5 }))).prepared,
    48_000,
    "fast",
  );
  const reordered = await NativeDevSession.open(
    (await prepareProject(makeProject({ leftGain: -7, reverseInputs: true }))).prepared,
    48_000,
    "fast",
  );
  const changedRate = await NativeDevSession.open(editedPrepared.prepared, 44_100, "fast");
  const faderOnlyProject = makeProject({ leftGain: -7 });
  const faderOnly = await NativeDevSession.open(
    (await prepareProject(faderOnlyProject)).prepared,
    48_000,
    "fast",
  );
  const detectorLinked = await NativeDevSession.open(
    (await prepareProject(makeProject({ leftGain: -7, detectorLink: true }))).prepared,
    48_000,
    "fast",
  );
  const sendConsumer = await NativeDevSession.open(
    (await prepareProject(makeProject({ leftGain: -7, sendConsumer: true }))).prepared,
    48_000,
    "fast",
  );
  const masterChain = await NativeDevSession.open(
    (await prepareProject(makeProject({ leftGain: -7, masterChain: true }))).prepared,
    48_000,
    "fast",
  );
  try {
    const original = new Map(
      consumer.opened.routedBranchDependencies.map((entry) => [entry.busId, entry.dependencyHash]),
    );
    for (const session of [globalEdit, reordered, changedRate]) {
      for (const entry of session.opened.routedBranchDependencies) {
        assert.notEqual(entry.dependencyHash, original.get(entry.busId));
      }
    }
    for (const session of [detectorLinked, sendConsumer, masterChain]) {
      assert.deepEqual(
        session.opened.routedBranchDependencies,
        [],
        "consumer closure or master processing disables the narrow branch cut",
      );
    }
    const directBranchSeek = await faderOnly.seekFrames(48_000);
    assert.equal(directBranchSeek.cursorFrame, 48_000);
    assert.equal(directBranchSeek.restoredFrame, null);
    const faderResult = await faderOnly.advanceFrames(48_000, 96_000);
    assert.equal(faderResult.work.sourceFrames, 0);
    assert.equal(faderResult.work.effectFrames, 0);
    assert.equal(faderResult.work.branchReusedFrames, 96_000);
    const faderOracle = await render(faderOnlyProject, "master", {
      sampleRate: 48_000, range: sec(1, 2), quality: "preview",
      intent: "preview", encoding: "wav-f32", tail: "auto",
    });
    assert.deepEqual(faderResult.bytes, await readFile(faderOracle.path));
  } finally {
    await globalEdit.close();
    await reordered.close();
    await changedRate.close();
    await detectorLinked.close();
    await sendConsumer.close();
    await masterChain.close();
    await faderOnly.close();
  }

  const ir = JSON.parse(await readFile(editedPrepared.prepared.irPath, "utf8")) as { schemaVersion: string };
  const engineHash = consumer.opened.engineProfileHash;
  const corruptPath = resolve(
    artifactRoot,
    "cache",
    `schema-${ir.schemaVersion.replaceAll(".", "_")}`,
    `profile-${engineHash.slice("sha256:".length)}`,
    "dependencies",
    reusedLeftObjects[0]!.slice("sha256:".length),
    "native.pcm",
  );
  await writeFile(corruptPath, "corrupt routed branch PCM");
  const repairProject = makeProject({ leftGain: -2, rightCutoff: 105 });
  const repair = await NativeDevSession.open(
    (await prepareProject(repairProject)).prepared,
    48_000,
    "fast",
  );
  try {
    const result = await repair.advanceFrames(0, 48_000);
    assert.equal(result.work.branchReusedFrames, 0);
    assert.equal(result.work.effectFrames, 97_600, "corrupt unaffected PCM rebuilds both EQ branches from origin");
    const oracle = await render(repairProject, "master", {
      sampleRate: 48_000, range: sec(0, 1), quality: "preview",
      intent: "preview", encoding: "wav-f32", tail: "auto",
    });
    assert.deepEqual(result.bytes, await readFile(oracle.path));
  } finally {
    await repair.close();
  }

  const racePrepared = await prepareProject(makeProject({ leftGain: -4, sourceGain: -10.75 }));
  const firstRace = await NativeDevSession.open(racePrepared.prepared, 48_000, "fast");
  const secondRace = await NativeDevSession.open(racePrepared.prepared, 48_000, "fast");
  try {
    const [first, second] = await Promise.all([
      firstRace.advanceFrames(0, 48_000),
      secondRace.advanceFrames(0, 48_000),
    ]);
    assert.deepEqual(first.bytes, second.bytes);
    assert.equal(
      first.work.branchPublishedFrames + second.work.branchPublishedFrames,
      96_000,
      "two cold branch streams each converge on one same-key publication",
    );
  } finally {
    await firstRace.close();
    await secondRace.close();
  }
});

test("the player coordinator activates a disjoint branch edit with dependency provenance", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-branch-reload-"));
  const helperPath = resolve(root, "branch.ts");
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(helperPath, "export const leftGain = -2;\nexport const rightCutoff = 55;\n");
  await writeFile(projectPath, `import { arrange, beats, bpm, bus, dB, eq, hz, kick808, master, ms, project, q, s, section } from ${JSON.stringify(packageUrl)};
import { leftGain, rightCutoff } from "./branch.ts";
const left = s(kick808({ decay: ms(90) }).id("reload-branch-left-voice")).pattern("x ~ ~ ~ x ~ ~ ~").cycles(4).gain(dB(-12)).id("reload-branch-left-part");
const right = s(kick808({ decay: ms(45), tune: hz(72) }).id("reload-branch-right-voice")).pattern("~ ~ x ~ ~ ~ x ~").cycles(4).gain(dB(-15)).id("reload-branch-right-part");
const song = arrange(section("reload-branch-section", { length: beats(8), layers: [left, right] })).id("reload-branch-song");
const leftBus = bus({ id: "reload-branch-left", input: left, gain: dB(leftGain) });
const rightBus = bus({ id: "reload-branch-right", input: right, chain: [eq([{ type: "highpass", frequency: hz(rightCutoff), q: q(0.8) }]).id("reload-branch-right-eq")] });
export default project({ arrangement: song, master: master({ input: bus({ id: "reload-branch-root", input: [leftBus, rightBus] }) }), tempo: bpm(60), executionContext: { projectRoot: import.meta.dirname } });
`);
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const initial = await devState(origin, headers);
    const request = async (revision: string, epoch: number, startSeconds: number, endSeconds: number) => {
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          playbackMode: "fast",
          playbackProfile: "limiter-envelope-audition-v1",
          revision,
          transportEpoch: epoch,
          startSeconds,
          endSeconds,
        }),
      });
      assert.equal(response.status, 200);
      const body = (await response.json()) as {
        ok: boolean;
        revision: string;
        excerpt?: {
          contentHash: string;
          processedFromFrame: number;
          routedBranchDependencies: Array<{
            busId: string;
            dependencyHash: string;
            objectHashes: string[];
            reusedFrames: number;
          }>;
          work: {
            sourceFrames: number;
            effectFrames: number;
            branchReusedFrames: number;
            branchPublishedFrames: number;
          };
        };
      };
      assert.equal(body.ok, true, JSON.stringify(body));
      assert(body.excerpt);
      return { ...body, excerpt: body.excerpt };
    };
    await request(initial.revision as string, 1, 0, 2);
    const baseline = await request(initial.revision as string, 2, 2, 4);
    await writeFile(helperPath, "export const leftGain = -2;\nexport const rightCutoff = 85;\n");
    const edited = await waitForStableState(
      origin,
      headers,
      (state) => state.buildStatus === "ready" && state.revision !== initial.revision,
      "disjoint branch revision",
    );
    const activated = await request(edited.revision as string, 3, 2, 4);
    const baselineRight = baseline.excerpt.routedBranchDependencies.find((entry) => entry.busId === "reload-branch-right")!;
    const activatedRight = activated.excerpt.routedBranchDependencies.find((entry) => entry.busId === "reload-branch-right")!;
    const baselineLeft = baseline.excerpt.routedBranchDependencies.find((entry) => entry.busId === "reload-branch-left")!;
    const activatedLeft = activated.excerpt.routedBranchDependencies.find((entry) => entry.busId === "reload-branch-left")!;
    assert.equal(activated.revision, edited.revision);
    assert.notEqual(activatedRight.dependencyHash, baselineRight.dependencyHash);
    assert.equal(activatedLeft.dependencyHash, baselineLeft.dependencyHash);
    assert.equal(activated.excerpt.processedFromFrame, 0);
    assert.equal(activatedLeft.objectHashes.length, 4);
    assert.equal(activatedLeft.reusedFrames, 192_000);
    assert.equal(activated.excerpt.work.sourceFrames, 192_800);
    assert.equal(activated.excerpt.work.branchReusedFrames, 192_000);
    assert.equal(activated.excerpt.work.branchPublishedFrames, 192_000);
    assert.equal(activated.excerpt.work.effectFrames, 192_800);
    assert.notEqual(activated.excerpt.contentHash, baseline.excerpt.contentHash);
  } finally {
    await stopDev(started);
  }
});

test("fresh helper reloads retain valid audio across no-op, invalid, and recovered generations", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-reload-"));
  const helperPath = resolve(root, "voice.ts");
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(helperPath, "export const frequency = 220;\n");
  await writeFile(projectPath, `import { standalone, sine, hz, dB, sec } from ${JSON.stringify(packageUrl)};\nimport { frequency } from "./voice.ts";\nexport default standalone(sine(hz(frequency)).gain(dB(-12)).id("reload-tone"), { duration: sec(0.08) });\n`);
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    const initial = await devState(origin, headers);
    assert.equal(initial.revision, "revision-1");
    assert.equal(initial.buildStatus, "ready");
    const firstHash = initial.projectHash;
    const initialGeneration = initial.generation as number;

    await writeFile(helperPath, "// formatting-only edit\nexport const frequency = 220;\n");
    const noop = await waitForState(
      origin,
      headers,
      (state) => (state.generation as number) > initialGeneration && state.buildStatus === "ready" && state.semanticNoop === true,
      "semantic no-op rebuild",
    );
    assert.equal(noop.revision, "revision-1");
    assert.equal(noop.projectHash, firstHash);
    const noopGeneration = noop.generation as number;

    await writeFile(helperPath, "export const frequency = ;\n");
    const invalid = await waitForState(
      origin,
      headers,
      (state) => (state.generation as number) > noopGeneration && state.buildStatus === "error",
      "invalid helper diagnostic",
    );
    assert.equal(invalid.revision, "revision-1", "failed build retains the last valid revision");
    assert.equal(invalid.projectHash, firstHash);
    assert.match((invalid.buildError as { message: string }).message, /Unexpected token|Expression expected|Syntax/i);
    const invalidGeneration = invalid.generation as number;

    await writeFile(helperPath, "export const frequency = 330;\n");
    const recovered = await waitForStableState(
      origin,
      headers,
      (state) => (state.generation as number) > invalidGeneration && state.buildStatus === "ready" && state.revision !== "revision-1",
      "valid recovered revision",
    );
    assert.notEqual(recovered.projectHash, firstHash);
    assert.equal(recovered.semanticNoop, false);
    assert.deepEqual(recovered.changedFiles, [helperPath]);

    const requestExcerpt = async (revision: string, epoch: number, endSeconds = 0.02) => {
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ ...EXACT_REQUEST, revision, transportEpoch: epoch, startSeconds: 0, endSeconds }),
      });
      assert.equal(response.status, 200);
      const body = await response.json() as { ok: boolean; revision: string; transportEpoch: number; excerpt: { backend: string; contentHash: string; url: string; processedFromFrame?: number } };
      assert.equal(body.ok, true, JSON.stringify(body));
      assert.ok(body.excerpt, JSON.stringify(body));
      return body;
    };
    const oldAudio = await requestExcerpt("revision-1", 1);
    const newAudio = await requestExcerpt(recovered.revision as string, 2);
    assert.equal(oldAudio.excerpt.backend, "native-session");
    assert.equal(newAudio.excerpt.backend, "native-session");
    assert.equal(oldAudio.excerpt.processedFromFrame, 0);
    assert.equal(newAudio.excerpt.processedFromFrame, 0);
    assert.notEqual(oldAudio.excerpt.contentHash, newAudio.excerpt.contentHash, "valid helper edit changes exact prepared audio");
    assert.equal(newAudio.revision, recovered.revision);
    assert.equal(newAudio.transportEpoch, 2);

    const stableGeneration = (await devState(origin, headers)).generation;
    await new Promise((resolveWait) => setTimeout(resolveWait, 700));
    assert.equal((await devState(origin, headers)).generation, stableGeneration, "render artifacts do not trigger watcher rebuilds");

    const rebuild = async (): Promise<number> => {
      const response = await fetch(`${origin}/api/rebuild`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: "{}",
      });
      assert.equal(response.status, 202);
      return ((await response.json()) as { generation: number }).generation;
    };
    await writeFile(helperPath, "await new Promise((resolve) => setTimeout(resolve, 500));\nexport const frequency = 440;\n");
    const generationA = await rebuild();
    await writeFile(helperPath, "await new Promise((resolve) => setTimeout(resolve, 500));\nexport const frequency = 550;\n");
    const generationB = await rebuild();
    await writeFile(helperPath, "export const frequency = 660;\n");
    const generationC = await rebuild();
    const rapid = await waitForState(
      origin,
      headers,
      (state) => (state.generation as number) >= generationC && state.buildStatus === "ready" && state.projectHash !== recovered.projectHash,
      "rapid A/B/C final revision",
    );
    await new Promise((resolveWait) => setTimeout(resolveWait, 700));
    const settledRapid = await waitForState(
      origin,
      headers,
      (state) => state.buildStatus === "ready" && state.projectHash === rapid.projectHash,
      "settled rapid-save revision",
    );
    for (const obsolete of [generationA, generationB]) {
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ ...EXACT_REQUEST, revision: `revision-${obsolete}`, transportEpoch: 20 + obsolete, startSeconds: 0 }),
      });
      assert.equal(response.status, 200, `obsolete generation ${obsolete} is a protocol-level supersession`);
      const failure = (await response.json()) as { ok: boolean; error: { code: string } };
      assert.equal(failure.ok, false);
      assert.equal(failure.error.code, "UNKNOWN_REVISION", `obsolete generation ${obsolete} never became a retained revision`);
    }
    const finalAudio = await requestExcerpt(settledRapid.revision as string, 30, 0.08);
    const finalWav = Buffer.from(await (await fetch(`${origin}${finalAudio.excerpt.url}`, { headers })).arrayBuffer());
    let crossings = 0;
    const frames = finalWav.readUInt32LE(40) / 8;
    for (let frame = 1; frame < frames; frame += 1) {
      if (finalWav.readFloatLE(44 + (frame - 1) * 8) < 0 && finalWav.readFloatLE(44 + frame * 8) >= 0) crossings += 1;
    }
    const measured = crossings / (frames / 48_000);
    assert(Math.abs(measured - 660) < 20, `latest rapid-save audio measured ${measured} Hz`);

    await writeFile(helperPath, "await new Promise(() => setInterval(() => {}, 1000));\nexport const frequency = 770;\n");
    const hangingGeneration = await rebuild();
    const hung = await waitForState(
      origin,
      headers,
      (state) => (state.generation as number) >= hangingGeneration && state.buildStatus === "error",
      "hanging evaluation timeout",
    );
    assert.equal(hung.revision, settledRapid.revision, "timed-out candidate retains the latest valid audio revision");
    assert.match((hung.buildError as { message: string }).message, /10 seconds/);
  } finally {
    await stopDev(started);
  }
});

test("one hundred edits and bounded sequential seeks retain only declared session resources", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-dev-retention-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  const source = (frequency: number) => `import { standalone, sine, hz, dB, sec } from ${JSON.stringify(packageUrl)};\nexport default standalone(sine(hz(${frequency})).gain(dB(-18)).id("retention-tone"), { duration: sec(150) });\n`;
  await writeFile(projectPath, source(200));
  const started = await startDev(projectPath);
  try {
    const { origin, headers } = await authenticate(started.startup.url);
    let current = await devState(origin, headers);
    const firstRevision = current.revision as string;
    for (let edit = 1; edit <= 100; edit += 1) {
      const generation = current.generation as number;
      const projectHash = current.projectHash;
      await writeFile(projectPath, source(200 + edit));
      current = await waitForState(
        origin,
        headers,
        (candidate) => (candidate.generation as number) > generation
          && candidate.buildStatus === "ready"
          && candidate.projectHash !== projectHash,
        `retention edit ${edit}`,
      );
    }
    const finalProjectHash = current.projectHash;
    current = await waitForStableState(
      origin,
      headers,
      (candidate) => candidate.buildStatus === "ready"
        && candidate.projectHash === finalProjectHash,
      "retention final revision",
    );
    const revision = current.revision as string;
    assert.notEqual(revision, firstRevision);
    let firstHandle = "";
    for (let seek = 0; seek < 140; seek += 1) {
      const response = await fetch(`${origin}/api/excerpts`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({
          ...EXACT_REQUEST,
          clientId: "retention-client",
          revision,
          transportEpoch: seek + 1,
          startSeconds: seek,
          endSeconds: seek + 1,
        }),
      });
      assert.equal(response.status, 200, `sequential seek ${seek} is admitted`);
      const value = await response.json() as {
        ok: boolean;
        excerpt?: { handle: string };
      };
      assert.equal(value.ok, true, JSON.stringify(value));
      assert(value.excerpt);
      if (seek === 0) firstHandle = value.excerpt.handle;
    }
    const retained = await devState(origin, headers) as {
      resourceCaps: {
        revisions: number;
        excerptHandles: number;
        excerptBytes: number;
        nativeStateBytesPerClient: number;
        durationEntries: number;
        unsupportedEntries: number;
      };
      resourceUsage: {
        revisions: number;
        excerptHandles: number;
        excerptBytes: number;
        nativeStateBytes: number;
        largestNativeResponseBytes: number;
        durationEntries: number;
        unsupportedEntries: number;
        highWater: {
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
    };
    assert.equal(retained.resourceUsage.revisions, retained.resourceCaps.revisions);
    assert.equal(retained.resourceUsage.excerptHandles, retained.resourceCaps.excerptHandles);
    assert(retained.resourceUsage.excerptBytes <= retained.resourceCaps.excerptBytes);
    assert(retained.resourceUsage.nativeStateBytes <= retained.resourceCaps.nativeStateBytesPerClient);
    assert(retained.resourceUsage.durationEntries <= retained.resourceCaps.durationEntries);
    assert(retained.resourceUsage.unsupportedEntries <= retained.resourceCaps.unsupportedEntries);
    assert(retained.resourceUsage.highWater.revisions <= retained.resourceCaps.revisions);
    assert(retained.resourceUsage.highWater.excerptHandles <= retained.resourceCaps.excerptHandles);
    assert(retained.resourceUsage.highWater.excerptBytes <= retained.resourceCaps.excerptBytes);
    assert.deepEqual(retained.resourceUsage.highWater, {
      eventClients: 0,
      playbackClients: 1,
      activeRenders: 1,
      revisions: 8,
      excerptHandles: 128,
      excerptBytes: 49_157_632,
      // Even the effect-free route retains its two serialized chain envelopes.
      nativeStateBytes: 512,
      largestNativeResponseBytes: 384_044,
      durationEntries: 1,
      unsupportedEntries: 0,
    });
    const evicted = await fetch(`${origin}/api/audio/${firstHandle}`, { headers });
    assert.equal(evicted.status, 404, "oldest owned excerpt handle is reclaimed at the count cap");
  } finally {
    await stopDev(started);
  }
});

test("root fader reuse replays complete master history, latency and tails at every rate", async () => {
  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-master-reuse-"));
    const artifactRoot = resolve(projectRoot, ".audio");
    const makeProject = (gain: number, store = artifactRoot) => {
      const part = s(kick808({ decay: ms(95) })).pattern("x ~ x ~").cycles(3).gain(dB(-20));
      const song = arrange(section("master-reuse", {length: beats(6), layers: [part]}));
      return project({ arrangement: song, tempo: bpm(120),
        executionContext: {projectRoot, artifactRoot: store},
        master: master({input: bus({id: "master-reuse-root", input: song,
          gain: env.curve([{at: ms(0), value: dB(gain - 5)}, {at: ms(900), value: dB(gain)},
            {at: ms(2000), value: dB(gain - 2)}], {scope: "project"}), pan: bipolar(gain / 30),
          chain: [eq([{type: "highpass", frequency: hz(45), q: q(.7)}])]}),
          chain: [distortion({kind: "soft", drive: norm(.08), mix: norm(.15)}),
            delayFx({time: ms(17), feedback: norm(.25), mix: norm(.2), maxTail: ms(180)}),
            eq([{type: "lowpass", frequency: hz(8000), q: q(.8)}]),
            limiter({ceiling: dbtp(-1), lookahead: ms(2), release: ms(100)})]})});
    };
    const baseline = (await prepareProject(makeProject(-2))).prepared;
    const edited = (await prepareProject(makeProject(-7))).prepared;
    const producer = await NativeDevSession.open(baseline, sampleRate, "fast");
    let duration = 0;
    try {
      duration = producer.opened.durationFrames;
      assert.ok(producer.opened.preFaderDependencyHash);
      let published = 0;
      for (let cursor = 0; cursor < duration;) {
        const end = Math.min(cursor + 31_337, duration);
        const result = await producer.advanceFrames(cursor, end);
        assert.equal(result.work.dependencyReusedFrames, 0);
        published += result.work.dependencyPublishedFrames;
        cursor = end;
      }
      assert.equal(published, duration, "startup prefix is stored without inflating public work");
    } finally { await producer.close(); }
    const reference = await render(makeProject(-7, resolve(projectRoot, "oracle")), "master", {
      sampleRate, quality: "preview", intent: "preview", encoding: "wav-f32", tail: "auto",
    });
    const expected = (await readFile(reference.path)).subarray(44);
    assert.equal(expected.length, duration * 8);
    const consumer = await NativeDevSession.open(edited, sampleRate, "fast");
    const usedObjects = new Set<string>();
    try {
      assert.equal(consumer.opened.preFaderDependencyHash, producer.opened.preFaderDependencyHash);
      assert.equal((await consumer.seekFrames(sampleRate * 2)).cursorFrame, 0,
        "an edited master must reconstruct its recurrence before a late excerpt");
      const chunks = [1, 127, 511, 513, 49_157];
      let index = 0, masterFrames = 0;
      for (let cursor = 0; cursor < duration;) {
        // The server seeks before each contiguous request; keep replayed master state.
        assert.equal((await consumer.seekFrames(cursor)).cursorFrame, cursor);
        const end = Math.min(cursor + chunks[index++ % chunks.length]!, duration);
        const result = await consumer.advanceFrames(cursor, end);
        assert.equal(result.work.sourceFrames, 0);
        assert.equal(result.work.timelineFrames, 0);
        assert.equal(result.work.clipFrames, 0);
        assert.equal(result.work.dependencyReusedFrames, end - cursor);
        assert.ok(result.work.limiterFrames > 0);
        const reconstructionFrames = result.work.effectFrames - result.work.limiterFrames * 4;
        assert.ok(Number.isSafeInteger(reconstructionFrames) && reconstructionFrames >= 0);
        // Native FIR workers count their extra history replay. At most 16
        // workers can each replay a prefix within this physical input block;
        // requests too short for two workers retain exactly the serial count.
        assert.ok(reconstructionFrames <= result.work.limiterFrames * 15);
        if (result.work.limiterFrames < 12_816) assert.equal(reconstructionFrames, 0);
        masterFrames += result.work.limiterFrames;
        result.preFaderDependencyObjects.forEach(hash => usedObjects.add(hash));
        assert.deepEqual(result.bytes.subarray(44), expected.subarray(cursor * 8, end * 8),
          `edited ordinary render parity at ${sampleRate}:${cursor}`);
        cursor = end;
      }
      assert.equal(masterFrames, duration + consumer.opened.routeLatencyFrames);
      assert.equal((await consumer.seekFrames(0)).cursorFrame, 0);
      const replay = await consumer.advanceFrames(0, 1003);
      assert.deepEqual(replay.bytes.subarray(44), expected.subarray(0, 1003 * 8));
      if (sampleRate === 48_000) {
        const controller = new AbortController();
        const pending = consumer.advanceFrames(1003, 96_000, controller.signal);
        const timer = setTimeout(() => controller.abort(), 1);
        try {
          await assert.rejects(pending, (error: unknown) => (error as {code?: string}).code === "CANCELLED");
          const stopped = await consumer.close();
          assert.ok(stopped !== undefined && stopped < 96_000, "cached master replay cancels before completion");
        } finally { clearTimeout(timer); }
      }
    } finally { await consumer.close(); }
    // Damage a physical PCM block after a successful full reuse. The next reader
    // must quarantine it and restore complete live history, never combine stale
    // upstream state with the already replayed master.
    const ir = JSON.parse(await readFile(edited.irPath, "utf8")) as {schemaVersion: string};
    const hashes = [...usedObjects];
    const damaged = resolve(artifactRoot, "cache", `schema-${ir.schemaVersion.replaceAll(".", "_")}`,
      `profile-${consumer.opened.engineProfileHash.slice(7)}`, "dependencies", hashes[1]!.slice(7), "native.pcm");
    await writeFile(damaged, "bad master dependency");
    const repaired = await NativeDevSession.open(edited, sampleRate, "fast");
    try {
      const prefix = await repaired.advanceFrames(0, sampleRate);
      assert.equal(prefix.work.sourceFrames, 0);
      const result = await repaired.advanceFrames(sampleRate, sampleRate * 2);
      assert.equal(result.processedFromFrame, 0);
      assert.ok(result.work.sourceFrames >= sampleRate * 2);
      assert.deepEqual(result.bytes.subarray(44), expected.subarray(sampleRate * 8, sampleRate * 2 * 8));
    } finally { await repaired.close(); }
  }
});


test("zero-latency master fader reuse preserves EQ recurrence after a same-revision restore", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-master-eq-reuse-"));
  const artifactRoot = resolve(projectRoot, ".audio");
  const makeProject = (gain: number) => {
    const song = arrange(section("zero-latency", {length: beats(8), layers: [
      audioClip(sine(hz(321)).gain(dB(-20)).freeze({duration: ms(4000)})),
    ]}));
    return project({arrangement: song, tempo: bpm(120),
      master: master({input: bus({id: "eq-root", input: song, gain: dB(gain)}),
        chain: [eq([{type: "lowpass", frequency: hz(3000), q: q(.8)}])]}),
      executionContext: {projectRoot, artifactRoot}});
  };
  const prepared = (await prepareProject(makeProject(-3))).prepared;
  const producer = await NativeDevSession.open(prepared, 48_000, "fast");
  try { await producer.advanceFrames(0, 96_000); }
  finally { await producer.close(); }
  const consumer = await NativeDevSession.open(prepared, 48_000, "fast");
  try {
    assert.equal(consumer.opened.routeLatencyFrames, 0);
    const seek = await consumer.seekFrames(60_000);
    assert.equal(seek.restoredFrame, 48_000);
    const result = await consumer.advanceFrames(seek.cursorFrame, 96_000);
    assert.equal(result.work.sourceFrames, 0);
    assert.equal(result.work.effectFrames, 48_000);
    assert.equal(result.work.limiterFrames, 0);
    const full = await render(makeProject(-3), "master", {sampleRate: 48_000, quality: "preview", intent: "preview", tail: "auto"});
    assert.deepEqual(result.bytes.subarray(44), (await readFile(full.path)).subarray(44 + 48_000 * 8, 44 + 96_000 * 8));
  } finally { await consumer.close(); }
});

test("Interactive origin payloads preserve all-rate PCM with isolated take identity and no checkpoints", async () => {
  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const root = await mkdtemp(resolve(tmpdir(), "audiocode-interactive-origin-"));
    const song = standalone(sine(hz(330)).gain(dB(-18)), { duration: sec(2), executionContext: { projectRoot: root } });
    const {prepared} = await prepareProject(song);
    const before = await readdir(prepared.artifactRoot, {recursive: true});
    const session = await NativeDevSession.open(prepared, sampleRate, "interactive");
    let pcm: Buffer;
    try {
      assert.equal(session.opened.firstAdvanceFrames, Math.ceil(sampleRate * 0.075));
      assert.equal(session.opened.maxAdvanceFrames, sampleRate / 10);
      assert.equal(session.opened.transportPolicy, "interactive-reset-v3");
      assert(session.opened.preparationBytesBound > session.opened.effectWorkspaceBytesBound);
      assert(session.opened.preparationBytesBound <= 64 * 1024 * 1024);
      assert.match(session.opened.takeId!, /^sha256:[0-9a-f]{64}$/);
      await assert.rejects(session.advanceFrames(0, sampleRate / 10), {code: "INVALID_TIME_RANGE"});
      await assert.rejects(session.seekFrames(sampleRate * 3), {code: "INVALID_TIME_RANGE"});
      const chunks: Buffer[] = [];
      let cursor = 0;
      while (cursor < sampleRate * 1.2) {
        const next = Math.min(cursor + (cursor === 0 ? session.opened.firstAdvanceFrames : session.opened.maxAdvanceFrames), sampleRate * 1.2);
        const audio = await session.advanceFrames(cursor, next);
        assert.equal(audio.takeId, session.opened.takeId);
        assert.equal(audio.transportPolicy, "interactive-reset-v3");
        assert.equal(audio.work.dependencyPublishedFrames + audio.work.branchPublishedFrames, 0);
        assert.equal(audio.preFaderDependencyHash, null);
        chunks.push(audio.bytes.subarray(44)); cursor = next;
      }
      pcm = Buffer.concat(chunks);
    } finally { await session.close(); }
    const after = await readdir(prepared.artifactRoot, {recursive: true});
    assert.deepEqual(after.filter(path => /checkpoint|dependency/.test(path)), before.filter(path => /checkpoint|dependency/.test(path)));
    const fast = await NativeDevSession.open(prepared, sampleRate, "fast");
    try {
      assert.equal(fast.opened.takeId, null);
      assert.notEqual(fast.opened.profileHash, session.opened.profileHash);
      const reference = await fast.advanceFrames(0, sampleRate * 1.2);
      assert.deepEqual(pcm!, reference.bytes.subarray(44));
    } finally { await fast.close(); }
  }
});

test("Interactive server delivers adjacent small payloads and retains playback after an invalid seek", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-interactive-server-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath, `import {standalone,sine,hz,dB,sec} from ${JSON.stringify(packageUrl)}; export default standalone(sine(hz(330)).gain(dB(-18)), {duration:sec(3)});`);
  const started = await startDev(projectPath);
  try {
    const {origin, headers} = await authenticate(started.startup.url);
    const request = (startSeconds: number) => fetch(`${origin}/api/excerpts`, {
      method: "POST", headers: {...headers, "Content-Type": "application/json"},
      body: JSON.stringify({clientId: "interactive-origin", revision: "revision-1", transportEpoch: 1,
        startSeconds, playbackMode: "interactive", playbackProfile: "interactive-audition-v3"}),
    });
    let cursor = 0, takeId: string | undefined;
    for (let chunk = 0; chunk < 13; chunk += 1) {
      if (chunk === 3) {
        const refusal = await request(4);
        const error = await refusal.json() as {error: {code: string}};
        assert.equal(error.error.code, "INVALID_TIME_RANGE");
      }
      const response = await request(cursor / 48_000);
      const body = await response.json() as {excerpt: {startFrame: number; endFrame: number; frames: number; takeId: string; transportPolicy: string; url: string; channelPeaks: [string, string, number[]][]}};
      assert.equal(response.status, 200, JSON.stringify(body));
      const audio = body.excerpt;
      takeId ??= audio.takeId;
      assert.equal(audio.takeId, takeId);
      assert.equal(audio.transportPolicy, "interactive-reset-v3");
      assert.equal(audio.startFrame, cursor);
      assert.equal(audio.frames, chunk === 0 ? 3600 : 4800);
      const graph = audio.channelPeaks.find(([kind]) => kind === "graph");
      assert.deepEqual(graph?.[2], Array(Math.ceil(audio.endFrame/960)-Math.floor(cursor/960)).fill(-18));
      const bytes = Buffer.from(await (await fetch(`${origin}${audio.url}`, {headers})).arrayBuffer());
      assert.equal(bytes.length, 44 + audio.frames * 8);
      assert.ok(bytes.subarray(44).some(byte => byte !== 0));
      cursor = audio.endFrame;
    }
  } finally { await stopDev(started); }
});


test("Interactive indexed seeks bind ordered takes and bound all-rate distant warmup", async () => {
  for (const sampleRate of [44_100, 48_000, 96_000] as const) {
    const root = await mkdtemp(resolve(tmpdir(), "audiocode-interactive-seek-"));
    const song = standalone(sine(hz(330)).gain(dB(-18)), {duration:sec(200),executionContext:{projectRoot:root}});
    const {prepared} = await prepareProject(song);
    const first = await NativeDevSession.open(prepared,sampleRate,"interactive");
    const second = await NativeDevSession.open(prepared,sampleRate,"interactive");
    try {
      assert.equal(first.opened.takeId,second.opened.takeId);
      const seen = new Set([first.opened.takeId]);
      for (const destination of [15,90,180,15,0]) {
        const target = destination * sampleRate;
        const a = await first.seekFrames(target);
        const b = await second.seekFrames(target);
        assert.equal(a.cursorFrame,target);
        assert.equal(a.takeId,b.takeId);
        assert(!seen.has(a.takeId)); seen.add(a.takeId);
        assert.equal(a.initialization!.anchorFrame,Math.max(0,target-sampleRate/4));
        assert(a.initialization!.sourceFrames <= sampleRate/4 + first.opened.routeLatencyFrames);
        const frames = target === 0 ? first.opened.firstAdvanceFrames : first.opened.maxAdvanceFrames;
        const audio = await first.advanceFrames(target,target+frames);
        const reference = await second.advanceFrames(target,target+frames);
        assert.equal(audio.takeId,a.takeId);
        assert.deepEqual(audio.bytes,reference.bytes);
        assert(audio.bytes.subarray(44).some(byte => byte !== 0));
      }
    } finally {await first.close(); await second.close();}
  }
});

test("Interactive cancellation drains one bounded command and keeps the prepared session reusable", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-interactive-cancel-"));
  const {prepared} = await prepareProject(standalone(sine(hz(220)), {duration:sec(200),executionContext:{projectRoot:root}}));
  const session = await NativeDevSession.open(prepared,48_000,"interactive");
  try {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(session.advanceFrames(0,3600,controller.signal), {code:"CANCELLED"});
    assert.equal(session.opened.cursorFrame,3600,"the drained response updates the retained native cursor");
    const seek = await session.seekFrames(90*48_000);
    assert.equal(seek.cursorFrame,90*48_000);
    const audio = await session.advanceFrames(seek.cursorFrame,seek.cursorFrame+4800);
    assert.equal(audio.takeId,seek.takeId);
    assert(audio.bytes.subarray(44).some(byte=>byte!==0));
  } finally {await session.close();}
});

test("Interactive server rejects obsolete epochs without disturbing the current take", async () => {
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-interactive-epochs-"));
  const projectPath=resolve(root,"song.ts"),packageUrl=pathToFileURL(resolve("dist/index.js")).href;
  await writeFile(projectPath,`import {standalone,sine,hz,sec} from ${JSON.stringify(packageUrl)};export default standalone(sine(hz(220)),{duration:sec(10)});`);
  const started=await startDev(projectPath);
  try {
    const {origin,headers}=await authenticate(started.startup.url);
    const request=async (startSeconds:number,transportEpoch:number)=>{
      const response=await fetch(`${origin}/api/excerpts`,{method:"POST",headers:{...headers,"Content-Type":"application/json"},body:JSON.stringify({clientId:"epochs",revision:"revision-1",transportEpoch,startSeconds,playbackMode:"interactive",playbackProfile:"interactive-audition-v3"})});
      return await response.json() as {ok:boolean;error?:{code:string};excerpt?:{takeId:string;endFrame:number;startFrame:number}};
    };
    const first=await request(2,3);assert(first.ok,JSON.stringify(first));
    const obsolete=await request(0,2);assert.equal(obsolete.error?.code,"CANCELLED");
    const adjacent=await request(first.excerpt!.endFrame/48000,3);
    assert(adjacent.ok);assert.equal(adjacent.excerpt!.takeId,first.excerpt!.takeId);
    const pending=request(5,4),latest=request(7,5);
    const results=await Promise.all([pending,latest]);
    assert(results[1].ok);assert.equal(results[1].excerpt!.startFrame,7*48000);
    const next=await request(results[1].excerpt!.endFrame/48000,5);
    assert(next.ok);assert.equal(next.excerpt!.takeId,results[1].excerpt!.takeId);
  } finally {await stopDev(started);}
});

test("Interactive candidates prepare beside audio and atomically retain fader DSP state", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-interactive-candidate-"));
  const makeProject = (gain: number, panPosition = 0, frequency = 321) => {
    const song = arrange(section("candidate-section", {length: beats(16), layers: [
      audioClip(sine(hz(frequency)).gain(dB(-20)).freeze({duration: ms(8000)})),
    ]}));
    return project({arrangement: song, tempo: bpm(120),
      master: master({input: bus({id: "candidate-root", input: song, gain: dB(gain),
        pan: bipolar(panPosition), chain: [delayFx({time: ms(173), feedback: norm(.4), mix: norm(.3)})]})}),
      executionContext: {projectRoot}});
  };
  const base = (await prepareProject(makeProject(0))).prepared;
  const edited = (await prepareProject(makeProject(-6, .3))).prepared;
  const changed = (await prepareProject(makeProject(-6, .3, 499))).prepared;
  const session = await NativeDevSession.open(base, 48_000, "interactive");
  const reference = await NativeDevSession.open(base, 48_000, "interactive");
  const ready = async (generation: number) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const status = await session.candidateStatus(generation);
      if (status.state === "ready") return;
      if (status.state === "failed") assert.fail(JSON.stringify(status.error));
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.fail("candidate did not prepare");
  };
  try {
    await Promise.all([session.advanceFrames(0, 3600), reference.advanceFrames(0, 3600)]);
    const originalTake = session.opened.takeId;
    // Serialization permits metadata commands beside the one ordered audio
    // request; preparation itself runs in the fixed native owner.
    await Promise.all([session.prepareRevision(edited, 1), session.advanceFrames(3600, 8400)]);
    await reference.advanceFrames(3600, 8400);
    await ready(1);
    const result = await session.applyRevision(1);
    assert.equal(result.classification, "fader");
    assert.equal(result.applicationFrame, 8400);
    assert.equal(result.initialization, null);
    assert.notEqual(session.opened.takeId, originalTake);
    const [actual, old] = await Promise.all([session.advanceFrames(8400, 13200), reference.advanceFrames(8400, 13200)]);
    const gain = Math.fround(10 ** (Math.fround(-6) / 20));
    const left = Math.fround(Math.cos(Math.fround(Math.fround(.3) * Math.fround(Math.PI / 2))));
    for (let frame = 144; frame < 4800; frame++) {
      for (let channel = 0; channel < 2; channel++) {
        const offset = 44 + frame * 8 + channel * 4;
        const expected = Math.fround(old.bytes.readFloatLE(offset) * Math.fround(gain * (channel === 0 ? left : 1)));
        assert.ok(Math.abs(actual.bytes.readFloatLE(offset) - expected) < 1e-7, `retained recurrence ${frame}:${channel}`);
      }
    }
    const beforeNoop = session.opened.takeId;
    await session.prepareRevision(edited, 2); await ready(2);
    assert.equal((await session.applyRevision(2)).classification, "no-op");
    assert.equal(session.opened.takeId, beforeNoop);
    await session.prepareRevision(changed, 3);
    await session.prepareRevision(edited, 4);
    await assert.rejects(session.candidateStatus(3), {code: "STALE_REVISION"});
    await ready(4);
    assert.equal((await session.applyRevision(4)).classification, "no-op");
    // Native validation checks the supplied digest, retaining active playback
    // after failure without an SDK-authored substitute IR.
    await session.prepareRevision({...changed, projectHash: base.projectHash}, 5);
    let failed = await session.candidateStatus(5);
    for (let i = 0; failed.state === "preparing" && i < 1000; i++) {
      await new Promise(resolve => setTimeout(resolve, 5)); failed = await session.candidateStatus(5);
    }
    assert.equal(failed.state, "failed");
    assert.equal(session.opened.takeId, beforeNoop);
    await session.advanceFrames(13200, 18000);
    await session.prepareRevision(changed, 6); await ready(6);
    const reset = await session.applyRevision(6);
    assert.equal(reset.classification, "initialize-group");
    assert.equal(reset.applicationFrame, 18000);
    assert.equal(reset.initialization?.warmupFrames, 12000);
    assert.equal(session.opened.projectHash, changed.projectHash);
    const changedAudio = await session.advanceFrames(18000, 22800);
    assert(changedAudio.bytes.subarray(44).some(byte => byte !== 0));
    await session.prepareRevision(edited,7); await ready(7);
    const rebased = await session.applyRevision(7,8400);
    assert.equal(rebased.classification,"initialize-group");
    assert.equal(rebased.transportRebased,true);
    assert.equal(rebased.previousCursorFrame,22800);
    assert.equal(rebased.applicationFrame,8400);
    assert.equal(rebased.initialization?.destinationFrame,8400);
    assert.equal((await session.advanceFrames(8400,13200)).startFrame,8400);
    await session.prepareRevision(edited,8); await ready(8);
    const afterSeekNoop = await session.applyRevision(8);
    assert.equal(afterSeekNoop.classification,"no-op");
    assert.equal(afterSeekNoop.initialization,null,"an earlier seek is not repeated application work");
    await session.prepareRevision(base,9); await ready(9);
    assert.equal((await session.applyRevision(9)).initialization,null);
  } finally { await session.close(); await reference.close(); }
});

test("Interactive watched candidates keep the old native take through builds and apply at its next boundary", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-interactive-save-"));
  const projectPath = resolve(root, "song.ts");
  const packageUrl = pathToFileURL(resolve("dist/index.js")).href;
  const source = (gain: number) => `import {arrange,section,audioClip,sine,hz,dB,ms,beats,project,bpm,master,bus} from ${JSON.stringify(packageUrl)};
const song=arrange(section("song",{length:beats(16),layers:[audioClip(sine(hz(321)).gain(dB(-20)).freeze({duration:ms(8000)}))]}));
export default project({arrangement:song,tempo:bpm(120),master:master({input:bus({id:"root",input:song,gain:dB(${gain})})})});`;
  await writeFile(projectPath, source(0));
  const started = await startDev(projectPath);
  try {
    const {origin, headers} = await authenticate(started.startup.url);
    const post = async (path: string, body: Record<string, unknown>) => {
      const response = await fetch(`${origin}${path}`, {method:"POST", headers:{...headers,"Content-Type":"application/json"}, body:JSON.stringify(body)});
      return await response.json() as any;
    };
    const excerpt = (revision: string, startSeconds: number, applyGeneration?: number) => post("/api/excerpts", {
      clientId:"live-edits", revision, startSeconds, transportEpoch:1,
      playbackMode:"interactive", playbackProfile:"interactive-audition-v3", ...(applyGeneration === undefined ? {} : {applyGeneration}),
    });
    const first = await excerpt("revision-1", 0);
    assert.equal(first.ok, true, JSON.stringify(first));
    const take = first.excerpt.takeId;
    await writeFile(projectPath, "export default this is invalid TypeScript");
    await waitForState(origin, headers, state => state.buildStatus === "error", "invalid save");
    const old = await excerpt("revision-1", .075);
    assert.equal(old.ok, true, JSON.stringify(old));
    assert.equal(old.excerpt.takeId, take);
    assert.equal(old.excerpt.startFrame, 3600);
    await writeFile(projectPath, source(-6));
    const next = await waitForStableState(origin, headers, state => state.buildStatus === "ready" && state.revision !== "revision-1", "valid recovery");
    const revision = next.revision as string;
    let candidate = await post("/api/candidate", {clientId:"live-edits", revision, action:"prepare"});
    assert.equal(candidate.ok, true, JSON.stringify(candidate));
    const advancing = await excerpt("revision-1", .175);
    assert.equal(advancing.ok, true, JSON.stringify(advancing));
    assert.equal(advancing.excerpt.takeId, take);
    for (let i = 0; candidate.status.state === "preparing" && i < 1000; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
      candidate = await post("/api/candidate", {clientId:"live-edits", revision, action:"status"});
      assert.equal(candidate.ok, true, JSON.stringify(candidate));
    }
    assert.equal(candidate.status.state, "ready", JSON.stringify(candidate));
    const applied = await excerpt(revision, .2, candidate.generation);
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.revisionApplication.classification, "fader");
    assert.equal(applied.revisionApplication.applicationFrame, 13200);
    assert.equal(applied.excerpt.startFrame, 13200);
    assert.notEqual(applied.excerpt.takeId, take);
    const receipt = await post("/api/candidate", {clientId:"live-edits", revision, action:"status"});
    assert.equal(receipt.status.state, "applied");
    assert.deepEqual(receipt.status.application, applied.revisionApplication);
    const adjacent = await excerpt(revision, .375);
    assert.equal(adjacent.ok, true, JSON.stringify(adjacent));
    assert.equal(adjacent.excerpt.startFrame, applied.excerpt.endFrame);
    assert.equal(adjacent.excerpt.takeId, applied.excerpt.takeId);
    await post("/api/cancel", {clientId:"live-edits",transportEpoch:2});
    const pausedReceipt = await post("/api/candidate", {clientId:"live-edits", revision, action:"status"});
    assert.equal(pausedReceipt.status.state,"applied","pausing between requests retains the prepared Interactive owner");
    const resumed = await excerpt(revision,.475);
    assert.equal(resumed.ok,true,JSON.stringify(resumed));
    assert.equal(resumed.excerpt.takeId,applied.excerpt.takeId);
  } finally { await stopDev(started); }
});


test("Interactive note migration retains synth and sample voices without retroactive inserted notes", async () => {
  for (const rate of [44_100, 48_000, 96_000] as const) for (const family of ["synth", "sample"] as const) {
    const frame = (at48k: number) => Math.round(at48k * rate / 48_000);
    const projectRoot = await mkdtemp(resolve(tmpdir(), `audiocode-interactive-notes-${family}-`));
    const synth = subtractive({oscillators:[{wave:"triangle"}],
      ampEnvelope:env.adsr({attack:ms(2),decay:ms(30),sustain:norm(.6),release:ms(500)})}).voices(8).id("migration-voice");
    const sampled = player(sine(hz(377)).gain(dB(-12)).freeze({duration:ms(800)})).voices(8).id("migration-voice");
    const voice = family === "synth" ? synth : sampled;
    const makeProject = (pattern: string) => {
      const part = s(voice).pattern(pattern).cycle(beats(1)).cycles(4).gain(dB(-12)).id("migration-notes");
      const song = arrange(section("migration-section", {length:beats(4),layers:[part]})).id("migration-song");
      return project({arrangement:song,tempo:bpm(120),master:master({input:bus({id:"migration-root",input:song})}),executionContext:{projectRoot}});
    };
    const base = (await prepareProject(makeProject("x ~ ~ x"))).prepared;
    const edited = (await prepareProject(makeProject("x x ~ x"))).prepared;
    const session = await NativeDevSession.open(base, rate, "interactive");
    const reference = await NativeDevSession.open(base, rate, "interactive");
    try {
      for (const owner of [session, reference]) {
        await owner.advanceFrames(0, frame(3600)); await owner.advanceFrames(frame(3600), frame(8400));
      }
      await session.prepareRevision(edited, 1);
      let status = await session.candidateStatus(1);
      for (let i = 0; status.state === "preparing" && i < 1000; i++) {
        await new Promise(resolve => setTimeout(resolve, 5)); status = await session.candidateStatus(1);
      }
      assert.equal(status.state, "ready", JSON.stringify(status));
      const result = await session.applyRevision(1);
      assert.equal(result.classification, "notes", family);
      assert.equal(result.retainedVoices, 1, family);
      assert.equal(result.retiredVoices, 0, family);
      assert.equal(result.initialization, null);
      for (const [start, end] of [[8400,13200],[13200,18000]] as const) {
        const actual = await session.advanceFrames(frame(start),frame(end));
        const old = await reference.advanceFrames(frame(start),frame(end));
        assert.deepEqual(actual.bytes.subarray(44), old.bytes.subarray(44), `${family} retains age/release/state and skips the inserted historical NoteOn`);
      }
      // The candidate's later added NoteOn is delivered normally.
      const chunks = async (owner: NativeDevSession) => {
        const chunks: Buffer[] = [];
        for (let start = 18000; start < 36000; start += 4500) chunks.push((await owner.advanceFrames(frame(start),frame(start+4500))).bytes.subarray(44));
        return Buffer.concat(chunks);
      };
      assert.notDeepEqual(await chunks(session), await chunks(reference), `${family} applies future scheduling`);
      // Returning to this destination chases the candidate's two historical
      // notes. Removing both must retire their ordinary owners immediately;
      // only already produced intrinsic alignment may drain afterward.
      await session.seekFrames(frame(8400));
      const removed = (await prepareProject(makeProject("~ ~ ~ x"))).prepared;
      await session.prepareRevision(removed, 2);
      let removalStatus = await session.candidateStatus(2);
      for (let i = 0; removalStatus.state === "preparing" && i < 1000; i++) {
        await new Promise(resolve => setTimeout(resolve, 5)); removalStatus = await session.candidateStatus(2);
      }
      assert.equal(removalStatus.state, "ready");
      const removal = await session.applyRevision(2);
      assert.equal(removal.classification, "notes");
      assert.equal(removal.retainedVoices, 0);
      assert(removal.retiredVoices >= 1);
      const drained = await session.advanceFrames(frame(8400),frame(13200));
      assert(drained.bytes.subarray(-200*8).every(byte => byte === 0), `${family} removes sounding voices after bounded intrinsic drain at ${rate}`);
    } finally { await session.close(); await reference.close(); }
  }
});

test("Interactive future clip content preserves active voices and clip cursors while active clip changes initialize", async () => {
  const projectRoot = await mkdtemp(resolve(tmpdir(), "audiocode-interactive-clip-edit-"));
  const makeProject = (futureFrequency: number, bedFrequency = 311) => {
    const voice = subtractive({oscillators:[{wave:"saw"}],
      ampEnvelope:env.adsr({attack:ms(3),decay:ms(30),sustain:norm(.6),release:ms(700)})}).voices(8).id("clip-edit-voice");
    const part = s(voice).pattern("x ~ ~ x").cycle(beats(1)).cycles(4).gain(dB(-18)).id("clip-edit-notes");
    const bed = audioClip(sine(hz(bedFrequency)).gain(dB(-24)).freeze({duration:ms(500)}),
      {start:beats(0),duration:beats(1)}).id("clip-edit-bed");
    const future = audioClip(sine(hz(futureFrequency)).gain(dB(-24)).freeze({duration:ms(500)}),
      {start:beats(2),duration:beats(1)}).id("clip-edit-future");
    const song = arrange(section("clip-edit-section",{length:beats(4),layers:[part,bed,future]})).id("clip-edit-song");
    return project({arrangement:song,tempo:bpm(120),master:master({input:bus({id:"clip-edit-root",input:song})}),executionContext:{projectRoot}});
  };
  const base = (await prepareProject(makeProject(440))).prepared;
  const future = (await prepareProject(makeProject(660))).prepared;
  const active = (await prepareProject(makeProject(660, 577))).prepared;
  const session = await NativeDevSession.open(base, 48_000, "interactive");
  const reference = await NativeDevSession.open(base, 48_000, "interactive");
  const prepare = async (prepared: typeof base, generation: number) => {
    await session.prepareRevision(prepared, generation);
    let status = await session.candidateStatus(generation);
    for (let i = 0; status.state === "preparing" && i < 1000; i++) {
      await new Promise(resolve => setTimeout(resolve, 5)); status = await session.candidateStatus(generation);
    }
    assert.equal(status.state, "ready", JSON.stringify(status));
    return session.applyRevision(generation);
  };
  try {
    for (const owner of [session,reference]) {
      await owner.advanceFrames(0,3600); await owner.advanceFrames(3600,8400);
    }
    const applied = await prepare(future,1);
    assert.equal(applied.classification,"timeline");
    assert.equal(applied.retainedVoices,1);
    for (const [start,end] of [[8400,13200],[13200,18000]] as const) {
      assert.deepEqual((await session.advanceFrames(start,end)).bytes.subarray(44),
        (await reference.advanceFrames(start,end)).bytes.subarray(44), "unchanged active clip/source PCM retains its cursor and recurrence");
    }
    // Replay the same ordered history in another native session below the
    // future clip start; the candidate must not seek its not-yet-active graph.
    let difference = false;
    for (let start = 18000; start < 61200; start += 4800) {
      const end = Math.min(start + 4800,61200);
      const actual = await session.advanceFrames(start,end);
      const old = await reference.advanceFrames(start,end);
      if (start >= 48000 && !actual.bytes.subarray(44).equals(old.bytes.subarray(44))) difference = true;
    }
    assert(difference, "new future clip content is delivered");
    await session.seekFrames(8400);
    const reset = await prepare(active,2);
    assert.equal(reset.classification,"initialize-group");
    assert.equal(reset.initialization?.destinationFrame,8400);
  } finally { await session.close(); await reference.close(); }
});

test("project coordinator serves validated Canvas variations from one source generation", async () => {
  const {EvaluationSession,evaluateProject}=await import("../packages/sdk/src/dev/evaluate.js");
  const root=await mkdtemp(resolve(tmpdir(),"audiocode-warm-canvas-"));
  const file=resolve(root,"loop.ts");
  const source=(await readFile("consumer/recipes/canvas.ts","utf8"))
    .replace('from "audiocode"', 'from '+JSON.stringify(new URL("../packages/sdk/src/index.js",import.meta.url).href));
  const session=new EvaluationSession();
  const publications:string[]=[];
  session.onPublished=prepared=>publications.push(prepared.projectHash);
  try {
    await writeFile(file,source);
    const original=await evaluateProject(file,[],undefined,undefined,session);
    const controls={...original.canvas!.initial,bassHz:1600};
    const preview=()=>evaluateProject(file,[],undefined,controls,session);
    const first=await preview();
    assert.notEqual(first.prepared.projectHash,original.prepared.projectHash);
    assert.deepEqual((await preview()).prepared,first.prepared);
    assert.deepEqual(publications,[first.prepared.projectHash]);
    await rm(first.prepared.irPath);
    assert.deepEqual((await preview()).prepared,first.prepared);
    assert.equal(publications.length,2);
    await writeFile(file,source.replace("bpm(120)","bpm(121)"));
    const changed=await evaluateProject(file,[],undefined,undefined,session);
    assert.notEqual(changed.prepared.projectHash,original.prepared.projectHash);
    assert.notEqual((await preview()).prepared.projectHash,first.prepared.projectHash);
    const controller=new AbortController();
    const pending=evaluateProject(file,[],controller.signal,controls,session);
    controller.abort();
    await assert.rejects(pending,{code:"CANCELLED"});
    assert.equal((await preview()).prepared.projectHash,publications.at(-1));
  } finally {
    session.close();
    await rm(root,{recursive:true,force:true});
  }
});

test("project coordinator serves bounded Canvas projections with stereo energy and calibrated frequencies", async () => {
  const {projectSignal,inspectSignal}=await import("../packages/sdk/src/dev/scope.js");
  const rate=48000, tone=rate*40/4096;
  const pcm=Float32Array.from({length:rate*2},(_,i)=>
    (i%2===0?.5:-.5)*Math.sin(2*Math.PI*tone*Math.floor(i/2)/rate));
  const {rms,min,max,spectrum}=projectSignal(pcm,rate);
  assert.ok(Math.abs(Math.sqrt(rms.reduce((n,x)=>n+x*x,0)/rms.length)-Math.SQRT1_2/2)<.001);
  assert.equal(Math.max(...max),.5);
  assert.equal(Math.min(...min),-.5);
  const band=Math.floor(64*Math.log(tone/20)/Math.log(1000));
  assert.equal(spectrum.indexOf(Math.max(...spectrum)),band);
  assert.ok(Math.abs(spectrum[band]!+6.02)<.01);
  assert.ok(projectSignal(new Float32Array(512),rate).spectrum.every(x=>x===-90));
  assert.throws(()=>projectSignal(new Float32Array([0,NaN]),rate),{code:"INVALID_SESSION_FRAME"});
  const query={source:"master",kind:"master",startFrame:0,endFrame:rate*3+1};
  await assert.rejects(inspectSignal(query,{type:"Envelope"},rate*4,rate,
    async()=>assert.fail("invalid range opened a renderer"),new AbortController().signal),{code:"INVALID_COMPANION_QUERY"});
});

test("project coordinator serves native Canvas revisions and saves only explicitly kept fields", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-canvas-"));
  const file = resolve(root, "loop.ts");
  const source = (await readFile("consumer/recipes/canvas.ts", "utf8"))
    .replace('from "audiocode"', 'from ' + JSON.stringify(new URL("../packages/sdk/src/index.js",import.meta.url).href));
  await writeFile(file, source);
  const {startWorkspaceServer} = await import("../packages/sdk/src/dev/workspace-server.js");
  const server = await startWorkspaceServer({path:file,open:false});
  try {
    const {headers} = await authenticate(server.browserUrl);
    const mount = async (listener:string) => {
      const workspace = async () => (await (await fetch(server.url+"/api/workspace?listener="+listener,{headers})).json()).workspace;
      const project = (await workspace()).selected;
      assert.equal((await workspace()).songId,project);
      const opened = await fetch(server.url+"/api/workspace/select",{
        headers:{...headers,"Content-Type":"application/json"}, method:"POST",
        body:JSON.stringify({listener,project,intent:1}),
      });
      assert.equal(opened.status,202);
      const deadline = Date.now()+10000;
      do {
        const {status,basePath,error} = await workspace();
        if (status==="ready") return server.url+basePath;
        assert.notEqual(status,"error",error?.message);
        await new Promise(resolve=>setTimeout(resolve,30));
      } while (Date.now()<deadline);
      throw Error("Canvas did not load");
    };
    const origin = await mount("listener_canvas_first");
    const first = await devState(origin,headers);
    const canvas = first.canvas as import("../packages/sdk/src/canvas.js").CanvasSnapshot;
    assert.equal(first.songTitle,"Night Shift");
    assert.equal(first.take,1);
    assert.equal(canvas.sourceHash,first.projectHash);
    assert.deepEqual(canvas.values,canvas.initial);
    assert.equal("preview" in canvas,false);
    const inspect = async (revision:unknown,patch:object={}) => {
      const query={kind:"bus",source:"kick",startFrame:24000,endFrame:48000,...patch};
      const response=await fetch(origin+"/api/metadata/scope",{
        method:"POST",headers:{...headers,"Content-Type":"application/json"},body:JSON.stringify({revision,query}),
      });
      return response.json();
    };
    const plotted=await inspect(first.revision);
    assert.equal(plotted.ok,true,plotted.error?.message);
    assert.equal(plotted.projectHash,first.projectHash);
    assert.equal(plotted.data.rms.length,256);
    assert.equal(plotted.data.spectrum.length,64);
    assert.ok(Math.max(...plotted.data.rms)>0.001);
    for(const invalid of [{source:"hats"},{source:"master",kind:"master"},{startFrame:-1},{endFrame:200000},{extra:1}]){
      assert.equal((await inspect(first.revision,invalid)).error.code,"INVALID_COMPANION_QUERY");
    }
    const post = (action:string,generation:unknown,body:object) => fetch(origin + "/api/canvas/" + action, {
      method:"POST",headers:{...headers,"Content-Type":"application/json"},
      body:JSON.stringify({session:canvas.session,generation,...body}),
    });
    const values = {...canvas.initial, bassHz:1600, kickDecayMs:245};
    for (const invalid of [{}, {...values,extra:1}, {...values,bassHz:300}, {...values,hats:"121"}]) {
      const bad = await post("preview",first.generation,{values:invalid});
      assert.equal(bad.status,400);
      assert.equal((await bad.json()).error.code,"INVALID_CANVAS");
    }
    assert.equal((await post("preview",first.generation,{values})).status,200);
    const draft = await devState(origin,headers);
    assert.notEqual(draft.projectHash,first.projectHash);
    assert.equal((await inspect(first.revision)).error.code,"UNKNOWN_REVISION");
    const updated=await inspect(draft.revision);
    assert.equal(updated.projectHash,draft.projectHash);
    assert.notDeepEqual(updated.data.rms,plotted.data.rms);
    const other = await devState(await mount("listener_canvas_other"),headers);
    assert.equal(other.projectHash,first.projectHash);
    assert.notEqual((other.canvas as typeof canvas).session,canvas.session);
    assert.equal((await post("keep",first.generation,{id:"bass"})).status,409);
    assert.equal((await post("keep",draft.generation,{id:"../invalid"})).status,400);
    const receipt = resolve(root,".audio","canvas","loop.ts",canvas.session+".json");
    await assert.rejects(readFile(receipt),{code:"ENOENT"});
    const {canvasFeedback} = await import("../packages/sdk/src/dev/canvas-feedback.js");
    assert.deepEqual(await canvasFeedback(file),{ok:true,status:"empty"});
    await assert.rejects(canvasFeedback(file,"../invalid"),{code:"INVALID_COMMAND"});
    await assert.rejects(canvasFeedback(file,canvas.session,"0"),{code:"INVALID_COMMAND"});
    const listening = canvasFeedback(file,canvas.session,"4");
    assert.equal((await post("keep",draft.generation,{id:"bass",values:{bassHz:999}})).status,200);
    const saved = JSON.parse(await readFile(receipt,"utf8"));
    assert.deepEqual(saved.kept,{bassHz:1600,bassDecayMs:72});
    assert.equal(saved.sourceHash,first.projectHash);
    const result = {ok:true,status:"kept",session:canvas.session,receipt:saved};
    assert.deepEqual(await listening,result);
    assert.deepEqual(await canvasFeedback(file),result);
    assert.deepEqual(await canvasFeedback(file,(other.canvas as typeof canvas).session),{ok:true,status:"empty"});
    assert.deepEqual(await canvasFeedback(file,canvas.session,"1"),{ok:true,status:"timeout"});
    assert.equal(await readFile(file,"utf8"),source);
    assert.equal((await post("preview",draft.generation,{values:canvas.initial})).status,200);
    const original = await devState(origin,headers);
    assert.equal(original.projectHash,first.projectHash);
    assert.deepEqual((original.canvas as typeof canvas).kept,saved.kept);
    const passage = {startFrame:12000,endFrame:24000,sampleRate:original.sampleRate};
    assert.equal((await post("keep",original.generation,{action:"remove",id:"bass"})).status,200);
    assert.deepEqual(JSON.parse(await readFile(receipt,"utf8")).kept,{});
    assert.equal((await post("keep",original.generation,{action:"finish"})).status,400);
    assert.equal((await post("keep",original.generation,{id:"kick",passage:{...passage,endFrame:99999999}})).status,400);
    assert.equal((await post("keep",original.generation,{id:"kick",passage})).status,200);
    const round = canvasFeedback(file,canvas.session,"6",undefined,true);
    await writeFile(file,source.replace("bassHz: 800","bassHz: 1600")+'\nexport const takeNote = "Brighter bass";');
    const pending = await waitForState(origin,headers,state => state.incoming==="Brighter bass","offer pending take");
    assert.equal((pending.canvas as typeof canvas).session,canvas.session);
    assert.equal(pending.take,1);
    assert.equal((await post("preview",pending.generation,{values})).status,409);
    assert.equal((await post("keep",pending.generation,{action:"finish"})).status,200);
    const finished = await round;
    assert.equal(finished.status,"finished");
    assert("receipt" in finished);
    assert.deepEqual(finished.receipt.passages,{kick:passage});
    assert.equal((await post("keep",pending.generation,{id:"bass"})).status,400);
    const ack = async () => (await (await fetch(origin+"/api/canvas/ack?session="+canvas.session,{headers})).json()).received;
    assert.equal(await ack(),false);
    const accepted = await canvasFeedback(file,canvas.session,undefined,undefined,true,true);
    assert("acknowledged" in accepted && accepted.acknowledged);
    assert.equal(await ack(),true);
    assert.equal((await post("take",pending.generation,{action:"open"})).status,200);
    const refreshed=await devState(origin,headers);
    assert.equal(refreshed.take,2);
    assert.notEqual(refreshed.projectHash,first.projectHash);
    assert.equal((await post("take",refreshed.generation,{action:"previous"})).status,200);
    const previous=await devState(origin,headers);
    assert.equal(previous.projectHash,first.projectHash);
    assert.equal((await post("take",previous.generation,{action:"current"})).status,200);
    assert.equal((await devState(origin,headers)).projectHash,refreshed.projectHash);
    assert.deepEqual((refreshed.canvas as typeof canvas).kept,{});
    assert.equal((await post("keep",refreshed.generation,{id:"bass"})).status,409);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});

test("project coordinator serves knob combinations and Keep finishes the complete group", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-knobs-"));
  const projectPath = resolve(root, "keys.ts");
  const source = (await readFile("consumer/recipes/knobs.ts", "utf8"))
    .replace('from "audiocode"', 'from ' + JSON.stringify(new URL("../packages/sdk/src/index.js", import.meta.url).href));
  await writeFile(projectPath, source);
  const server = await startDevServer({projectPath, open:false});
  try {
    const {origin,headers} = await authenticate(server.browserUrl);
    const first = await devState(origin,headers);
    const {initial,session} = first.canvas as import("../packages/sdk/src/canvas.js").CanvasSnapshot;
    const post = (action:string,generation:unknown,body:object) => fetch(origin + "/api/canvas/" + action, {
      method:"POST", headers:{...headers,"Content-Type":"application/json"},
      body:JSON.stringify({session,generation,...body}),
    });
    const values = {touch:90,height:25,movement:40,harmony:75};
    for (const bad of [{height:50}, {...values, harmony:1}, {...values, height:NaN}]) {
      const response = await post("preview", first.generation, {values:bad});
      assert.equal(response.status,400);
      assert.equal((await response.json()).error.code,"INVALID_CANVAS");
    }
    assert.equal((await post("preview",first.generation,{values})).status,200);
    const draft = await devState(origin,headers);
    assert.notEqual(draft.projectHash,first.projectHash);
    assert.equal((await post("keep",first.generation,{id:"keys"})).status,409);
    const {canvasFeedback} = await import("../packages/sdk/src/dev/canvas-feedback.js");
    assert.equal((await canvasFeedback(projectPath,session)).status,"empty");
    assert.equal((await post("keep",draft.generation,{id:"keys"})).status,200);
    const result = await canvasFeedback(projectPath,session,undefined,undefined,true);
    assert.equal(result.status,"finished");
    assert("receipt" in result);
    assert.deepEqual(result.receipt.kept,values);
    assert.deepEqual(result.receipt.initial,initial);
    assert.equal(result.receipt.sourceHash,first.projectHash);
    assert.equal(await readFile(projectPath,"utf8"),source);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});

test("project coordinator serves adjacent Interactive audio during repeated harmony-only Canvas edits", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-live-harmony-"));
  const projectPath = resolve(root, "surface.ts");
  const source = (await readFile("consumer/recipes/variations.ts","utf8"))
    .replace('from "audiocode"', 'from ' + JSON.stringify(new URL("../packages/sdk/src/index.js", import.meta.url).href));
  await writeFile(projectPath,source);
  const server = await startDevServer({projectPath,open:false});
  try {
    const {origin,headers} = await authenticate(server.browserUrl);
    const post = async (path:string,body:object) => {
      const response = await fetch(origin+"/api/"+path,{method:"POST",headers:{...headers,"Content-Type":"application/json"},
        body:JSON.stringify({clientId:"live-harmony",...body})});
      const reply = await response.json();
      assert.equal(reply.ok,true,JSON.stringify(reply.error));
      return reply;
    };
    let state = await devState(origin,headers);
    const canvas = state.canvas as import("../packages/sdk/src/canvas.js").CanvasSnapshot;
    // At 9.55 s all three harmony buses can lose their current notes on
    // switching from Tense to Open. The next onset is still hundreds of ms away.
    let cursor = 9.15 * 48000;
    const audio = async (apply=false) => {
      const reply = await post("excerpts",{revision:state.revision,transportEpoch:state.generation,
        startSeconds:cursor/48000,playbackMode:"interactive",playbackProfile:"interactive-audition-v3",
        ...(apply?{applyGeneration:state.generation,applicationFrame:cursor}:{})});
      if(apply){
        assert.equal(reply.revisionApplication.classification,"initialize-group");
        assert.equal(reply.revisionApplication.applicationFrame,cursor);
        assert.equal(reply.revisionApplication.transportRebased,false);
      }
      assert.equal(reply.excerpt.startFrame,cursor);
      const response = await fetch(origin+reply.excerpt.url,{headers});
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const wav = Buffer.from(await response.arrayBuffer());
      assert.equal(wav.toString("ascii",0,4),"RIFF");
      assert.equal(wav.length,44+(reply.excerpt.endFrame-cursor)*8);
      for(let start=44;start<wav.length;start+=960*8){
        let peak=0;
        for(let i=start;i<Math.min(wav.length,start+960*8);i+=4)peak=Math.max(peak,Math.abs(wav.readFloatLE(i)));
        assert(Number.isFinite(peak)&&peak>.0001,"each 20 ms window contains audible PCM");
      }
      cursor=reply.excerpt.endFrame;
      return reply.excerpt.takeId;
    };
    const harmony=canvas.controls.find(control=>control.id==="harmony")!.solo!;
    const targets=harmony.map(target=>({...target,trimDb:0,mute:false,solo:true}));
    assert.deepEqual(targets.map(row=>row.id),["chords","bass","bells"]);
    const mix = (adjustments?:typeof targets,expectedGeneration?:number) => post("mix",{
      revision:state.revision,projectHash:state.projectHash,
      ...(adjustments?{action:"apply",adjustments,expectedGeneration}:{action:"state"}),
    });
    const original = await audio();
    const isolated = await mix(targets,(await mix()).mixState.generation);
    let take = await audio();
    assert.notEqual(take,original);
    assert.equal(take,isolated.takeId);
    for(const chords of [2,0,1]){
      await post("canvas/preview",{session:canvas.session,generation:state.generation,values:{...canvas.initial,chords}});
      state = await devState(origin,headers);
      const {revision} = state;
      let candidate = await post("candidate",{revision,action:"prepare"});
      for(let i=0;candidate.status.state==="preparing"&&i<1000;i++){
        await new Promise(resolve=>setTimeout(resolve,5));
        candidate = await post("candidate",{revision,action:"status"});
      }
      assert.equal(candidate.status.state,"ready");
      const changed = await audio(true);
      assert.notEqual(changed,take);
      take = await audio();
      assert.equal(take,changed);
      assert.deepEqual((await mix()).mixState.adjustments.map((row:{id:string})=>row.id).sort(),["bass","bells","chords"]);
      if(chords===0){
        cursor=14.75*48000;
        take=await audio();
      }
    }
    const full = await mix([],(await mix()).mixState.generation);
    assert.deepEqual(full.mixState.adjustments,[]);
    assert.equal(await audio(),full.takeId);
    assert.deepEqual((await devState(origin,headers)).canvas,state.canvas);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});

test("project coordinator serves a composed Canvas with repeatable independent native variations", async () => {
  const root = await mkdtemp(resolve(tmpdir(), "audiocode-variations-"));
  const projectPath = resolve(root, "surface.ts");
  const source = (await readFile("consumer/recipes/variations.ts","utf8"))
    .replace('from "audiocode"', 'from ' + JSON.stringify(new URL("../packages/sdk/src/index.js", import.meta.url).href));
  await writeFile(projectPath,source);
  const server = await startDevServer({projectPath,open:false});
  try {
    const {origin,headers} = await authenticate(server.browserUrl);
    const first = await devState(origin,headers);
    const canvas = first.canvas as import("../packages/sdk/src/canvas.js").CanvasSnapshot;
    assert.equal(typeof canvas.layout,"object");
    assert(canvas.controls.every(c=>!c.kind));
    const {canvasFeedback} = await import("../packages/sdk/src/dev/canvas-feedback.js");
    const {resolveProject} = await import("../packages/sdk/src/project-loader.js");
    const {resolveCanvas} = await import("../packages/sdk/src/dev/canvas.js");
    const song = await resolveProject(projectPath);
    const post = (action:string,generation:unknown,body:object) => fetch(origin + "/api/canvas/" + action, {
      method:"POST", headers:{...headers,"Content-Type":"application/json"},
      body:JSON.stringify({session:canvas.session,generation,...body}),
    });
    for(const patch of [{shimmer:2},{n3:8},{chords:3},{a1:6},{hidden:1}]) {
      const bad = await post("preview",first.generation,{values:{...canvas.initial,...patch}});
      assert.equal((await bad.json()).error.code,"INVALID_CANVAS");
    }
    const passage = {startFrame:125217,endFrame:500870,sampleRate:48000};
    const ack = async (id:string) => (await (await fetch(origin+"/api/canvas/ack?session="+id,{headers})).json()).received;
    const ids:string[]=[], hashes:unknown[]=[];
    const pcm = new Set<string>();
    const branches = [
      {...canvas.initial, color:75,motion:100,chords:2},
      {...canvas.initial, color:0,motion:0,chords:0,pulse:0,shimmer:1,n1:4,a2:0},
    ];
    let generation=first.generation;
    for(const values of branches) {
      assert.equal((await post("preview",generation,{values})).status,200);
      const next = await devState(origin,headers);
      assert.notEqual(next.projectHash,first.projectHash);
      assert.equal((await post("keep",generation,{action:"capture"})).status,409);
      generation=next.generation;
      assert.equal((await post("keep",generation,{action:"capture",passage:{...passage,endFrame:1}})).status,400);
      const captured=await post("keep",generation,{action:"capture",passage,values:canvas.initial});
      assert.equal(captured.status,200);
      const result = await captured.json();
      assert.equal(result.canvas.session,canvas.session);
      assert.equal(result.canvas.phase,"draft");
      assert.deepEqual(result.canvas.kept,values);
      assert.deepEqual(result.canvas.variations.map((v:{values:unknown})=>v.values),branches.slice(0,ids.length+1));
      const id=result.canvas.variations.at(-1).receipt;
      const feedback = await canvasFeedback(projectPath,undefined,undefined,undefined,true);
      assert("receipt" in feedback && feedback.session===id);
      assert.equal(feedback.status,"finished");
      assert.deepEqual(feedback.receipt.kept,values);
      assert.deepEqual(feedback.receipt.variation,{canvas:canvas.session,number:ids.length+1,...(ids.length&&{previous:ids.at(-1)})});
      assert.deepEqual((feedback.receipt.passages as Record<string,unknown>).feel,passage);
      assert.equal(await ack(id),false);
      await canvasFeedback(projectPath,id,undefined,undefined,true,true);
      assert.equal(await ack(id),true);
      ids.push(id);
      hashes.push(next.projectHash);
      const replay = resolveCanvas(song, feedback.receipt.kept as typeof values).project;
      assert.equal((await prepareProject(replay)).prepared.projectHash,next.projectHash);
      const wav = await render(replay,"master",{quality:"preview",intent:"preview",sampleRate:48000,tail:"truncate"});
      assert.equal((await readFile(wav.path)).subarray(0,4).toString(),"RIFF");
      assert.equal(wav.measurements.clipping.samples,0);
      assert((wav.measurements.peak.sample.value?.value??-100)>-50);
      pcm.add(wav.nativePcmHash);
    }
    assert.equal(pcm.size,2);
    const originalSave=await canvasFeedback(projectPath,ids[0]);
    assert("receipt" in originalSave);
    assert.deepEqual(originalSave.receipt.kept,branches[0]);
    assert.equal((await post("preview",generation,{values:canvas.initial})).status,200);
    assert.equal((await devState(origin,headers)).projectHash,first.projectHash);
    // A replacement may remove every prior control and keep the same music.
    // History must play the exact saved audio without evaluating obsolete keys.
    const replacement=source.replace("export const auditionCanvas:", "const auditionCanvas:");
    assert.notEqual(source,replacement);
    await writeFile(projectPath,replacement);
    const pending=await waitForState(origin,headers,s=>s.incoming!==undefined,"hold older controls");
    assert.equal((await post("take",pending.generation,{action:"open"})).status,200);
    const focused=await devState(origin,headers);
    assert.equal(focused.canvas,undefined);
    assert.equal(focused.projectHash,first.projectHash);
    const archived=focused.canvasHistory as import("../packages/sdk/src/canvas.js").CanvasHistoryItem[];
    assert.deepEqual(archived.map(item=>item.variation),[2,1]);
    assert.equal(JSON.stringify(archived).includes(root),false);
    assert.equal((await post("take",focused.generation,{action:"history",id:"missing"})).status,409);
    const compare=(gen:unknown,id:string)=>post("take",gen,{action:"history",id});
    assert.equal((await compare(focused.generation,archived[1]!.id)).status,200);
    const old=await devState(origin,headers);
    assert.equal(old.projectHash,hashes[0]);
    assert.equal(old.historyId,archived[1]!.id);
    assert.equal(old.comparing,true);
    assert.equal((await compare(focused.generation,archived[0]!.id)).status,409);
    assert.equal((await compare(old.generation,archived[0]!.id)).status,200);
    const second=await devState(origin,headers);
    assert.equal(second.projectHash,hashes[1]);
    assert.equal((await post("take",second.generation,{action:"current"})).status,200);
    const back=await devState(origin,headers);
    assert.equal(back.projectHash,first.projectHash);
    assert.equal(back.historyId,undefined);
    assert.deepEqual(back.canvasHistory,archived);
    assert.equal(await readFile(projectPath,"utf8"),replacement);
    assert.deepEqual(await canvasFeedback(projectPath,ids[0]),originalSave);
  } finally {
    await server.close();
    await rm(root,{recursive:true,force:true});
  }
});
