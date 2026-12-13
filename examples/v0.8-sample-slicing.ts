import {
  arrange, bank, bars, bpm, bus, dB, master, ms, norm, player, project,
  projectContext, s, sample, section, sliceToTransients, standalone,
} from "audiocode";

// Prepare the source once with node scripts/prepare-sample-slicing-example.mjs.
// This asynchronous query reads verified source PCM; the returned Buffers remain
// ordinary expressions and are subsequently played by the native sampler.
const executionContext = projectContext(import.meta.url);
const source = sample("sample-slicing/loop");
const sourceProject = standalone(source, {executionContext});
const slices = await sliceToTransients(sourceProject, source, {
  sensitivity: norm(.8), minGap: ms(100),
});
if (slices.length === 0) throw new Error("The prepared drum loop contains no detected onsets");
const kit = player(bank(...slices)).voices(4).id("chopped-kit");
const selector = (index: number) => `x:${index % slices.length}`;
const drums = s(kit).pattern([0, 2, 1, 3, 0, 1, 3, 2].map(selector).join(" "))
  .cycles(4).gain(dB(-3)).id("rearranged-chops");
const song = arrange(section("chopped-loop", {length: bars(4), layers: [drums]}));
export default project({arrangement:song,tempo:bpm(120),
  master:master({input:bus({id:"chopped-main",input:song})}),executionContext});
