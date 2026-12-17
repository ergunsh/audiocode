import { playbackProfiles } from '@/data/contract';
import { validateParts, validateTimeline, type Arrangement } from '@/data/arrangement';
import { validateGrid } from '@/data/grid';
import { noteViewport, validateNotePage, type NoteView } from '@/data/notes';
import type { Waveform } from '@/data/waveforms';
import type { Domains } from '@/state/domains';
import type { WebRender } from './worker';

function waveform(result: WebRender, sourceId: string, start: number, end: number): Waveform {
  const bins = Math.min(end - start, 1024);
  const binFrames = Array.from({length: bins + 1}, (_, i) => start + Math.floor(i * (end - start) / bins));
  const channels = result.signal!.map(samples => Array.from({length: bins}, (_, i): [number, number] => {
    let low = Infinity, high = -Infinity;
    for (let frame = binFrames[i]!; frame < binFrames[i + 1]!; frame++) {
      low = Math.min(low, samples[frame]!);
      high = Math.max(high, samples[frame]!);
    }
    return [low, high];
  }));
  return {
    kind: 'graph', sourceId, identity: JSON.stringify([result.projectHash, sourceId, start, end]),
    pcmHash: null, start, end, sampleRate: result.sampleRate, channels, bins, binFrames,
  };
}

// Validate a complete replacement before disturbing the previous playable view.
export function readScore(result: WebRender, projectPath: string, generation: number) {
  const { projectHash, sampleRate, frames: durationFrames } = result;
  const revision = 'web-' + generation;
  const parts = validateParts(result.parts, projectHash);
  const timeline = validateTimeline(result.timeline, projectHash, sampleRate, 0, durationFrames);
  if (timeline.nextOffset !== null) throw Error('RESOURCE_LIMIT · Use up to 512 arrangement regions');
  const model: Arrangement = {
    projectPath, generation, projectHash, revision, sampleRate, durationFrames, parts,
    spans: timeline.spans, graphExtentFromPreparedPlan: timeline.graphExtentFromPreparedPlan,
    grid: { status: 'ready', value: validateGrid(result.grid, projectHash, sampleRate, 0, durationFrames) },
  };
  let offset: number | null = 0;
  const notes = result.notes.flatMap(page => {
    if (offset === null) throw Error('Unexpected note page');
    const data = validateNotePage(page, model, page.sourceIds, 0, durationFrames, offset);
    offset = data.nextOffset;
    return data.notes;
  });
  const nodes = new Map(parts.nodes.map(node => [node.key, node]));
  const views: NoteView[] = parts.lanes.map(lane => {
    const sources = lane.sources.map(key => nodes.get(key)!);
    const patterns = new Set(sources.filter(node => node.kind === 'pattern').map(node => node.id));
    return {
      projectPath, generation, revision, sampleRate, lane: lane.key, start: 0, end: durationFrames,
      notes: notes.filter(note => patterns.has(note.sourceId)),
      unavailableSources: sources.filter(node => node.kind !== 'pattern').map(node => node.id),
    };
  });
  return { model, views, result };
}
export type Score = ReturnType<typeof readScore>;

export function showScore(domains: Domains, { model, views, result }: Score) {
  const { projectPath, revision, generation, sampleRate, projectHash, durationFrames } = model;
  const prefs = domains.preferences.getSnapshot();
  const selection = prefs.projects[projectPath]?.selection ?? null;
  domains.setPreferences({ projects: { ...prefs.projects, [projectPath]: {selection, start: 0, end: durationFrames} } });
  domains.acceptAuthored({
    protocol: 'excerpt-player-v23', projectPath, projectHash, revision, generation, sampleRate, channels: 2,
    durationSeconds: durationFrames / sampleRate, initialPlaybackMode: 'interactive', playbackProfiles, buildStatus: 'ready',
    renderStatus: 'idle', buildError: null, semanticNoop: false,
  });
  domains.arrangement.set({ status: 'ready', value: model });
  domains.notePreviews.set({ views, errors: {} });
  domains.waveforms.set({ views: [], errors: {} });
  let previous = '';
  function refresh() {
    const saved = domains.preferences.getSnapshot().projects[projectPath];
    const view = views.find(row => row.lane === saved?.selection) ?? views[0];
    if (view) domains.notes.set({ status: 'ready', value: view });
    if (!result.signal) return;
    const { start, end } = noteViewport(model, saved);
    const key = start + '/' + end;
    if (previous === key) return;
    previous = key;
    const graph = model.parts.nodes.find(node => node.kind === 'graph');
    if (!graph) return;
    const source = waveform(result, graph.id, start, end);
    const waves = model.parts.lanes.filter(lane => lane.sources.includes(graph.key)).map(lane =>
      ({ projectPath, revision, generation, lane: lane.key, start, end, sources: [source] }));
    domains.waveforms.set({ views: waves, errors: {} });
  }
  refresh();
  return domains.preferences.subscribe(refresh);
}
