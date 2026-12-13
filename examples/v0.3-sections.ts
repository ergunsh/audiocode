import {
  arrange,
  bars,
  bpm,
  bus,
  dbtp,
  hat,
  kick808,
  master,
  ms,
  project,
  s,
  section,
} from "audiocode";

const kick = s(kick808({ decay: ms(150) }).id("kick"))
  .pattern("x ~ ~ x ~ ~ x ~")
  .id("kick-part");

const hats = s(hat({ decay: ms(45) }).id("hat"))
  .pattern("~ x")
  .id("hat-part");

const intro = section("intro", {
  length: bars(2),
  layers: [hats],
});

const verse = section("verse", {
  length: bars(4),
  layers: [kick, hats],
});

const song = arrange(intro, verse.repeat(2)).id("song");
const main = bus({ id: "main", input: song });

export default project({
  arrangement: song,
  master: master({ input: main, ceiling: dbtp(-1) }),
  tempo: bpm(124),
  executionContext: {
    projectRoot: import.meta.dirname,
  },
});
