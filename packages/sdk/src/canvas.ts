// Shared data contract. The score's preview function never crosses this boundary.
export type Values = Readonly<Record<string, number | string>>;
interface Axis {
  readonly key: string;
  readonly low: string;
  readonly high: string;
  readonly unit: string;
  readonly values: readonly number[];
}
export type SoloTarget = { readonly kind: "pattern" | "bus" | "clip" | "graph"; readonly id: string };
export type Control<Key extends string = string> = {
  readonly id: string;
  /** Optional association for a human-readable name in the listening mix. */
  readonly kind?: SoloTarget["kind"];
  /** Listening targets for this control. Defaults to its own kind and ID when linked. */
  readonly solo?: readonly SoloTarget[];
  readonly label: string;
  readonly title: string;
} & (
  | (CanvasPanel & {
      /** @experimental A sandboxed view of values owned by standard controls. */
      readonly type: "Panel";
      /** Local names inside the frame mapped to keys owned by native controls. */
      readonly bind: Readonly<Record<string, Key>>;
    })
  | { readonly type: "Pad"; readonly x: Axis; readonly y: Axis }
  | { readonly type: "Knobs"; readonly knobs: readonly (Axis & { readonly label: string })[] }
  | { readonly type: "Decay" | "Slider" | "Knob"; readonly axis: Axis }
  | { readonly type: "Choice"; readonly key: string; readonly options: readonly string[] }
  | { readonly type: "MultiSelect"; readonly options: readonly { readonly key: string; readonly label: string; readonly solo?: readonly SoloTarget[] }[] }
  | { readonly type: "PianoRoll" | "Curve"; readonly keys: readonly string[]; readonly levels: readonly string[] }
  /** A repeating 4/4 clip. Its value is JSON.stringify of PianoRollNote tuples. */
  | { readonly type: "PianoRoll"; readonly key: string; readonly bars: 1 | 2 | 4 }
  | { readonly type: "Steps"; readonly key: string; readonly presets: Readonly<Record<string, string>> }
);

/** Read-only projections of the active revision. Sources are explicit audio IDs. */
export type CanvasView =
  | { readonly type: "Arrangement"; readonly title?: string }
  | { readonly type: "PianoRoll"; readonly source: string; readonly title?: string }
  | { readonly type: "Waveform" | "Spectrum" | "Envelope"; readonly source?: string; readonly title?: string };

export function scopeSources(layout?: CanvasLayout, result = new Set<string>()): Set<string> {
  if (!layout || typeof layout === "string") return result;
  if ("children" in layout) {
    for (const child of layout.children) scopeSources(child, result);
  } else if (layout.type === "Waveform" || layout.type === "Spectrum" || layout.type === "Envelope") {
    result.add(layout.source ?? "master");
  }
  return result;
}

/** A string mounts a control by ID. Actions can only write declared values. */
export type CanvasLayout = string | CanvasView
  | { readonly type: "Row" | "Stack"; readonly children: readonly CanvasLayout[]; readonly title?: string }
  | { readonly type: "Text"; readonly text: string }
  | { readonly type: "Button"; readonly label: string; readonly patch: Values };

/** @experimental Self-contained HTML for the local companion. See audiocode docs panels. */
export interface CanvasPanel {
  readonly title: string;
  readonly html: string;
  readonly height: number;
}

export type NativeControl = Exclude<Control, {type:"Panel"}>;
/** @experimental Custom panel bindings may change between releases. */
export type PanelControl = Extract<Control, {type:"Panel"}>;

export interface CanvasSpec {
  readonly panel?: CanvasPanel;
  readonly loopBars?: readonly [number, number];
  readonly controls: readonly Control[];
  readonly layout?: CanvasLayout;
  readonly initial: Values;
}
export interface Passage {
  readonly startFrame: number;
  readonly endFrame: number;
  readonly sampleRate: number;
}
export interface Variation {
  readonly number: number;
  readonly receipt: string;
  readonly values: Values;
}
export interface CanvasSnapshot extends CanvasSpec {
  readonly phase?: "draft" | "finished";
  readonly passages?: Readonly<Record<string, Passage>>;
  readonly session: string;
  readonly sourceHash: string;
  readonly values: Values;
  readonly kept: Values;
  readonly variations?: readonly Variation[];
}

export const historyLimit = 12;
export interface CanvasHistoryItem {
  readonly id: string;
  readonly take: number;
  readonly round: number;
  readonly label: string;
  readonly note?: string;
  readonly variation?: number;
}

// A partial patch is a named sound only when applying it to the initial
// settings would reproduce the entire selection.
export function presetName(spec: CanvasSpec, values: Values): string | undefined {
  function visit(node: CanvasLayout): string | undefined {
    if (typeof node === "string") return;
    if ("children" in node) {
      for (const child of node.children) {
        const name = visit(child);
        if (name) return name;
      }
    } else if (node.type === "Button" && Object.keys(values).every(key =>
      (node.patch[key] ?? spec.initial[key]) === values[key])) return node.label;
  }
  const only = spec.controls[0];
  return (spec.layout && visit(spec.layout)) ||
    (spec.controls.length === 1 && only?.type === "Choice" ? only.options[Number(values[only.key])] : undefined);
}

export function soundLabel(spec: CanvasSpec, values: Values): string {
  const name = presetName(spec, values);
  if (name) return name;
  const changed = spec.controls.filter(c => keysFor(c).some(k => values[k] !== spec.initial[k]));
  if (!changed.length) return "Original";
  const labels = changed.slice(0, 3).map(c => c.type === "Choice" ? c.options[Number(values[c.key])] : c.label);
  return labels.join(" · ") + (changed.length > 3 ? " +" + (changed.length - 3) : "");
}

export function keysFor(control: Control): string[] {
  switch (control.type) {
    // Enumerate each score key once across the Canvas. A panel only references
    // existing keys, even when it shows a subset of a native group.
    case "Panel": return [];
    case "Pad": return [control.x.key, control.y.key];
    case "Knobs": return control.knobs.map(knob => knob.key);
    case "Knob":
    case "Slider":
    case "Decay": return [control.axis.key];
    case "MultiSelect": return control.options.map(option => option.key);
    case "Curve":
    case "PianoRoll": return "key" in control ? [control.key] : [...control.keys];
    case "Choice":
    case "Steps": return [control.key];
  }
}

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const label = (v: unknown, limit = 48): v is string =>
  typeof v === "string" && !!v.trim() && v.length <= limit && !/[\x00-\x1f]/.test(v);
const id = (v: unknown) => label(v, 128) && /^[A-Za-z][A-Za-z0-9_.-]*$/.test(v) && !(v in Object.prototype);
const steps = (v: unknown) => typeof v === "string" && /^[012]{16}$/.test(v);
/** Start and length in sixteenths, MIDI pitch and MIDI velocity. */
export type PianoRollNote = [start: number, length: number, midi: number, velocity: number];
export const maxRollNotes = 64;

// The wire format stays a single scalar so comparisons, panel bindings and
// variation receipts all use the same atomic value, even for a chord.
function validRoll(value: unknown, bars: number): boolean {
  if (typeof value !== "string" || value.length > 1024 || !value.startsWith("[")) return false;
  let notes: unknown;
  try { notes = JSON.parse(value); } catch { return false; }
  if (!Array.isArray(notes) || notes.length > maxRollNotes) return false;
  const occupied = new Set<number>();
  for (const note of notes) {
    if (!Array.isArray(note) || note.length !== 4 || !note.every(Number.isInteger)) return false;
    const [start, length, midi, velocity] = note as PianoRollNote;
    if (start < 0 || length < 1 || start + length > bars * 16 ||
        midi < 0 || midi > 127 || velocity < 1 || velocity > 127) return false;
    for (let i = start; i < start + length; i++) {
      const cell = i * 128 + midi;
      if (occupied.has(cell)) return false;
      occupied.add(cell);
    }
  }
  return JSON.stringify(notes) === value;
}

const fields = (v: Record<string, unknown>, names: string[]) => Object.keys(v).every(key => names.includes(key));
const list = (v: unknown, min: number, max: number, check: (item: unknown) => boolean): v is unknown[] =>
  Array.isArray(v) && v.length >= min && v.length <= max && Array.from(v).every(check);
const labels = (v: unknown, max: number) => list(v, 2, max, s => label(s, 32)) && new Set(v).size === v.length;
function axis(v: unknown, named = false): boolean {
  if (!object(v) || !id(v.key) || !label(v.low, 20) || !label(v.high, 20) || !label(v.unit, 12)) return false;
  if (named && !label(v.label, 20)) return false;
  const values = v.values;
  return Array.isArray(values) && values.length >= 2 && values.length <= 64 && Object.keys(v).length === (named ? 6 : 5) &&
    Array.from(values).every((n, i) => Number.isFinite(n) && Math.abs(n) <= 1e6 && (!i || n > values[i - 1]));
}

const mixKind = (kind: unknown) => typeof kind === "string" && ["pattern","bus","clip","graph"].includes(kind);
function validSolo(value: unknown): boolean {
  const seen = new Set<string>();
  return list(value, 1, 16, target => {
    if (!object(target) || !fields(target, ["kind","id"]) || !mixKind(target.kind) || !id(target.id)) return false;
    const key = JSON.stringify([target.kind, target.id]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
function validPanel(v: Record<string, unknown>) {
  return label(v.title,64) && typeof v.html === "string" && !!v.html.trim() && v.html.length <= 64_000 &&
    Number.isInteger(v.height) && Number(v.height) >= 80 && Number(v.height) <= 720;
}

function validControl(c: unknown): c is Control {
  if (!object(c) || !id(c.id) || !label(c.label, 32) || !label(c.title, 96) ||
      ("kind" in c && !mixKind(c.kind)) || ("solo" in c && !validSolo(c.solo))) return false;
  const only = (...names: string[]) => fields(c, ["id","kind","solo","label","title","type",...names]);
  switch (c.type) {
    case "Panel": {
      if (!only("height","html","bind") || !validPanel(c) || !object(c.bind)) return false;
      const entries = Object.entries(c.bind);
      return entries.length > 0 && entries.length <= 32 && entries.every(([local,key]) => id(local) && id(key))
        && new Set(Object.values(c.bind)).size === entries.length;
    }
    case "Pad": return only("x","y") && axis(c.x) && axis(c.y);
    case "Knobs": return only("knobs") && list(c.knobs, 2, 6, k => axis(k, true));
    case "Knob":
    case "Slider":
    case "Decay": return only("axis") && axis(c.axis);
    case "Choice": return only("key","options") && id(c.key) && labels(c.options, 12);
    case "MultiSelect": return only("options") && list(c.options, 1, 12, o =>
      object(o) && fields(o, ["key","label","solo"]) && id(o.key) && label(o.label, 32) &&
      (!("solo" in o) || validSolo(o.solo)));
    case "Curve":
    case "PianoRoll":
      if (c.type === "PianoRoll" && "key" in c) return only("key","bars") && id(c.key) &&
        (c.bars === 1 || c.bars === 2 || c.bars === 4);
      return only("keys","levels") && list(c.keys, 2, 16, id) && labels(c.levels, 16);
    case "Steps": return only("key","presets") && id(c.key) && object(c.presets) && Object.keys(c.presets).length <= 4
      && Object.entries(c.presets).every(([name, pattern]) => label(name, 16) && steps(pattern));
    default: return false;
  }
}

export function validValues(controls: readonly Control[], value: unknown, partial = false): value is Values {
  if (!object(value)) return false;
  let count = 0;
  const index = (key: string, length: number) =>
    Number.isInteger(value[key]) && Number(value[key]) >= 0 && Number(value[key]) < length;
  for (const c of controls) {
    // Panels are additional views. Only the original control owns a value and its domain.
    if (c.type === "Panel") continue;
    const keys = keysFor(c);
    if (partial && keys.every(k => !Object.hasOwn(value, k))) continue;
    count += keys.length;
    switch (c.type) {
      case "Choice": if (!index(c.key, c.options.length)) return false; break;
      case "MultiSelect": if (!keys.every(k => index(k, 2))) return false; break;
      case "Curve":
      case "PianoRoll":
        if ("key" in c ? !validRoll(value[c.key], c.bars) : !keys.every(k => index(k, c.levels.length))) return false;
        break;
      case "Steps": if (!steps(value[c.key])) return false; break;
      default:
        for (const a of c.type === "Pad" ? [c.x, c.y] : c.type === "Knobs" ? c.knobs : [c.axis]) {
          if (!a.values.includes(value[a.key] as number)) return false;
        }
    }
  }
  return count === Object.keys(value).length;
}

export function validSpec(v: unknown): v is CanvasSpec {
  if (!object(v) || !Array.isArray(v.controls) || !v.controls.length || v.controls.length > 16) return false;
  if (v.panel !== undefined && (!object(v.panel) || !fields(v.panel, ["title","html","height"]) ||
    !validPanel(v.panel))) return false;
  if (v.loopBars !== undefined && (!Array.isArray(v.loopBars) || v.loopBars.length !== 2 ||
      !Array.from(v.loopBars).every(n => Number.isSafeInteger(n) && n > 0) || v.loopBars[1] < v.loopBars[0])) return false;
  const ids = new Set<string>(), keys = new Set<string>();
  const controls: Control[] = [];
  for (const c of v.controls) {
    if (!validControl(c) || ids.has(c.id)) return false;
    ids.add(c.id);
    controls.push(c);
    for (const key of keysFor(c)) {
      if (keys.has(key)) return false;
      keys.add(key);
    }
  }
  // Forward references are legal, including in a different layout branch.
  for (const c of controls) {
    if (c.type === "Panel" && Object.values(c.bind).some(key => !keys.has(key))) return false;
  }
  const initial = v.initial;
  // Reserve space for the other keys in the 16 KiB preview request.
  if (controls.filter(c => c.type === "PianoRoll" && "key" in c).length > 8) return false;
  if (keys.size > 32 || !validValues(controls, initial)) return false;
  let budget = 64, views = 8;
  function visit(node: unknown, depth: number): boolean {
    if (--budget < 0 || depth > 6) return false;
    if (typeof node === "string") return ids.delete(node);
    if (!object(node)) return false;
    switch (node.type) {
      case "Arrangement":
        return --views >= 0 && fields(node, ["type","title"]) && (node.title === undefined || label(node.title, 64));
      case "Waveform":
      case "Spectrum":
      case "Envelope":
      case "PianoRoll":
        return --views >= 0 && fields(node, ["type","title","source"]) &&
          (node.title === undefined || label(node.title, 64)) &&
          (node.source === undefined ? node.type !== "PianoRoll" : id(node.source));
      case "Text": return fields(node, ["type","text"]) && label(node.text, 256);
      case "Button": return fields(node, ["type","label","patch"]) && label(node.label, 32) &&
        object(node.patch) && Object.keys(node.patch).length > 0 && validValues(controls, {...initial as Values, ...node.patch});
      case "Row":
      case "Stack": return fields(node, ["type","title","children"]) &&
        (node.title === undefined || label(node.title, 96)) && list(node.children, 1, 32, child => visit(child, depth + 1));
      default: return false;
    }
  }
  return v.layout === undefined || (visit(v.layout, 0) && ids.size === 0 && scopeSources(v.layout as CanvasLayout).size <= 4);
}

export function validPassage(v: unknown): v is Passage {
  return object(v) && Object.keys(v).length === 3 && Number.isSafeInteger(v.startFrame) &&
    Number.isSafeInteger(v.endFrame) && Number(v.startFrame) >= 0 && Number(v.endFrame) > Number(v.startFrame)
    && [44100,48000,96000].includes(v.sampleRate as number);
}
function feedback(v: Record<string, unknown>) {
  return (v.phase === "draft" || v.phase === "finished") && object(v.passages) &&
    Object.keys(v.passages).length <= 16 && Object.entries(v.passages).every(([key,p])=>id(key) && validPassage(p));
}
const uuid = (v: unknown) => typeof v === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(v);
const ordinal = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0;

export function validHistory(items: unknown, selected: unknown): boolean {
  const positive = (v:unknown) => Number.isSafeInteger(v) && Number(v) > 0;
  if (items === undefined) return selected === undefined;
  if (!Array.isArray(items) || items.length > historyLimit) return false;
  const seen = new Set<string>();
  for (const item of items) {
    if (!object(item) || !fields(item, ["id","take","round","label","note","variation"]) ||
      typeof item.id !== "string" || !uuid(item.id) || seen.has(item.id) ||
      !positive(item.take) || !positive(item.round) || !label(item.label, 128) ||
      (item.note !== undefined && (typeof item.note !== "string" || item.note.length > 128)) ||
      (item.variation !== undefined && !positive(item.variation))) return false;
    seen.add(item.id);
  }
  return selected === undefined || (typeof selected === "string" && seen.has(selected));
}

export function validSnapshot(v: unknown): v is CanvasSnapshot {
  if (!object(v) || !(v.phase === undefined && v.passages === undefined || feedback(v)) ||
      !validSpec(v) || !label(v.session) || !label(v.sourceHash, 80)) return false;
  return validValues(v.controls, v.values) && validValues(v.controls, v.kept, true) &&
    (v.variations === undefined || list(v.variations, 0, 12, item => object(item) && ordinal(item.number)
      && uuid(item.receipt) && validValues(v.controls, item.values)));
}

// Reading a receipt must not import or execute the score. Validate its shape
// here, then let the agent check source identity and the current control ranges.
export function validReceipt(v: unknown, project: string): boolean {
  if (!object(v) || !(v.version === 1 && Object.keys(v).length === 6 ||
      v.version === 2 && Object.keys(v).length === 8 && feedback(v) ||
      v.version === 3 && Object.keys(v).length === 9 && feedback(v) && v.phase === "finished" &&
        object(v.variation) && fields(v.variation, ["number","canvas","previous"]) && ordinal(v.variation.number) &&
        uuid(v.variation.canvas) && (v.variation.previous === undefined || uuid(v.variation.previous))) || v.project !== project ||
      typeof v.sourceHash !== "string" || !/^sha256:[a-f0-9]{64}$/.test(v.sourceHash) ||
      typeof v.updatedAt !== "string" || !Number.isFinite(Date.parse(v.updatedAt)) ||
      new Date(v.updatedAt).toISOString() !== v.updatedAt || !object(v.initial) || !object(v.kept)) return false;
  const {initial, kept} = v;
  const value = (x: unknown) => steps(x) || validRoll(x, 4) || (typeof x === "number" && Number.isFinite(x) && Math.abs(x) <= 1e6);
  return Object.keys(initial).length <= 32 && (v.phase === "draft" || Object.keys(kept).length > 0) &&
    (v.version !== 3 || Object.keys(initial).length === Object.keys(kept).length) &&
    Object.entries(initial).every(([key, x]) => id(key) && value(x)) &&
    Object.entries(kept).every(([key, x]) => Object.hasOwn(initial, key) && typeof x === typeof initial[key] && steps(x) === steps(initial[key]) && value(x));
}
