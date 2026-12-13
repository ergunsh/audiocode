import assert from "node:assert/strict";
import test from "node:test";
import { arrange, audioClip, beats, bus, dB, hz, kick808, master, ms, project, s, section, send, sine, standalone } from "../packages/sdk/src/index.js";
import type { AudioProject } from "../packages/sdk/src/project.js";
import { compileProjectIr } from "../packages/sdk/src/ir.js";
import { compilerProvenance } from "../packages/sdk/src/compiler-provenance.js";
import { partKey, projectParts } from "../packages/sdk/src/dev/parts.js";

function view(project: AudioProject) {
  const artifact = compileProjectIr(project);
  return projectParts(artifact.ir, compilerProvenance(artifact)!);
}
const key = partKey;
const pattern = (id: string) => s(kick808().id("shared-instrument")).pattern("x ~").id(id);

test("parts follow leaf buses, keep shared instruments separate, and expose repeated source IDs once", () => {
  const a = pattern("loop-a"), b = pattern("loop-b"), reply = pattern("reply");
  const song = arrange(section("long-section", {length: beats(64), layers: [a, b, reply]}).repeat(2));
  const loop = bus({id: "piano-loop", input: [a, b]});
  const replies = bus({id: "piano-replies", input: reply});
  const result = view(project({arrangement: song, master: master({input: bus({id: "output", input: [loop, replies]})})}));
  assert.deepEqual(result.lanes.map(row => row.key), [key("bus", "piano-loop"), key("bus", "piano-replies")]);
  assert.deepEqual(result.lanes[0]!.sources, [key("pattern", "loop-a"), key("pattern", "loop-b")]);
  assert.deepEqual(result.lanes[1]!.sources, [key("pattern", "reply")]);
  assert.equal(result.nodes.filter(node => node.kind === "pattern").length, 3);
  assert.ok(result.nodes.filter(node => node.kind === "pattern").every(node => node.instrumentId === "shared-instrument"));
  assert.ok(!result.lanes.some(row => row.key === key("bus", "output")), "aggregate is not a duplicate part");
});

test("nested shared returns appear once with exact pre/post feeds and ordinary parts remain flat", () => {
  const a = pattern("a"), b = pattern("b");
  const song = arrange(section("section", {length: beats(4), layers: [a, b]}));
  const left = bus({id: "left", input: a}), right = bus({id: "right", input: b});
  const pre = send({id: "left-send", source: left, level: dB(-6), preFader: true, chain: []});
  const post = send({id: "right-send", source: right, level: dB(-9), chain: []});
  const room = bus({id: "shared-room", input: [pre, post]});
  const nested = bus({id: "actual-group", input: [left, right]});
  const result = view(project({arrangement: song, master: master({input: bus({id: "output", input: [nested, room]})})}));
  assert.deepEqual(result.lanes.map(row => [row.role, row.key]), [
    ["part", key("bus", "left")], ["part", key("bus", "right")], ["return", key("bus", "shared-room")],
  ]);
  assert.deepEqual(result.lanes[2]!.sources, [key("pattern", "a"), key("pattern", "b")]);
  assert.deepEqual(result.edges.filter(edge => edge.role === "send"), [
    {from: key("bus", "left"), to: key("bus", "left-send"), role: "send", preFader: true},
    {from: key("bus", "right"), to: key("bus", "right-send"), role: "send", preFader: false},
  ]);
});

test("mixed aggregates retain direct contributions alongside child parts and clips", () => {
  const a = pattern("direct"), b = pattern("child-pattern");
  const clip = audioClip(sine(hz(220)).freeze({duration: ms(20)}), {duration: beats(1)}).id("real-clip");
  const song = arrange(section("section", {length: beats(4), layers: [a, b, clip]}));
  const child = bus({id: "child", input: b});
  const result = view(project({arrangement: song, master: master({input: bus({id: "mixed", input: [a, child, clip]})})}));
  assert.deepEqual(result.lanes.map(row => row.key), [key("bus", "child"), key("clip", "real-clip"), key("pattern", "direct")]);
  assert.equal(result.lanes.find(row => row.key === key("clip", "real-clip"))!.noteData, "unavailable");
});

test("arrangement-wide inputs expand effective sources and never show a replaced base layer", () => {
  const base = pattern("base"), fill = pattern("fill");
  const verse = section("verse", {length: beats(16), layers: [base]});
  const song = arrange(verse.repeat(1, {variations: [value => value.withLayer(fill).withoutLayer("base")]}));
  const result = view(project({arrangement: song, master: master({input: bus({id: "main", input: song})})}));
  assert.deepEqual(result.lanes.map(row => row.key), [key("pattern", "fill")]);
  assert.ok(!result.nodes.some(node => node.id === "base"));
});

test("standalone anonymous audio and patterns remain actual source lanes", () => {
  const signal = view(standalone(sine(hz(220)), {duration: ms(20)}));
  assert.deepEqual(signal.lanes.map(row => row.key), [key("graph", "main")]);
  assert.equal(signal.lanes[0]!.noteData, "unavailable");
  assert.ok(signal.nodes.find(node => node.kind === "graph")!.rootId);
  const notes = view(standalone([pattern("a"), pattern("b").cycle(beats(3)).id("b")]));
  assert.deepEqual(notes.lanes.map(row => row.key), [key("pattern", "a"), key("pattern", "b")]);
});

test("detector-only ghost sources are retained as dependencies, not invented audible parts", () => {
  const audible = pattern("audible"), detector = pattern("ghost");
  const song = arrange(section("section", {length: beats(4), layers: [audible]}));
  const ducked = bus({id: "ducked", input: audible}).duck(detector, {amount: dB(-6), attack: ms(1), release: ms(20)});
  const result = view(project({arrangement: song, master: master({input: ducked})}));
  assert.deepEqual(result.lanes.map(row => row.key), [key("bus", "ducked")]);
  const ghost = result.nodes.find(node => node.id === "ghost")!;
  assert.ok(ghost);
  assert.equal(ghost.audiblePath, false);
  assert.equal(ghost.directToMaster, false);
  assert.ok(result.edges.some(edge => edge.from === ghost.key && edge.role === "detector"));
});

test("projection refuses mismatched provenance rather than guessing identity from ID spelling", () => {
  const artifact = compileProjectIr(standalone(pattern("a")));
  assert.throws(() => projectParts(artifact.ir, {...compilerProvenance(artifact)!, projectHash: "another"}), {code: "STALE_COMPANION_QUERY"});
  assert.throws(() => projectParts(artifact.ir, {...compilerProvenance(artifact)!, identities: []}), {code: "INVALID_COMPANION_METADATA"});
});
