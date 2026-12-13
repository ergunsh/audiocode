import {
  bank,
  dB,
  dbtp,
  hat,
  kick808,
  projectContext,
  s,
  snare909,
  standalone,
} from "audiocode";

// A scalar archetype can change named presets from event to event. The preset
// is resolved when each voice starts; it does not create a second instrument.
const kick = s(kick808().id("kick"))
  .pattern("x:tight-club ~ x:long-boom ~")
  .gain(dB(-10))
  .cycles(2)
  .id("kick-variants");

// A named SourceBank lets one notation pattern address several instruments.
// In this polymeter the first group establishes a four-step pulse while the
// three-step snare group wraps independently against it.
const kit = bank({
  closed: hat().chokeGroup("hats").id("closed-hat"),
  snare: snare909().id("snare"),
}).id("kit");

const percussion = s(kit)
  .pattern("{x:closed x:closed x:closed x:closed, ~ x:snare ~}")
  .gain(dB(-15))
  .cycles(2)
  .id("polymetric-kit");

export default standalone([kick, percussion], {
  ceiling: dbtp(-1),
  executionContext: projectContext(import.meta.url),
});
