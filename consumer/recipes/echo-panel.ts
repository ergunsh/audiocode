// Choose how long the snare echoes. The five shapes and the knob share one value.
import {
  type AuditionCanvas, arrange, bars, beats, bpm, bus, dB, delayFx, hz,
  kick808, master, ms, norm, project, projectContext, s, section, snare909,
} from "audiocode";

export const songTitle = "Afterimage";
export const takeNote = "Choose a decay shape and listen to the repeats between snare hits.";
const kick = s(kick808({ tune: hz(48), decay: ms(180) }))
  .pattern("x ~ x ~").gain(dB(-10)).id("kick");
const snare = s(snare909({ decay: ms(90), tone: norm(.3) }))
  .pattern("~ x ~ x").gain(dB(-10)).id("snare");
const initial = { snareFeedback: 30 };

function score({ snareFeedback }: typeof initial) {
  const echo = bus({
    id: "echo", input: snare,
    chain: [delayFx({ time: beats(.75), feedback: norm(snareFeedback / 100),
      mix: norm(.4), stereo: "ping-pong", maxTail: ms(3200) })],
  });
  return project({
    tempo: bpm(112), executionContext: projectContext(import.meta.url),
    arrangement: arrange(section("loop", { length: bars(2), layers: [kick, snare] })),
    master: master({ input: bus({ id: "drums", input: [echo, bus({ id: "pulse", input: kick })] }) }),
  });
}

const shapes = `<style>
  body { display: flex; gap: 6px; padding: 6px }
  button { flex: 1; min-width: 0; height: 68px; border-radius: 6px; font: inherit;
    color: var(--ink); background: var(--soft); border: 1px solid var(--line) }
  button[aria-pressed=true] { background: var(--wash); outline: 2px solid var(--signal) }
  button:focus-visible { outline: 2px dashed var(--ink) }
  span { display: flex; align-items: end; justify-content: center; gap: 5%; height: 32px }
  i { width: 10%; max-width: 8px; background: currentColor }
</style>
<script>
  const steps = audiocode.controls[0].axis.values;
  const buttons = steps.map(value => {
    const button = document.createElement("button");
    const tail = document.createElement("span");
    for (let repeat = 0; repeat < 5; repeat++) {
      const bar = document.createElement("i");
      bar.style.height = 100 * (value / 100) ** repeat + "%";
      tail.append(bar);
    }
    button.append(tail, value + "%");
    button.onclick = () => audiocode.set({ feedback: value });
    document.body.append(button);
    return button;
  });
  audiocode.watch(({ feedback }) => {
    buttons.forEach((button, i) => button.setAttribute("aria-pressed", steps[i] === feedback));
  });
</script>`;

export const auditionCanvas: AuditionCanvas<typeof initial> = {
  initial,
  controls: [
    { type: "Knob", id: "repeats", label: "Feedback", title: "Feedback",
      axis: { key: "snareFeedback", unit: "%", low: "Short", high: "Long",
        values: [0, 15, 30, 45, 60] } },
    { type: "Panel", id: "tail", label: "Echo", title: "Snare echo decay",
      bind: { feedback: "snareFeedback" }, height: 84, html: shapes },
  ],
  layout: { type: "Stack", children: ["tail", "repeats"] },
  preview: score,
};
export default score(initial);
