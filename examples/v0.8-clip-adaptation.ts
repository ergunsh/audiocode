import {
  arrange, audioClip, beats, bpm, bus, dB, master, ms, project,
  projectContext, sample, section, semitones,
} from "audiocode";

// Run node scripts/prepare-clip-example.mjs to generate/import the source WAVs.
// Each source contains four beats at 120 BPM. Source-tempo targets move them
// to 100 BPM; independent transpose moves the melody up a perfect fifth.
const drums=audioClip(sample("clip-example/drums"))
  .stretch({sourceTempo:bpm(120)}).gain(dB(-3)).id("adapted-drums");
const melody=audioClip(sample("clip-example/melody"))
  .stretch({sourceTempo:bpm(120)}).transpose(semitones(7))
  .fade({in:ms(5),out:ms(20)}).id("adapted-melody");
const intro=section("intro",{length:beats(4),layers:[drums]});
const main=section("main",{length:beats(4),layers:[drums,melody]});
const ending=section("ending",{length:beats(4),layers:[melody.reverse().id("reversed-melody")]});
const song=arrange(intro,main.repeat(2),ending);
export default project({arrangement:song,tempo:bpm(100),
  master:master({input:bus({id:"clip-example-main",input:song})}),
  executionContext:projectContext(import.meta.url),
});
