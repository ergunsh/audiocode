import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { arrange, audioClip, bank, beats, bus, hz, kick808, master, ms, project, s, section, sine, standalone } from "../packages/sdk/src/index.js";
import { compileProjectIr, type CompiledArtifact } from "../packages/sdk/src/ir.js";
import { compilerProvenance, type IdentityKind } from "../packages/sdk/src/compiler-provenance.js";
import { prepareProject } from "../packages/sdk/src/runtime.js";

function origins(artifact: CompiledArtifact, kind: IdentityKind, id: string) {
  const entry = compilerProvenance(artifact)?.identities.find(row => row.kind === kind && row.id === id);
  assert.ok(entry, `${kind}:${id}`);
  return entry.origins;
}

test("compiler provenance records authored IDs even when they look generated", () => {
  const part = s(kick808().id("instrument-generated-looking")).pattern("x ~").id("pattern-generated-looking");
  const song = arrange(section("section-generated-looking", {length: beats(4), layers: [part]})).id("arrangement-generated-looking");
  const artifact = compileProjectIr(project({arrangement: song, master: master({input: bus({id: "main", input: song})})}));
  for (const [kind, id] of [["pattern", "pattern-generated-looking"], ["instrument", "instrument-generated-looking"], ["section", "section-generated-looking"], ["arrangement", "arrangement-generated-looking"], ["bus", "main"]] as const) {
    assert.deepEqual(origins(artifact, kind, id), [{kind: "authored", authoredId: id}]);
  }
  assert.deepEqual(origins(artifact, "master", "master"), [{kind: "implicit"}]);
  assert.equal(compilerProvenance(artifact)?.projectHash, artifact.projectHash);
  assert.ok(Object.isFrozen(compilerProvenance(artifact)?.identities));
  assert.equal(compilerProvenance({...artifact}), undefined, "a copied artifact does not invent provenance");
});

test("explicit default master identity changes only the sidecar, not canonical audio identity", () => {
  const song = arrange(section("part", {length: beats(1), layers: [s(kick808()).pattern("x")]}));
  const output = master({input: bus({id: "main", input: song})});
  assert.throws(() => output.id(null as never), {code: "INVALID_ID"});
  const implicit = compileProjectIr(project({arrangement: song, master: output}));
  const explicit = compileProjectIr(project({arrangement: song, master: output.id("master")}));
  assert.deepEqual(explicit, implicit);
  assert.equal(explicit.canonicalJson, implicit.canonicalJson);
  assert.equal(explicit.projectHash, implicit.projectHash);
  assert.deepEqual(origins(implicit, "master", "master"), [{kind: "implicit"}]);
  assert.deepEqual(origins(explicit, "master", "master"), [{kind: "authored", authoredId: "master"}]);
  assert.ok(!explicit.canonicalJson.includes("compiler-provenance"));
});

test("bank members and effective section replacements retain their authored parent identity", () => {
  const part = s(bank({one: kick808(), two: kick808().id("second")})).pattern("x:one x:two").id("shared-score");
  const fill = s(kick808()).pattern("x x x x").id("fill");
  const verse = section("verse", {length: beats(4), layers: [part]});
  const song = arrange(verse.repeat(2, {variations: [value => value, value => value.withLayer(fill)]}));
  const artifact = compileProjectIr(project({arrangement: song, master: master({input: bus({id: "main", input: song})})}));
  const bankIds = Object.keys(artifact.ir.patterns).filter(id => id !== "fill");
  assert.equal(bankIds.length, 2);
  for (const id of bankIds) assert.deepEqual(origins(artifact, "pattern", id), [{kind: "derived", authoredId: "shared-score"}]);
  const replacement = Object.keys(artifact.ir.sections).find(id => id !== "verse")!;
  assert.deepEqual(origins(artifact, "section", replacement), [{kind: "derived", authoredId: "verse"}]);
  assert.deepEqual(origins(artifact, "arrangement", artifact.ir.roots.arrangement), [{kind: "generated"}]);
});

test("canonical deduplication keeps both authored and generated instrument origins", () => {
  const anonymous = kick808();
  const first = compileProjectIr(standalone(s(anonymous).pattern("x")));
  const instrumentId = Object.keys(first.ir.instruments)[0]!;
  const artifact = compileProjectIr(standalone([
    s(anonymous).pattern("x").id("a"),
    s(anonymous.id(instrumentId)).pattern("x ~").id("b"),
  ]));
  assert.deepEqual(origins(artifact, "instrument", instrumentId), [
    {kind: "authored", authoredId: instrumentId}, {kind: "generated"},
  ]);
  assert.equal(Object.keys(artifact.ir.instruments).length, 1);
});

test("clips and standalone signal aliases retain factual origins without DSP implementation labels", () => {
  const source = sine(hz(220)).id("source");
  const signal = compileProjectIr(standalone(source, {duration: ms(20)}));
  const root = signal.ir.dspGraphs.main!.root;
  assert.deepEqual(origins(signal, "node", root), [{kind: "derived", authoredId: "source"}]);
  assert.deepEqual(origins(signal, "bus", "main"), [{kind: "implicit"}]);
  const a = audioClip(source.freeze({duration: ms(20)}), {duration: beats(1)}).id("clip-authored");
  const b = audioClip(source.freeze({duration: ms(20)}), {start: beats(1), duration: beats(1)});
  const song = arrange(a, b);
  const clips = compileProjectIr(project({arrangement: song, master: master({input: bus({id: "main", input: song})})}));
  assert.deepEqual(origins(clips, "clip", "clip-authored"), [{kind: "authored", authoredId: "clip-authored"}]);
  const anonymous = Object.keys(clips.ir.clips).find(id => id !== "clip-authored")!;
  assert.deepEqual(origins(clips, "clip", anonymous), [{kind: "generated"}]);
});

test("native preparation persists distinct provenance sidecars for the same verified IR", async () => {
  const root = await mkdtemp(join(tmpdir(), "audiocode-provenance-"));
  try {
    const song = arrange(section("part", {length: beats(1), layers: [s(kick808()).pattern("x")]}));
    const output = master({input: bus({id: "main", input: song})});
    const make = (explicit: boolean) => project({arrangement: song, master: explicit ? output.id("master") : output, executionContext: {projectRoot: root}});
    const a = await prepareProject(make(false));
    const b = await prepareProject(make(true));
    assert.equal(a.prepared.projectHash, b.prepared.projectHash);
    assert.equal(a.prepared.irPath, b.prepared.irPath);
    assert.notEqual(a.provenancePath, b.provenancePath);
    assert.deepEqual(a.plan, b.plan);
    const sidecars = await Promise.all([a, b].map(async value => JSON.parse(await readFile(value.provenancePath, "utf8"))));
    assert.equal(sidecars[0].projectHash, a.prepared.projectHash);
    assert.notDeepEqual(sidecars[0], sidecars[1]);
    assert.ok(!(await readFile(a.prepared.irPath, "utf8")).includes("compiler-provenance"));
  } finally { await rm(root, {recursive: true, force: true}); }
});
