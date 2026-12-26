// Use the very same SDK projects for the committed missing-asset fixtures
// and the release gate's imported WAVs. Installed packages supply their own SDK.
export function sampleProjects(A) {
  const {
    arrange, audioClip, bank, beats, bus, convolve, dB, hz, kick808, master, ms,
    norm, pitch, project, s, sample, sec, section, sine, standalone,
  } = A;
  const routed = arrangement => project({
    arrangement, master: master({ input: bus({ id: "main", input: arrangement }) }),
  });
  return {
    "sample-player-bank": () => standalone(s(A.player(bank({
      original: sample("clips/source"), reversed: sample("clips/source").reverse(),
    })).voices(2).id("sample-bank")).pattern("x:original x:reversed").id("sample-part")),
    "sample-player-pitched": () => standalone(A.note("A3", {duration: beats(2)})
      .sound(A.player(sample("clips/source"), {rootNote: pitch("A4"), mode: "gated"}))),
    "sample-player-nested": () => {
      const first = A.player(sample("clips/source")).freeze({duration: ms(100)});
      const second = A.player(first, {rootNote: hz(440)}).freeze({duration: ms(200), note: hz(220)});
      return standalone(s(A.player(second)).pattern("x"));
    },
    "sample-player-frozen-root": () => standalone(A.player(
      A.player(sample("clips/source")).freeze({duration: ms(100)}),
      {rootNote: hz(440)},
    ).freeze({duration: ms(200), note: hz(220)})),
    "sample-player-mixed-bank": () => standalone(s(bank({
      kick: kick808(), sample: sample("clips/source"), frozen: sine(hz(220)).freeze({duration: ms(100)}),
    })).pattern("x:kick x:sample x:frozen")),
    "sample-player-arrangement": () => {
      const frozen = A.player(sample("clips/source")).freeze({duration: ms(100)});
      const part = s(A.player(frozen)).pattern("x x");
      return routed(arrange(section("sample-section", {length: beats(2), layers: [part]}).repeat(2)));
    },
    "convolve-project": () =>
      standalone(convolve(sine(hz(220)), sample("irs/short"), { mix: norm(0.6) }).id("convolved"), { duration: sec(0.05) }),
    "arrangement-clips": () => {
      const local = audioClip(sample("clips/source"), {
        sourceRange: sec(0.01, 0.09),
        start: beats(1),
        duration: beats(2),
        gain: dB(-6),
      }).fade({ in: ms(2), out: ms(3) }).id("local-clip");
      const direct = audioClip(sample("clips/source"), {
        start: beats(7),
        duration: beats(1),
      }).id("direct-clip");
      return routed(arrange(
        section("clip-section", { length: beats(2), layers: [local] }).repeat(2),
        direct,
      ).id("clip-song"));
    },
  };
}
