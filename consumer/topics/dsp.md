# Custom Rust effects and Canvas panels

**Experimental.** The Rust processor interface, compiled artifact format,
`defineEffect` and custom HTML panels may change between releases. Pin the
AudioCode version in your project and keep the Rust source alongside the
generated `.dsp.ts` file. Use the guide shipped with your
project's installed version. If `audiocode docs dsp` returns `DOCS_NOT_FOUND`,
that build does not include this guide. Check the installed version before
copying an example from a newer release.

Use a custom processor when the built-in effects cannot make the sound
you want. Use a panel when a gesture helps someone play that sound. You
can put a Rust effect in an ordinary mix with no interface, or build a
panel around a built-in effect without writing any Rust.

## Play a finished example

In a project with AudioCode installed, run the following command.

```sh
npx --no-install audiocode docs dsp --json
```

The `examples` array lists the files on your machine. Copy all four files
from one recipe into a new folder inside the project. Keep the filenames.
From the project directory, open the copy you chose.

| Recipe folder | Command | What to try |
| --- | --- | --- |
| `double-take` | `npx --no-install audiocode dev double-take/song.ts --reuse` | Drag the piano tape head right to soften the piano or up to add pitch drift. The drum deck stays put. Room affects both. |
| `glasshouse` | `npx --no-install audiocode dev glasshouse/song.ts --reuse` | Drag across the strings to change the pitch. Move up to let them ring longer. |

Press **Play**. Try the matching knobs, then **Undo** and **Original**.
Playback, WAV export and editing a panel use the bundled processor and
work without Rust. If you have the source checkout, the same folders live
under `examples/`.

## Build a soft clipper

**Writing or rebuilding a processor requires Rust.** Use a toolchain with
2024 edition support, `rustc` on `PATH` and the `wasm32-unknown-unknown`
target. Check `rustc --version`. With rustup, run `rustup target list --installed`
and, only if the target is missing, `rustup target add wasm32-unknown-unknown`.
AudioCode uses the local compiler. It leaves toolchain setup to the author.

Work in a new folder inside your AudioCode project. Review any source you
did not write before compiling or opening the score. The compiler and
TypeScript project run with your local permissions.

Save this as `warmth.rs`. At zero drive the input passes through unchanged.
Increasing drive rounds off the peaks of the kick and adds harmonics.

```rust
type State = ();
const INITIAL: State = ();

fn process(input: [f32; 2], _rate: f32, _frame: u64,
           p: Params, _state: &mut State) -> [f32; 2] {
    input.map(|sample| {
        let x = sample * (1.0 + 8.0 * p.drive);
        x / (1.0 + p.drive * x.abs())
    })
}
```

Compile it from the same folder.

```sh
npx --no-install audiocode dsp warmth.rs --params drive --pages 1 --json
```

AudioCode generates `Params` with one `f32` field per parameter and writes
`warmth.dsp.ts` beside the Rust file. List each key once, in a fixed order.
Rebuild when the source, parameter list, order or memory size changes. The
companion watches the imported `.dsp.ts` file. Saving `.rs` alone leaves
the previous sound in place. A failed compile preserves the last build.

## Listen and adjust the sound

Save the following as `song.ts` next to `warmth.dsp.ts`. The knob and the
button both edit `heat`. One function builds the listening preview and the
default score used for export.

```ts
import {
  arrange, bars, bpm, bus, dB, defineEffect, hz, kick808, master, ms,
  norm, project, projectContext, s, section, type AuditionCanvas,
} from "audiocode";
import artifact from "./warmth.dsp.ts";

const warmth = defineEffect(artifact, {
  name: "Warmth",
  parameters: { drive: { default: norm(.25), min: 0, max: 1 } },
});
const beat = s(kick808({ tune: hz(50), decay: ms(260), level: dB(-10) }))
  .pattern("x ~ x x ~ x x ~").id("beat");
const initial = { heat: .25 };

function score(v: typeof initial) {
  const drums = bus({
    id: "drums", input: beat, gain: dB(-9),
    chain: [warmth({ drive: norm(v.heat) }).id("kick-warmth")],
  });
  return project({
    executionContext: projectContext(import.meta.url), tempo: bpm(100),
    arrangement: arrange(section("loop", { length: bars(2), layers: [beat] })),
    master: master({ input: drums }),
  });
}

export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial,
  controls: [
    { type: "Knob", id: "drive", label: "Drive", title: "Drive",
      axis: { key: "heat", unit: "norm", low: "Clean", high: "Hot",
              values: [0, .25, .5, .75, 1] } },
    { type: "Panel", id: "switch", label: "Kick", title: "Drive switch",
      bind: { drive: "heat" }, height: 80,
      html: `<style>
        button { font: inherit; color: var(--ink); background: var(--soft);
          padding: 10px 16px; border: 1px solid var(--line); border-radius: 8px }
        output { color: var(--signal) }
      </style>
      <button>Try hot</button> <output></output>
      <script>
        const button = document.querySelector("button");
        audiocode.watch(({drive}) => {
          document.querySelector("output").value = Math.round(drive * 100) + "%";
          button.textContent = drive >= .75 ? "Try clean" : "Try hot";
          button.onclick = () => audiocode.set({drive: drive >= .75 ? 0 : .75});
        });
      </script>` },
  ],
  layout: { type: "Stack", children: ["switch", "drive"] },
  preview: score,
};
export default score(initial);
```

Run `npx --no-install audiocode dev song.ts --reuse`. Press **Play**, then
**Try hot** and **Try clean**. The knob follows the button. Turn the knob
with the arrow keys to hear intermediate settings.

**Save variation** records the listener's choice. It leaves the score
unchanged. To keep it, run `npx --no-install audiocode canvas song.ts --json`
and copy `receipt.kept.heat` into `initial.heat`. Listen again. When ready, run
`npx --no-install audiocode render master song.ts --intent export --summary --json`
to export the authored score.

## Reuse a panel

A `Panel` is an extra view of values defined by standard controls. Give it
a unique ID and map 1–32 local names to distinct score keys in `bind`.
Mount it by ID anywhere in a [Canvas layout](foundations.md#listening-canvas).
Double Take uses the same HTML twice. Its two panels have these bindings.

| Local name inside the panel | Piano instance | Drums instance |
| --- | --- | --- |
| `wear` | `pianoWear` | `drumWear` |
| `drift` | `pianoDrift` | `drumDrift` |

Each frame receives only its own values. `audiocode.controls` describes
their steps under the local names. `audiocode.watch(fn)` calls `fn` on load
and on updates and returns an unsubscribe function. `audiocode.set({wear: .7})`
changes only the corresponding instance. Any unknown key or value outside
the declared steps rejects the whole edit. Undo, comparisons and explicit
saves share one draft across the score.

Use a title of up to 64 characters, an integer height of 80–720 pixels and
up to 64,000 characters of self-contained HTML with inline scripts and CSS.
Panels run in separate sandboxed frames in the local companion. Keep them
free of network dependencies. The bridge exposes no audio buffers, files,
transport or save action. Follow the [palette and keyboard guidance](foundations.md#design-a-custom-panel).

For a single effect, `factory.canvas(create, panel?, id?)` generates the
knobs. The builder receives one effect to place unchanged in a fixed score.
Glasshouse uses this shortcut. An optional top-level `panel` above the
layout sees all standard controls with their original score keys.

## Processor limits and recovery

- Use one `no_std` Rust file with fixed storage. Each placement starts from
  `INITIAL` and owns its own `State`. The engine calls `process` once per
  stereo frame with the sample rate in Hz and the logical project frame.
  Return two finite samples. Use up to eight placements across buses,
  returns and the master. There is no lookahead or real-time latency guarantee.
- Use 1–8 distinct Rust field names beginning with an ASCII letter, up to
  20 ASCII letters, digits or underscores. In `defineEffect` give each a typed
  `default`, numeric `min` and `max` in the same unit and an optional `label`.
  Use `norm`, `hz`, positive `ms` or `dB`. Calls accept typed overrides or
  project controls. Declare any ringing time with `maxTail` from `ms(0)`
  through `ms(60000)`. The default is zero.
- For `DSP_BUILD_FAILED`, check the compiler diagnostic, target and source.
  Compile trusted code without host imports. For `INVALID_EFFECT`, check
  the key order, units, bounds, traps and finite output. For `INVALID_CANVAS`,
  check bindings, initial values and layout IDs.
- For `RESOURCE_LIMIT`, check the 64 KiB module limit, fixed memory of
  1–16 pages of 64 KiB each (default four, including a 16 KiB stack) and
  4096 Wasmi fuel units per frame. Reduce per-frame work if a processor
  exhausts its budget.
- Share the score, panel, Rust source, generated artifact and lockfile.
  Rebuilding with a different compiler can change the bytes and audio
  identity. Older AudioCode engines may reject the module. Check playback
  and export on the receiving installation before upgrading the project.
