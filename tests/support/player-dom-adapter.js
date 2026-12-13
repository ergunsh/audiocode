// Compatibility adapter for the existing v22 regression scenarios, not shipped UI.
const transport = createTransport({validateMix:validateMixResponse,mixPending:()=>window.mixPending===true});
exposeTransport(transport);
const element = id => document.getElementById(id);
const time = value => `${String(Math.floor(value / 60)).padStart(2,'0')}:${(value % 60).toFixed(3).padStart(6,'0')}`;
transport.subscribe(() => {
  const s = transport.getSnapshot();
  element('elapsed').textContent = time(s.position);
  element('duration').textContent = time(s.duration);
  element('scrubber').value = String(s.position);
  element('accuracy').textContent = s.mode === 'interactive' ? 'Approximate transport state' : s.mode === 'exact' ? 'Exact' : 'Approximate';
  element('play-label').textContent = s.playing ? 'Pause' : 'Play';
  element('status-label').textContent = s.status.label;
  element('status-detail').textContent = s.status.detail;
  element('playing-revision').textContent = s.revision;
  element('newest-revision').textContent = s.requestedRevision;
  element('playing-mode').textContent = s.mode === 'interactive' ? 'Interactive · interactive-audition-v3' : s.mode === 'fast' ? 'Fast · limiter-envelope-audition-v1' : 'Exact · exact-playback-v1';
  element('requested-mode').textContent = s.requestedMode[0].toUpperCase() + s.requestedMode.slice(1);
});
element('play').addEventListener('click', () => { changeLoop(); return transport.getSnapshot().playing ? transport.pause() : transport.play(); });
element('replay').addEventListener('click', () => transport.replay());
element('scrubber').addEventListener('input', () => transport.seek(Number(element('scrubber').value)));
const changeLoop = () => transport.setLoop(element('loop-enabled').checked ? {start:Number(element('loop-start').value),end:Number(element('loop-end').value)} : null);
for (const id of ['loop-enabled','loop-start','loop-end']) element(id).addEventListener('change', changeLoop);
for (const input of document.querySelectorAll('input[name="playback-mode"]')) input.addEventListener('change', () => {if (input.checked) transport.selectMode(input.value);});
