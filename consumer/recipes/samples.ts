import { arrange, audioClip, bars, bpm, bus, master, ms, project, projectContext, sample, semitones } from "audiocode";
const context = projectContext(import.meta.url);
const clip = audioClip(sample("example/tone"), { duration: bars(1) })
  .stretch().transpose(semitones(3)).fade({ in: ms(5), out: ms(20) }).id("sample-clip");
const song = arrange(clip).id("sample-song");
export default project({
  tempo: bpm(120), arrangement: song,
  master: master({ input: bus({ id: "main", input: song }) }).id("master"),
  executionContext: context,
});
