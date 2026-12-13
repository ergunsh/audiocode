import assert from "node:assert/strict";
import test from "node:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWorkspaceServer } from "../packages/sdk/src/dev/workspace-server.js";
import { queryMetadata } from "../packages/sdk/src/dev/metadata.js";
import { MetadataReader } from "../packages/sdk/src/dev/metadata-reader.js";
import { nativeEnginePath, prepareProject } from "../packages/sdk/src/runtime.js";
import { hz, ms, sine, standalone } from "../packages/sdk/src/index.js";

test("workspace metadata binds parts, native spans and notes to the selected revision without opening audio", async () => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-metadata-http-"));
  const sdk = new URL("../packages/sdk/src/index.js", import.meta.url).href;
  const source = `import {arrange,beats,bus,kick808,master,project,s,section} from ${JSON.stringify(sdk)};
    const part=s(kick808()).pattern('x ~').id('pulse');
    const song=arrange(section('long-section',{length:beats(64),layers:[part]}));
    export default project({arrangement:song,master:master({input:bus({id:'part',input:part})})});`;
  await writeFile(join(root, "a.ts"), source); await writeFile(join(root, "b.ts"), `import {sine,hz,standalone,ms} from ${JSON.stringify(sdk)}; export default standalone(sine(hz(220)),{duration:ms(200)});`);
  const server = await startWorkspaceServer({path: root, open: false});
  try {
    const auth = await fetch(server.url + "/api/bootstrap", {method: "POST", headers: {Origin: server.url, "Content-Type": "application/json"}, body: JSON.stringify({capability: new URL(server.browserUrl).hash.slice(11)})});
    const headers = {Origin: server.url, Cookie: auth.headers.get("set-cookie")!.split(";")[0]!, "Content-Type": "application/json"};
    const call = async (path: string, body?: unknown): Promise<{status: number} & Record<string, any>> => {
      const response = await fetch(server.url + path, {headers, ...(body === undefined ? {} : {method: "POST", body: JSON.stringify(body)})});
      return {status: response.status, ...await response.json() as Record<string, any>};
    };
    const listener = "metadata_listener_0123456789";
    const catalog = (await call(`/api/workspace?listener=${listener}`)).workspace;
    await call("/api/workspace/select", {listener, project: catalog.entries[0].id, intent: 1});
    let selected: any;
    for (let attempt = 0; attempt < 200; attempt++) {
      selected = (await call(`/api/workspace?listener=${listener}`)).workspace;
      if (selected.status === "ready") break;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(selected.status, "ready", JSON.stringify(selected));
    const base = selected.basePath;
    const before = (await call(base + "/api/state")).state;
    const parts = await call(base + "/api/metadata/parts", {revision: before.revision, query: {}});
    assert.equal(parts.status, 200, JSON.stringify(parts));
    assert.equal(parts.projectHash, before.projectHash);
    assert.equal(parts.revision, before.revision);
    assert.equal(parts.data.parts.lanes.length, 1);
    assert.deepEqual(parts.data.parts.lanes[0].sources, ['["pattern","pulse"]']);
    const viewport = {startFrame: 0, endFrame: 48_000 * 60, offset: 0, limit: 100};
    const timeline = await call(base + "/api/metadata/timeline", {revision: before.revision, query: viewport});
    assert.equal(timeline.status, 200, JSON.stringify(timeline));
    const section = timeline.data.spans.find((span: any) => span.kind === "section");
    assert.equal(section.id, "long-section");
    assert.equal(section.endFrame, 48_000 * 32);
    const notes = await call(base + "/api/metadata/notes", {revision: before.revision, query: {...viewport, sourceId: "pulse"}});
    assert.equal(notes.status, 200, JSON.stringify(notes));
    assert.equal(notes.data.notes[0].onsetFrame, 0);
    const batch = await call(base + "/api/metadata/notes", {revision: before.revision, query: {...viewport, sourceIds: ["pulse"]}});
    assert.equal(batch.status, 200, JSON.stringify(batch));
    assert.deepEqual(batch.data.sourceIds, ["pulse"]);
    assert.equal(batch.data.sourceId, undefined);
    assert.deepEqual(batch.data.notes, notes.data.notes);
    assert(batch.data.notes.every((note: any) => note.sourceId === "pulse"));
    const duplicate = await call(base + "/api/metadata/notes", {revision: before.revision, query: {...viewport, sourceIds: ["pulse", "pulse"]}});
    assert.equal(duplicate.error.code, "INVALID_COMPANION_QUERY");
    const grid = await call(base + "/api/metadata/grid", {revision: before.revision, query: {startFrame: 48_001, endFrame: 192_000}});
    assert.equal(grid.status, 200, JSON.stringify(grid));
    assert.deepEqual(grid.data.bars.map((bar: any) => [bar.bar, bar.startFrame, bar.endFrame]), [[0, 0, 96_000], [1, 96_000, 192_000]]);
    assert.deepEqual(grid.data.bars[0].beats.map((beat: any) => beat.frame), [0, 24_000, 48_000, 72_000]);
    assert.equal((await call(base + "/api/metadata/grid", {revision: "gone", query: {startFrame: 0, endFrame: 1}})).status, 409);
    assert.equal((await call(base + "/api/metadata/grid", {revision: before.revision, query: {startFrame: 0, endFrame: 1, irPath: "/arbitrary/path"}})).error.code, "INVALID_COMPANION_QUERY");
    const after = (await call(base + "/api/state")).state;
    assert.equal(after.resourceUsage.playbackClients, 0);
    assert.equal(after.resourceUsage.activeRenders, 0);
    assert.equal(after.projectHash, before.projectHash);
    assert.equal((await call(base + "/api/metadata/parts", {revision: "gone", query: {}})).status, 409);
    const forged = await call(base + "/api/metadata/notes", {revision: before.revision, query: {...viewport, sourceId: "pulse", irPath: "/arbitrary/path"}});
    assert.equal(forged.error.code, "INVALID_COMPANION_QUERY");
    const absent = await call(base + "/api/metadata/notes", {revision: before.revision, query: {...viewport, sourceId: "absent"}});
    assert.equal(absent.error.code, "NOTE_DATA_UNAVAILABLE");
    const [reading, playing] = await Promise.all([
      call(base + "/api/metadata/parts", {revision: before.revision, query: {}}),
      call(base + "/api/excerpts", {revision: before.revision, transportEpoch: 1, startSeconds: 0, playbackMode: "interactive", playbackProfile: "interactive-audition-v3"}),
    ]);
    assert.equal(reading.status, 200);
    assert.equal(playing.status, 200, JSON.stringify(playing));
    const audio = await fetch(server.url + base + playing.excerpt.url, {headers});
    assert.equal(audio.status, 200);
    assert.ok(Buffer.from(await audio.arrayBuffer()).subarray(44).some(byte => byte !== 0));
    await call("/api/workspace/select", {listener, project: catalog.entries[1].id, intent: 2});
    assert.equal((await call(base + "/api/metadata/parts", {revision: before.revision, query: {}})).status, 409);
    for(let attempt=0;attempt<200;attempt++) { selected=(await call(`/api/workspace?listener=${listener}`)).workspace;if(selected.status==="ready")break;await new Promise(resolve=>setTimeout(resolve,20)); }
    assert.equal(selected.status,"ready");
    const graphState=(await call(selected.basePath+"/api/state")).state;
    const waveQuery={kind:"graph",sourceId:"main",startFrame:0,endFrame:9600,bins:64};
    const wave=await call(selected.basePath+"/api/metadata/waveform",{revision:graphState.revision,query:waveQuery});
    assert.equal(wave.status,200,JSON.stringify(wave));assert.equal(wave.projectHash,graphState.projectHash);
    assert.equal(wave.data.signal,"authored-source-pre-routing-v1");assert.equal(wave.data.channels.length,2);assert.equal(wave.data.channels[0].length,64);
    assert(wave.data.channels[0].some((bin:number[])=>bin[0]!<-.9&&bin[1]!>.9));
    assert.equal((await call(selected.basePath+"/api/metadata/waveform",{revision:"gone",query:waveQuery})).status,409);
    assert.equal((await call(selected.basePath+"/api/metadata/waveform",{revision:graphState.revision,query:{...waveQuery,artifactRoot:"/forged"}})).error.code,"INVALID_COMPANION_QUERY");
    const afterWave=(await call(selected.basePath+"/api/state")).state;assert.equal(afterWave.resourceUsage.playbackClients,0);assert.equal(afterWave.projectHash,graphState.projectHash);

  } finally { await server.close(); await rm(root, {recursive: true, force: true}); }
});

test("metadata worker rejects altered provenance and pre-aborted requests", async () => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-metadata-identity-"));
  try {
    const result = await prepareProject(standalone(sine(hz(220)), {duration: ms(20), executionContext: {projectRoot: root}}));
    const value = JSON.parse(await readFile(result.provenancePath, "utf8"));
    value.identities = [];
    await writeFile(result.provenancePath, JSON.stringify(value));
    await assert.rejects(queryMetadata("parts", result.prepared, result.provenancePath, 48000, {}, new AbortController().signal), {code: "STALE_COMPANION_QUERY"});
    const controller = new AbortController(); controller.abort();
    await assert.rejects(queryMetadata("parts", result.prepared, result.provenancePath, 48000, {}, controller.signal), {code: "CANCELLED"});
  } finally { await rm(root, {recursive: true, force: true}); }
});

test("viewport bursts reuse one validated native snapshot and retire it on idle or IR replacement", async () => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-viewport-reader-"));
  const previous = process.env.AUDIOCODE_ENGINE;
  const reader = new MetadataReader();
  try {
    const make = (frequency: number) => prepareProject(standalone(sine(hz(frequency)), {
      duration: ms(2000), executionContext: {projectRoot: root},
    }));
    const first = await make(220);
    const second = await make(330);
    const viewport = {startFrame: 0, endFrame: 96000};
    const direct = await queryMetadata("grid", first.prepared, first.provenancePath, 48000, viewport, new AbortController().signal);
    // Count launches while delegating every byte to the real engine.
    const worker = join(root, "counting-engine");
    const quoted = nativeEnginePath().replaceAll("'", "'\\''");
    await writeFile(worker, `#!/bin/sh\nprintf . >> "$0.starts"\nexec '${quoted}' "$@"\n`, {mode: 0o700});
    process.env.AUDIOCODE_ENGINE = worker;
    const read = (signal = new AbortController().signal) =>
      queryMetadata("grid", first.prepared, first.provenancePath, 48000, viewport, signal, reader);
    const opening = read();
    reader.close();
    await assert.rejects(opening, {code: "CANCELLED"});
    assert.deepEqual(await read(), direct);
    assert.deepEqual(await read(), direct);
    assert.equal(await readFile(worker + ".starts", "utf8"), ".");
    await new Promise(resolve => setTimeout(resolve, 1150));
    assert.deepEqual(await read(), direct);
    assert.equal(await readFile(worker + ".starts", "utf8"), "..");
    await writeFile(first.prepared.irPath, await readFile(second.prepared.irPath));
    await assert.rejects(read(), {code: "STALE_COMPANION_QUERY"});
    assert.equal(await readFile(worker + ".starts", "utf8"), "...");
    await assert.rejects(read(AbortSignal.abort()), {code: "CANCELLED"});
    await assert.rejects(reader.read(first.prepared, " ".repeat(16385), new AbortController().signal), {code: "RESOURCE_LIMIT"});
  } finally {
    reader.close();
    if (previous === undefined) delete process.env.AUDIOCODE_ENGINE;
    else process.env.AUDIOCODE_ENGINE = previous;
    await rm(root, {recursive: true, force: true});
  }
});

test("metadata timeout stays bounded and reports a structured error without command paths", async () => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-metadata-timeout-"));
  const previous = process.env.AUDIOCODE_ENGINE;
  try {
    const result = await prepareProject(standalone(sine(hz(220)), {duration: ms(20), executionContext: {projectRoot: root}}));
    const worker = join(root, "waiting-worker");
    await writeFile(worker, `#!${process.execPath}\nsetTimeout(() => {}, 30000);\n`);
    await chmod(worker, 0o700);
    process.env.AUDIOCODE_ENGINE = worker;
    const reader = new MetadataReader();
    const read = (owner?: MetadataReader, signal = new AbortController().signal) =>
      queryMetadata("grid", result.prepared, result.provenancePath, 48000,
        {startFrame: 0, endFrame: 960}, signal, owner);
    try {
      const controller = new AbortController();
      const pending = read(reader, controller.signal);
      await assert.rejects(read(reader), {code: "RESOURCE_LIMIT"});
      controller.abort();
      await assert.rejects(pending, {code: "CANCELLED"});
      await Promise.all([undefined, reader].map(owner => assert.rejects(read(owner),
        {code: "COMPANION_QUERY_TIMEOUT", message: "metadata worker exceeded its 5-second deadline"})));
    } finally { reader.close(); }
  } finally {
    if (previous === undefined) delete process.env.AUDIOCODE_ENGINE;
    else process.env.AUDIOCODE_ENGINE = previous;
    await rm(root, {recursive: true, force: true});
  }
});
