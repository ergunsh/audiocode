// Exercise stdout, stderr, status and raw v21 frames without the SDK's error
// normalization. Keep these tests runnable with either standalone executable.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, globSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { canonicalStringify, semanticHash } from "../packages/sdk/src/canonical.js";
import { resolveNativeEngine } from "../packages/sdk/src/native-engine.js";

const tone = resolve("engine/tests/fixtures/tone-project.ir.json");
const protocol = "native-dev-session-v21";
const options = { range:"all", quality:"preview", intent:"preview", seed:0, sampleRate:48000, encoding:"wav-f32", tail:"auto" };

function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "audiocode-protocol-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const file = join(root, "options.json");
  writeFileSync(file, JSON.stringify(options));
  const command = ["--ir",tone,"--target","master","--project-root",root,"--artifact-root",root,"--options",file];
  const session = ["dev-session",...command,"--playback-mode","interactive","--playback-profile","interactive-audition-v3"];
  return {root, file, command, session};
}

function run(args: string[], input: Buffer = Buffer.alloc(0)) {
  const p = spawnSync(resolveNativeEngine(), args, {input, timeout:30000, maxBuffer:4 << 20});
  if (p.error) throw p.error;
  assert.equal(p.signal, null, p.stderr.toString());
  return p;
}

function oneLine(bytes: Buffer) {
  const text = bytes.toString("utf8");
  assert.match(text, /^[^\n]+\n$/);
  return JSON.parse(text);
}

function frame(type: string, requestId: string, fields: Record<string,unknown> = {}) {
  const bytes = Buffer.from(JSON.stringify({protocol,type,requestId,...fields}));
  const packet = Buffer.alloc(8 + bytes.length);
  packet.writeUInt32BE(bytes.length);
  bytes.copy(packet, 4);
  return packet;
}

function read(bytes: Buffer) {
  let at = 0;
  function chunk() {
    const n = bytes.readUInt32BE(at);
    at += 4 + n;
    assert(at <= bytes.length, "truncated response");
    return bytes.subarray(at - n, at);
  }
  const headers = [];
  while (at < bytes.length) {
    const h = JSON.parse(chunk().toString());
    assert.equal(h.protocol, protocol);
    const payload = chunk();
    assert.equal(payload.length, h.type === "audio-ready" ? h.frames * 8 + 44 : 0);
    headers.push(h);
  }
  return headers;
}

test("single commands have one JSON result and distinguish malformed options from invalid settings", t => {
  const {root, file, command} = workspace(t);
  const check = (args: string[], expected: string) => {
    const p = run(args);
    assert.equal(p.status, 1);
    assert.equal(p.stderr.length, 0);
    const out = oneLine(p.stdout);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, expected);
    assert.equal(typeof out.error.message, "string");
  };
  check(["unknown"], "INVALID_COMMAND");
  check(["build"], "INVALID_COMMAND");
  check(["build","--ir",join(root,"absent")], "IO_ERROR");
  check(["render","--ir",join(root,"absent")], "INVALID_COMMAND");
  check(["import","--source",tone,"--as","tone","--project-root",".","--artifact-root",root], "INVALID_CAPABILITY_ROOT");
  const good = run(["build","--ir",tone]);
  assert.equal(good.status, 0);
  assert.equal(oneLine(good.stdout).ok, true);
  for (const [changes, code] of [
    [{range:undefined}, "INVALID_IR"], [{extra:true}, "INVALID_IR"], [{seed:0.5}, "INVALID_IR"],
    [{sampleRate:"48000"}, "INVALID_IR"], [{sampleRate:123}, "INVALID_RENDER_OPTIONS"],
    [{quality:"draft"}, "INVALID_RENDER_OPTIONS"], [{tail:null}, "INVALID_RENDER_OPTIONS"],
    [{range:null}, "INVALID_TIME_RANGE"],
  ] as const) {
    writeFileSync(file, JSON.stringify({...options, ...changes}));
    for (const method of ["estimate","dev-prepare"]) check([method,...command], code);
  }
});

test("persistent metadata returns a final error page for an incomplete line or missing snapshot", t => {
  const {root} = workspace(t);
  for (const [path, data, code] of [
    [join(root,"absent"), "", "IO_ERROR"],
    [tone, "{}", "RESOURCE_LIMIT"], [tone, " ".repeat(16385), "RESOURCE_LIMIT"],
    [tone, "{}\n", "INVALID_IR"],
  ] as const) {
    const out = run(["companion-metadata","--ir",path], Buffer.from(data));
    assert.equal(out.status, 0);
    assert.equal(out.stderr.length, 0);
    assert.equal(oneLine(out.stdout).error.code, code);
  }
});

test("session startup failures preserve binary stdout and deliver one structured stderr diagnostic", t => {
  const {session} = workspace(t);
  for (const [flag, value, code] of [
    ["--playback-mode","exact","INVALID_PLAYBACK_MODE"], ["--playback-profile","retired","INVALID_PLAYBACK_PROFILE"],
    ["--resource-budget-bytes","0","INVALID_COMMAND"], ["--resource-budget-bytes","2147483648","INVALID_COMMAND"],
    ["--resource-budget-bytes","1048576","RESOURCE_LIMIT"],
  ] as const) {
    const out = run([...session,flag,value]);
    assert.equal(out.status, 1);
    assert.equal(out.stdout.length, 0);
    const {error} = oneLine(out.stderr);
    assert.equal(error.code, code);
    if (code === "RESOURCE_LIMIT") {
      assert.equal(error.details.reason, "session-state-limit");
      assert.equal(error.details.limitBytes, Number(value));
      assert(error.details.requestedBytes > Number(value));
    }
  }
});

test("bad session headers terminate the stream without injecting text into binary output", t => {
  const {session} = workspace(t);
  const oversized = Buffer.alloc(4);
  oversized.writeUInt32BE(65537);
  const payload = frame("close","end");
  payload.writeUInt32BE(4, payload.length - 4);
  for (const [bytes, code] of [
    [Buffer.alloc(2),"IO_ERROR"], [oversized,"RESOURCE_LIMIT"], [payload,"INVALID_SESSION_FRAME"],
    [frame("advance","bad",{startFrame:0}),"INVALID_SESSION_FRAME"],
    [frame("seek","bad",{targetFrame:0,unknown:true}),"INVALID_SESSION_FRAME"],
    [frame("unknown","bad"),"INVALID_SESSION_FRAME"],
  ] as const) {
    const out = run(session, bytes);
    assert.equal(out.status, 1);
    assert.deepEqual(read(out.stdout).map(h => h.type), ["opened"]);
    assert.equal(oneLine(out.stderr).error.code, code);
  }
});

test("queued cancellation acknowledges the cursor before retrying the same packet", t => {
  const {session} = workspace(t);
  const advance = (id: string) => frame("advance",id,{startFrame:0,endFrame:3600});
  const out = run(session, Buffer.concat([
    advance("original"), frame("cancel","stop",{targetRequestId:"original"}),
    advance("retry"), frame("close","end"),
  ]));
  assert.equal(out.status, 0, out.stderr.toString());
  const headers = read(out.stdout);
  assert.equal(headers[0].type, "opened");
  assert.deepEqual(headers.slice(1).map(h => h.requestId), ["original","stop","retry","end"]);
  const [, original, stop, retry, end] = headers;
  assert.equal(stop.type, "cancelled");
  assert.equal(stop.targetRequestId, "original");
  if (original.type === "audio-ready") {
    // The operation can finish before the reader sees cancellation.
    assert.equal(stop.cursorFrame, 3600);
    assert.equal(retry.error.code, "SESSION_DISCONTINUITY");
  } else {
    assert.equal(original.error.code, "CANCELLED");
    assert.equal(stop.cursorFrame, 0);
    assert.equal(retry.type, "audio-ready");
    assert.equal(retry.frames, 3600);
  }
  assert.equal(end.type, "closed");
  assert.equal(end.cursorFrame, 3600);
});

test("render publication refuses a linked cache namespace", t => {
  const {root, command} = workspace(t);
  const external = join(root, "unrelated");
  mkdirSync(external);
  symlinkSync(external, join(root, "cache"), "dir");
  const p = run(["render", ...command]);
  assert.equal(p.status, 1);
  assert.equal(oneLine(p.stdout).error.code, "CACHE_CORRUPT");
  assert.deepEqual(readdirSync(external), []);
});

test("only the same digest's writer can clean an interrupted cache publication", t => {
  const {root, command} = workspace(t);
  const render = () => {
    const p = run(["render", ...command]);
    assert.equal(p.status, 0, p.stdout.toString());
    return oneLine(p.stdout);
  };
  const initial = render();
  const id = initial.renderHash.slice("sha256:".length);
  const [dir] = globSync(join(root, "cache", "schema-*", "profile-*", "renders", id));
  assert(dir);
  const parent = dirname(dir);
  const marker = join(parent, "." + id + ".tmp-interrupted");
  const other = join(parent, "." + "a".repeat(64) + ".tmp-unrelated");
  mkdirSync(marker);
  writeFileSync(join(marker, "partial"), "unfinished");
  mkdirSync(other);
  writeFileSync(join(other, "keep"), "in use");
  symlinkSync(other, join(parent, "." + id + ".tmp-link"), "dir");
  assert.equal(run(["estimate", ...command]).status, 0);
  assert(existsSync(marker), "estimates must not clean the cache");
  assert(render().cached);
  assert(!existsSync(marker));
  assert(!readdirSync(parent).includes("." + id + ".tmp-link"));
  assert.equal(readFileSync(join(other, "keep"), "utf8"), "in use");

  // A stale WAV is not part of this schema, even when the expected files
  // are intact. An extra entry or a linked payload must cause a real miss.
  const key = "render:" + initial.renderHash;
  for (const corrupt of [
    () => writeFileSync(join(dir, "audio.wav"), "unexpected"),
    () => writeFileSync(join(dir, "manifest.json"), "{}"),
    () => {
      const pcm = join(dir, "native.pcm");
      const copy = join(root, "copy.pcm");
      renameSync(pcm, copy);
      symlinkSync(copy, pcm);
    },
  ]) {
    corrupt();
    const repaired = render();
    assert.equal(repaired.cached, false);
    assert.equal(repaired.nativePcmHash, initial.nativePcmHash);
    assert.equal(repaired.encodedFileHash, initial.encodedFileHash);
    const warning = repaired.diagnostics.find((d: {code: string}) => d.code === "CACHE_CORRUPT");
    assert.equal(warning.details.cacheKey, key);
    const sidecar = JSON.parse(readFileSync(warning.details.quarantinePath + ".json", "utf8"));
    assert.equal(sidecar.code, "CACHE_CORRUPT");
    assert.equal(sidecar.object, key);
    assert(sidecar.reason && Number.isSafeInteger(sidecar.recordedAtUnixMs));
    assert.deepEqual(readdirSync(dir).sort(), ["manifest.json", "native.pcm"]);
    assert(render().cached);
  }
  assert.equal(readdirSync(join(dirname(parent), "quarantine")).length, 6);
});

test("Companion serializes MIDI as an integer on the command and page stream", t => {
  const {file} = workspace(t);
  const path = resolve("engine/tests/fixtures/section-transition-state-project.ir.json");
  const ir = JSON.parse(readFileSync(path, "utf8"));
  const request = JSON.stringify({version:"companion-notes-v1", sampleRate:48000,
    projectHash: oneLine(run(["build","--ir",path]).stdout).projectHash,
    sourceId:Object.keys(ir.patterns).sort()[0], startFrame:0, endFrame:480000, offset:0, limit:1});
  writeFileSync(file,request);
  const page = run(["companion-notes","--ir",path,"--options",file]);
  const stream = run(["companion-metadata","--ir",path], Buffer.from(request + "\n"));
  assert.deepEqual(oneLine(page.stdout), oneLine(stream.stdout));
  for (const {stdout} of [page, stream]) assert.match(stdout.toString(), /"midi"\s*:\s*57\s*[,}]/);
});

test("a note-on slot reports the moving control it cannot use", t => {
  const {root} = workspace(t);
  const ir = JSON.parse(readFileSync(resolve("engine/tests/fixtures/playable-hat.ir.json"), "utf8"));
  const graph = ir.dspGraphs["instrument-hat"];
  const {nodes} = graph;
  const envelope = Object.keys(nodes).map(id => nodes[id])
    .find(n => n.type === "voice-envelope" && n.parameters.decay.kind === "control-v1");
  const points = [[0, 40], [100, 400]].map(([time,value]) => ({at:{unit:"ms",value:time},value:{unit:"ms",value}}));
  const curve = {type:"curve",unit:"ms",scope:"voice",parameters:{points,interpolation:"linear"}};
  envelope.parameters.decay.control = {...curve, inputs:[], structuralHash:semanticHash({...curve,inputHashes:[]})};
  function update(id: string): string {
    const node = nodes[id];
    const {type, parameters, inputs, randomStreamId} = node;
    const hash = semanticHash({type, parameters, inputHashes: inputs.map(update),
      ...(randomStreamId === undefined ? {} : {randomStreamId})});
    node.structuralHash = hash;
    return hash;
  }
  update(graph.root);
  const path = join(root, "moving-decay.json");
  writeFileSync(path, canonicalStringify(ir));
  const result = run(["build", "--ir", path]);
  assert.equal(result.status, 1);
  const {error} = oneLine(result.stdout);
  assert.equal(error.code, "UNSUPPORTED_ARCHITECTURE_OPTION");
  assert.match(error.message, /curve/);
});
