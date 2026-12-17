import type { RenderOptions } from "./runtime.js";
import { AudioCodeError, ms, sec } from "./units.js";

export const renderUsage = "audiocode render <target> [project.ts] [--intent preview|analysis|export] [--encoding wav-f32|wav-pcm24] [--sample-rate 44100|48000|96000] [--range all|seconds:start..end] [--tail auto|truncate|ms:duration] [--seed integer] [--summary] [--json]";
export const renderGuidance = "Preview gives basic measurements by default. Analysis records full measurements and taps. Export enforces the ceiling and gives full measurements. Choose --encoding wav-pcm24 for a 24-bit WAV. The CLI accepts --intent inspection as an alias for analysis. Omit --quality preview|final to select final for export and preview otherwise.";

function choice<const T extends string>(flag: string, value: string, choices: readonly T[]): T {
  const match = choices.find(option => option === value);
  if (!match) throw new AudioCodeError("INVALID_RENDER_OPTIONS", `${flag} requires ${choices.join(" or ")}`);
  return match;
}

// Match the native renderer's nearest-even frame boundaries for partial requests.
function frame(seconds: number, sampleRate: number): number {
  const position = seconds * sampleRate;
  const lower = Math.floor(position);
  return position - lower === 0.5 && lower % 2 === 0 ? lower : Math.round(position);
}

function parseRange(value: string, sampleRate: number) {
  if (value === "all") return value;
  const match = /^seconds:([+]?\d+(?:\.\d+)?)\.\.([+]?\d+(?:\.\d+)?)$/.exec(value);
  const start = Number(match?.[1]), end = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(frame(end, sampleRate)) || frame(start, sampleRate) >= frame(end, sampleRate)) {
    throw new AudioCodeError("INVALID_TIME_RANGE", "--range requires all or seconds:start..end with nonnegative bounds spanning at least one frame");
  }
  return sec(start, end);
}

function parseTail(value: string) {
  if (value === "auto" || value === "truncate") return value;
  const match = /^ms:([+]?\d+(?:\.\d+)?)$/.exec(value);
  if (!match || Number(match[1]) > 3_600_000) {
    throw new AudioCodeError("INVALID_RENDER_OPTIONS", "--tail requires auto, truncate or ms:duration between 0 and 3600000");
  }
  return ms(Number(match[1]));
}

// Validate the entire request before resolveProject can execute user code.
export function parseRenderArguments(args: readonly string[]) {
  const positionals: string[] = [];
  const seen = new Set<string>();
  const options: { -readonly [K in keyof RenderOptions]: RenderOptions[K] } = {};
  let range: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (!flag.startsWith("-")) {
      positionals.push(flag);
      continue;
    }
    if (seen.has(flag)) throw new AudioCodeError("INVALID_COMMAND", `duplicate render flag: ${flag}`);
    seen.add(flag);
    const readValue = () => {
      const value = args[++index];
      if (value === undefined || value.startsWith("--")) throw new AudioCodeError("INVALID_COMMAND", `${flag} requires a value`);
      return value;
    };
    switch (flag) {
      case "--json": case "--summary": break;
      case "--quality": options.quality = choice(flag, readValue(), ["preview", "final"]); break;
      case "--intent": options.intent = choice(flag, readValue(), ["preview", "analysis", "inspection", "export"]); break;
      case "--encoding": options.encoding = choice(flag, readValue(), ["wav-f32", "wav-pcm24"]); break;
      case "--sample-rate": {
        const value = readValue();
        const rate = Number(value);
        if (!/^\d+$/.test(value) || (rate !== 44100 && rate !== 48000 && rate !== 96000)) {
          throw new AudioCodeError("INVALID_RENDER_OPTIONS", "--sample-rate requires 44100, 48000 or 96000");
        }
        options.sampleRate = rate;
        break;
      }
      case "--seed": {
        const value = readValue();
        if (!/^[+-]?\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
          throw new AudioCodeError("INVALID_RENDER_OPTIONS", "--seed requires a safe integer");
        }
        options.seed = Number(value);
        break;
      }
      case "--range": range = readValue(); break;
      case "--tail": options.tail = parseTail(readValue()); break;
      default: throw new AudioCodeError("INVALID_COMMAND", `unknown render flag: ${flag}`);
    }
  }
  const [target, projectPath] = positionals;
  if (!target?.trim() || positionals.length > 2 || projectPath?.trim() === "") throw new AudioCodeError("INVALID_COMMAND", renderUsage);
  if (options.intent === "export" && options.quality === "preview") {
    throw new AudioCodeError("INVALID_RENDER_OPTIONS", "export intent requires final quality");
  }
  if (range !== undefined) options.range = parseRange(range, options.sampleRate ?? 48000);
  return { target, projectPath, options, summary: seen.has("--summary") };
}
