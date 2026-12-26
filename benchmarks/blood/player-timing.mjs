// Run inside the browser after the observed sources have ended. Web Audio
// starts an overdue source immediately. The offset of the first audible
// sample and the length of the scheduled span still apply in that case.
export function playbackTiming(played, onset, click, rate) {
  const spans = played.map(p => {
    const start = Math.max(p.when, p.clock);
    return {...p, start, end: start + (p.last - p.first) / rate};
  });
  const sound = spans.find(p => onset >= p.first && onset < p.last);
  if (!sound) throw Error('No scheduled source contains the signal onset');
  const elapsedMs = sound.at - click + 1000 * (sound.start - sound.clock + (onset - sound.first) / rate);

  // Take the union of the scheduled intervals. Allow a single sample
  // between adjacent sources, including sub-sample clock rounding.
  spans.sort((a, b) => a.start - b.start);
  let cursor = spans[0].start, gapMs = 0, gaps = 0;
  for (const span of spans) {
    const gap = span.start - cursor;
    if (gap * rate > 1 + 1e-6) {
      gapMs += 1000 * gap;
      gaps++;
    }
    cursor = Math.max(cursor, span.end);
  }
  return {elapsedMs, gaps, gapMs};
}
