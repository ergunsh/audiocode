# Custom audio processors

**Experimental.** Start with [built-in effects](mixing.md#built-in-effects).
Use custom DSP when a sound needs its own processing algorithm. You can put
the effect directly in a mix or expose parameters on a [Listening Canvas](foundations.md#listening-canvas).

AudioCode compiles Rust source to a WebAssembly processor packaged in a
`.dsp.ts` file. Playback and WAV export use the compiled file and need
no Rust installation. Pin your AudioCode version and keep both files.
The processor interface, compiled format and `defineEffect` may change.
Use the guide shipped with your project. If `audiocode docs dsp` returns
`DOCS_NOT_FOUND`, check the installed version before copying an example
from a newer release.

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
| Double Take (`double-take`) | `npx --no-install audiocode dev double-take/song.ts --reuse` | Drag the piano tape head right to soften the piano or up to add pitch drift. The drum deck stays put. Room affects both. |
| Glasshouse (`glasshouse`) | `npx --no-install audiocode dev glasshouse/song.ts --reuse` | Drag across the strings to change the pitch. Move up to let them ring longer. |

Press **Play**. Try the matching knobs, then **Undo** and **Original**.
Each example includes a compiled processor. The source checkout has
the same folders under `examples/`.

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

Save the following as `song.ts` next to `warmth.dsp.ts`. A standard knob
changes the drive. The preview and default export share one score function.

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
  ],
  preview: score,
};
export default score(initial);
```

Run `npx --no-install audiocode dev song.ts --reuse`. Press **Play**.
Turn **Drive** from Clean to Hot with the arrow keys to hear how the
kick changes. Use **Original** to compare it with the starting sound.

**Save variation** records the listener's choice. When asked to keep it,
check the [Canvas receipt](foundations.md#listening-canvas) with
`npx --no-install audiocode canvas song.ts --json`. Copy the chosen
`receipt.kept.heat` into `initial.heat` and listen again. To export, run
`npx --no-install audiocode render master song.ts --intent export --summary --json`.

## Adapt a finished effect

To change the Glasshouse algorithm, edit `glass.rs` in your copy of
`glasshouse` and run the following command from that folder.

```sh
npx --no-install audiocode dsp glass.rs --params pitch,ring,light,mix --pages 1 --json
```

`defineEffect` returns a factory. Give each placement a stable ID in a
bus, send or master chain. For example, the `glass` factory in Glasshouse
can process the same phrases twice with independent tunings and memory.

```ts
const chimes = bus({
  id: "chimes", input: phrases,
  chain: [
    glass({ pitch: hz(220) }).id("near"),
    glass({ pitch: hz(330), mix: norm(.2) }).id("far"),
  ],
});
```

Route `chimes` to the master. For a single placement,
`factory.canvas(create, panel?, id?)` generates knobs. The builder receives
one effect to place unchanged in a fixed score. Glasshouse adds a custom
view above the knobs. Double Take reuses one view for two tape decks,
binding `wear` to `pianoWear` or `drumWear`. See [custom Canvas panels](panels.md)
for this optional interface.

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
  check [bindings](panels.md#bind-a-panel), initial values and layout IDs.
- For `RESOURCE_LIMIT`, check the 64 KiB module limit, fixed memory of
  1–16 pages of 64 KiB each (default four, including a 16 KiB stack) and
  4096 Wasmi fuel units per frame. Reduce per-frame work if a processor
  exhausts its budget.
- Share the score, Rust source, generated artifact and lockfile.
  Rebuilding with a different compiler can change the bytes and audio
  identity. Older AudioCode engines may reject the module. Check playback
  and export on the receiving installation before upgrading the project.
