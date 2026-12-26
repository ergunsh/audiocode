// Differential release gate. Deliberately invoke the binaries in separate
// artifact trees so one engine can never satisfy a query from the other's cache.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { globSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { scratchDirectory } from '../verification/support/workspace.mjs';
import { verifyErrors, verifyWireRecords } from './verify-blood-errors.mjs';
import { extraProjects, importSource } from './verify-native-projects.mjs';
import { verifyQueries } from './verify-analysis-queries.mjs';
import { livePackets } from './verify-live-packets.mjs';
import { renderReference } from './render-reference.mjs';
import { enginePair, engineSnapshot, sha256, verifyArtifacts } from './engine-pair.mjs';

const { values } = parseArgs({ options: {
  full: { type:'boolean' }, installed: { type:'string' }, record: { type:'string' }, replay: { type:'string' },
} });
const reference = renderReference(values);
const full = values.full || values.record || values.replay;
await using scratch = await scratchDirectory(resolve('.audio/verification/blood-'));
const engines = values.replay ? { blood:engineSnapshot('blood',scratch.path,values.installed) } :
  enginePair(scratch.path,values.installed);
const sides = Object.keys(engines);
const fixturePaths = globSync('engine/tests/fixtures/*.ir.json').sort();
assert(fixturePaths.length > 0);
const instructions = { range: 'all', quality: 'preview', intent: 'preview', sampleRate: 48000,
  encoding: 'wav-f32', seed: 0, tail: 'truncate' };
const profiles = [instructions];
const seconds = value => ({ unit: 'seconds', value });
if (full) profiles.push(
  { ...instructions, sampleRate: 44100, encoding: 'wav-pcm24', seed: 1337, tail: 'auto' },
  { ...instructions, sampleRate: 96000, encoding: 'wav-pcm24', seed: 1337,
    range: { kind: 'time-range', start: seconds(0.00213), end: seconds(0.069241) } },
  { ...instructions, quality: 'final', intent: 'export', encoding: 'wav-pcm24', seed: 722, tail: 'auto' },
  { ...instructions, quality: 'final', intent: 'analysis', seed: 20 },
  // Exercise decay after an upstream effect ends. Analysis intentionally
  // uses whole buffers instead of the native preview's checkpoint racks.
  { ...instructions, quality: 'final', intent: 'analysis', seed: 20, tail: 'auto' },
);
function invoke(side, args, input) {
  const r = spawnSync(engines[side].bin, args, { input, encoding: 'utf8', maxBuffer: 16 << 20, timeout: 90000,
    env: { ...process.env, AUDIOCODE_RENDER_CACHE_MIB: '512', AUDIOCODE_EXECUTION_AUDIT: '0' } });
  if (r.error) throw r.error;
  assert.equal(r.signal, null, side + ' interrupted: ' + r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(r.status, out.error ? 1 : 0, r.stderr);
  return out;
}
function readCached(root, type, hash, file) {
  assert.match(hash, /^sha256:[0-9a-f]{64}$/);
  const paths = globSync('cache/*/*/' + type + '/' + hash.slice(7) + '/' + file, { cwd: root });
  assert.equal(paths.length, 1, type + ' ' + hash);
  return readFileSync(join(root, paths[0]));
}
function verifyTap(root, tap) {
  const read = file => readCached(root, 'analysis-taps', tap.tapHash, file);
  const bytes = read('report.json');
  assert.equal(sha256(bytes), tap.reportHash);
  assert.equal(sha256(tap.measurementsJson), tap.measurementsHash);
  const { engineProfileHash, renderHash, tapHash, measurementsHash, measurementsJson, ...report } = JSON.parse(bytes);
  assert.equal(tapHash, tap.tapHash);
  assert.equal(measurementsHash, tap.measurementsHash);
  assert.equal(measurementsJson, tap.measurementsJson);
  assert.deepEqual(tap.address, report.address);
  assert.equal(sha256(read('contributor-spectrum.f64le')), report.contributorSpectrum.payloadHash);
  assert.equal(sha256(read('phase-spectrum.f64le')), report.phaseSpectrum.payloadHash);
  return { ...report, measurements: JSON.parse(measurementsJson) };
}
function audio(side, root, result) {
  const { engineProfile, renderHash, analysisTaps, ...manifest } = verifyArtifacts(result, side);
  assert.equal(result.cached, false);
  assert.equal(result.executionAudit, undefined);
  assert.equal(result.nativePcmHash, sha256(readCached(root, 'renders', renderHash, 'native.pcm')));
  assert.equal(analysisTaps.length, result.analysisTaps.length);
  const taps = result.analysisTaps.map((tap, i) => {
    assert.equal(tap.tapHash, analysisTaps[i].tapHash);
    return verifyTap(root, tap);
  });
  return { manifest, taps, diagnostics: result.diagnostics };
}

// These are direct editor requests. Keep the PCM hash and
// every waveform extremum. Only the identity embeds the backend profile.
function companionPages(name, ir, path, projectHash) {
  const sources = Object.keys(ir.patterns).sort().slice(0, 64);
  const clip = Object.keys(ir.clips).sort()[0];
  const pages = { grid: {}, timeline: { offset: 0, limit: 2048 } };
  if (sources.length) pages.notes = { offset: 0, limit: 2048, sourceIds: sources };
  if (!Object.keys(ir.assets).length) {
    if (clip) pages.waveform = { kind: 'clip', sourceId: clip, bins: 64 };
    else if (['signal', 'buffer', 'materialization'].includes(ir.standalone.sourceKind)) {
      pages.waveform = { kind: 'graph', sourceId: 'main', bins: 64 };
    }
  }
  for (const [type, extra] of Object.entries(pages)) {
    const command = 'companion-' + type;
    const args = [command, '--ir', path, '--options', '-'];
    const page = JSON.stringify({ version: command + '-v1', projectHash, sampleRate: 44100,
      startFrame: 322, endFrame: 264600, ...extra });
    reference.verify(name + '/' + command, side => {
      const root = join(scratch.path, 'editor-' + side, type);
      mkdirSync(root, { recursive: true });
      const result = invoke(side, [...args, '--artifact-root', root], page);
      assert(!result.error, name + ' ' + command + ' ' + JSON.stringify(result.error));
      assert.equal(result.projectHash, projectHash);
      if (type !== 'waveform') {
        assert.deepEqual(readdirSync(root), [], 'Metadata query published artifacts');
        return result;
      }
      // A waveform may prepare a frozen source or adapted clip. It must
      // never publish a master, analysis report or decoded-asset entry.
      assert(readdirSync(root).every(file => file === 'cache'));
      const entries = globSync('cache/*/*/*', { cwd: root });
      for (const file of entries) {
        assert(['materializations', 'clip-preparations', 'locks', 'quarantine'].includes(basename(file)), file);
      }
      const { identity, ...audio } = result;
      assert.match(identity, /^sha256:[a-f0-9]{64}$/);
      assert.match(audio.pcmHash, /^sha256:[a-f0-9]{64}$/);
      assert.equal(audio.channels.length, 2);
      for (const bins of audio.channels) assert.equal(bins.length, extra.bins);
      return audio;
    });
  }
  return Object.keys(pages).length;
}

// A matching master can hide an upstream node difference. Include all
// routable buses, aliases and source graph nodes. An arrangement voice node
// can resolve during planning but is not a valid output bus.
async function verifyTargets(name, ir, path) {
  const input = ir.buses[ir.masters[ir.roots.master].input].inputs[0];
  const source = input.kind === 'graph' ? input.graph : Object.keys(ir.dspGraphs).sort()[0];
  const graph = ir.dspGraphs[source];
  const targets = new Set([ir.buses, ir.aliases, graph.aliases, graph.nodes].flatMap(Object.keys));
  for (const target of targets) {
    await using workspace = await scratchDirectory(join(scratch.path, 'target-'));
    const opts = join(workspace.path, 'options.json');
    writeFileSync(opts, JSON.stringify(instructions));
    const { output } = reference.verify(name + '/target/' + target, side => {
      const root = join(workspace.path, side);
      mkdirSync(root);
      const initial = importSource(invoke, side, root, imports.get(path));
      const args = ['--ir', path, '--target', target, '--project-root', process.cwd(), '--artifact-root', root,
        '--options', opts];
      const estimate = invoke(side, ['estimate', ...args]);
      assert.deepEqual(readdirSync(root).sort(), initial, 'Target estimate wrote cache files');
      const result = invoke(side, ['render', ...args]);
      return {
        estimate: estimate.error ? { error: estimate.error.code } : estimate,
        output: result.error ? { error: result.error.code } : audio(side, root, result),
      };
    });
    if (output.error) {
      assert((output.error === 'MISSING_SAMPLE' && !imports.has(path) && Object.keys(ir.assets).length) ||
        (output.error === 'INVALID_RENDER_TARGET' && ir.standalone.sourceKind === 'arrangement' &&
          !Object.hasOwn(ir.buses, target)), name + ' ' + target + ' ' + output.error);
      totals.targetErrors++;
    } else {
      totals.targetRenders++;
    }
  }
}

const rejectedProjects = verifyErrors(invoke, scratch.path, sides);
const wireRecords = full ? verifyWireRecords(invoke, scratch.path, reference, fixturePaths) : undefined;
const { imports, guests, instruments } = full ? await extraProjects(scratch.path, values.installed) :
  { imports: new Map(), guests: [], instruments: [] };
const projects = [...fixturePaths, ...imports.keys(), ...guests, ...instruments];
const totals = { rejectedProjects, wireRecords, importedProjects: imports.size, guestProjects: guests.length, instrumentProjects: instruments.length, editorPages: 0, targetRenders: 0, targetErrors: 0, projects: 0, coldEstimates: 0, warmEstimates: 0, renders: 0, taps: 0, queries: 0, missingAssetPairs: 0, invalidRangePairs: 0, verifiedHits: 0, livePackets: 0, continuousPackets: 0, continuousFrames: 0 };
for (const path of projects) {
  const ir = JSON.parse(readFileSync(path));
  const args = ['build', '--ir', path];
  const name = basename(path, '.ir.json');
  const build = reference.verify(name + '/build', side => invoke(side, args));
  assert(!build.error, path);
  if (full) {
    totals.editorPages += companionPages(name, ir, path, build.projectHash);
    await verifyTargets(name, ir, path);
  }
  totals.projects++;
  if (totals.projects % 10 === 0) console.log(totals.projects + '/' + projects.length + ' projects');
  for (const [index,options] of profiles.entries()) {
    const key = name + '/' + index;
    await using workspace = await scratchDirectory(join(scratch.path, 'case-'));
    const opts = join(workspace.path, 'options.json');
    writeFileSync(opts, JSON.stringify(options));
    const roots = {};
    const render = (side, command = 'render') => invoke(side, [command, '--ir', path, '--target', ir.roots.master,
      '--project-root', process.cwd(), '--artifact-root', roots[side], '--options', opts]);
    const initial = {};
    for (const side of sides) {
      mkdirSync(roots[side] = join(workspace.path, side));
      initial[side] = importSource(invoke, side, roots[side], imports.get(path));
    }
    const estimate = label => reference.verify(key + '/' + label, side => {
      const result = render(side, 'estimate');
      return result.error ? { error:result.error.code } : result;
    });
    try {
      estimate('cold');
      for (const side of sides) assert.deepEqual(readdirSync(roots[side]).sort(), initial[side], 'Estimate wrote cache files');
      totals.coldEstimates++;
      const results = {};
      const output = reference.verify(key + '/render', side => {
        const result = results[side] = render(side);
        return result.error ? { error:result.error.code } : audio(side, roots[side], result);
      });
      if (output.error) {
        // Some build fixtures intentionally refer to uninstalled samples.
        assert(Object.keys(ir.assets).length > 0);
        if (typeof options.range === 'object' && typeof ir.standalone.durationSeconds === 'number' &&
            options.range.end.value > ir.standalone.durationSeconds) {
          assert.equal(output.error, 'INVALID_TIME_RANGE');
          totals.invalidRangePairs++;
        } else {
          assert(!imports.has(path), 'Imported samples must resolve');
          assert.equal(output.error, 'MISSING_SAMPLE');
          totals.missingAssetPairs++;
        }
        continue;
      }
      if (results.rust) assert.notEqual(results.rust.renderHash, results.blood.renderHash, 'Cache namespaces must differ');
      totals.taps += output.taps.length;
      totals.renders++;
      estimate('warm');
      totals.warmEstimates++;
      if (options.intent === 'analysis' && ir.standalone.sourceKind === 'arrangement') {
        const input = join(workspace.path, 'query.json');
        totals.queries += verifyQueries(key, results, reference, (side, command, options) => {
          writeFileSync(input, JSON.stringify(options));
          return invoke(side, [command, '--ir', path, '--render-hash', results[side].renderHash,
            '--project-root', process.cwd(), '--artifact-root', roots[side], '--options', input]);
        });
      }
      if (options === instructions) {
        for (const [side, first] of Object.entries(results)) {
          const wavStat = lstatSync(first.path, { bigint: true });
          const manifestStat = lstatSync(first.manifestPath, { bigint: true });
          const hit = render(side);
          assert.equal(hit.cached, true);
          assert.equal(hit.renderHash, first.renderHash);
          assert.equal(hit.nativePcmHash, first.nativePcmHash);
          assert.equal(hit.encodedFileHash, first.encodedFileHash);
          verifyArtifacts(hit, side);
          for (const [file, before] of [[hit.path, wavStat], [hit.manifestPath, manifestStat]]) {
            const after = lstatSync(file, { bigint: true });
            assert.equal(after.ino, before.ino, 'Intact artifact was replaced');
            assert.equal(after.mtimeNs, before.mtimeNs, 'Intact artifact was modified');
          }
          if (totals.verifiedHits === 0) {
            // Damage only the published files. The cache must restore both,
            // even if a symlink points at an otherwise identical file.
            const saved = hit.path + '.original';
            renameSync(hit.path, saved);
            symlinkSync(saved, hit.path);
            const manifest = readFileSync(hit.manifestPath);
            const bad = Buffer.from(manifest);
            bad[0] ^= 1;
            writeFileSync(hit.manifestPath, bad);
            const restored = render(side);
            assert.equal(restored.cached, true);
            assert(lstatSync(restored.path).isFile());
            assert.deepEqual(readFileSync(restored.manifestPath), manifest);
            assert.equal(sha256(readFileSync(saved)), hit.encodedFileHash);
            verifyArtifacts(restored, side);
          }
        }
        totals.verifiedHits++;
        for (const sampleRate of full ? [48000, 44100, 96000] : [48000]) {
          // The source length is rounded independently at each rate.
          // Stay a few frames inside the shorter requests when rescaling.
          const end = output.manifest.range.endFrame;
          const frames = sampleRate === options.sampleRate ? end :
            Math.max(1, Math.floor(end * sampleRate / options.sampleRate) - 3);
          const live = reference.verify(key + '/live/' + sampleRate, side => livePackets(engines[side],
            roots[side], path, ir.roots.master, opts, { ...options, sampleRate }, frames));
          totals.livePackets += live.packets.length;
          if (full) {
            const stream = reference.verify(key + '/continuous/' + sampleRate, side => livePackets(engines[side],
              roots[side], path, ir.roots.master, opts, { ...options, sampleRate }, live.durationFrames, true));
            assert.equal(stream.projectHash, live.projectHash);
            if (stream.packets[0][1] === live.packets[0][1]) {
              assert.deepEqual(stream.packets[0], live.packets[0], 'First packet changed between live sessions');
            }
            totals.continuousPackets += stream.packets.length;
            totals.continuousFrames += stream.durationFrames;
          }
        }
      }
    } catch (error) {
      console.error(path, options);
      throw error;
    }
  }
}
assert(totals.renders > 0);
if (full) assert(totals.taps > 0);
const evidence = reference.finish(engines.rust?.sha256, profiles);
console.log(JSON.stringify({ ok: true, profiles: profiles.length, ...totals, ...evidence }));
