// Exercise stdout, stderr, status and raw v21 frames without the SDK's error
// normalization. Keep these tests runnable with either standalone executable.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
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
