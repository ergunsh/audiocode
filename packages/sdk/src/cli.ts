#!/usr/bin/env node
import { agentGuidance } from "./agent-guidance.js";
import { agentSkill } from "./agent-skill.js";
import { checkProject } from "./project-check.js";
import { initializeProject } from "./project-init.js";
import { lookupAgentDocs } from "./agent-docs.js";
import { resolve } from "node:path";
import type { WorkspaceServer } from "./dev/workspace-server.js";
import { canvasFeedback } from "./dev/canvas-feedback.js";
import { validProgressUpdate } from "./progress.js";
import { inspectInstance, publishProgress, startOrReuseInstance } from "./dev/instance.js";
import { resolveProject } from "./project-loader.js";
import { build, manageCache, render } from "./runtime.js";
import { addStock, stockLibrary } from "./stock.js";
import { registry } from "./registry.js";
import { buildDsp } from "./dsp-build.js";
import { AudioCodeError, ms, sec } from "./units.js";

let activeDevServer: WorkspaceServer | undefined;

function splitArguments(argv: string[]): { positionals: string[]; flags: Map<string, string[]> } {
  const positionals: string[] = [];
  const flags = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith("--")) { positionals.push(argument); continue; }
    if (["--json", "--dry-run", "--no-open", "--no-install", "--resume", "--offline", "--yes", "--reuse", "--summary", "--finished", "--ack", "--done"].includes(argument)) { flags.set(argument, []); continue; }
    const value = argv[++index];
    if (value === undefined) throw new AudioCodeError("INVALID_COMMAND", `${argument} requires a value`);
    const values = flags.get(argument) ?? []; values.push(value); flags.set(argument, values);
  }
  return { positionals, flags };
}

function renderOptions(flags: Map<string, string[]>): Parameters<typeof render>[2] {
  const rangeText = flags.get("--range")?.[0];
  let range: ReturnType<typeof sec> | "all" | undefined;
  if (rangeText !== undefined) {
    if (rangeText === "all") range = "all";
    else {
      const match = /^seconds:([-+]?\d+(?:\.\d+)?)\.\.([-+]?\d+(?:\.\d+)?)$/.exec(rangeText);
      if (!match) throw new AudioCodeError("INVALID_TIME_RANGE", "v0.1 CLI ranges use all or seconds:<start>..<end>");
      range = sec(Number(match[1]), Number(match[2]));
    }
  }
  const sampleRate = flags.get("--sample-rate")?.[0] === undefined ? undefined : Number(flags.get("--sample-rate")![0]);
  const tailText = flags.get("--tail")?.[0];
  let tail: "truncate" | "auto" | ReturnType<typeof ms> | undefined;
  if (tailText !== undefined) {
    if (tailText === "truncate" || tailText === "auto") tail = tailText;
    else {
      const match = /^ms:([-+]?\d+(?:\.\d+)?)$/.exec(tailText);
      if (!match) throw new AudioCodeError("INVALID_RENDER_OPTIONS", "v0.3 CLI tails use truncate, auto, or ms:<duration>");
      tail = ms(Number(match[1]));
    }
  }
  return {
    ...(range ? { range } : {}),
    ...(flags.get("--quality")?.[0] ? { quality: flags.get("--quality")![0] as "preview" | "final" } : {}),
    ...(flags.get("--intent")?.[0] ? { intent: flags.get("--intent")![0] as "preview" | "analysis" | "inspection" | "export" } : {}),
    ...(flags.get("--seed")?.[0] ? { seed: Number(flags.get("--seed")![0]) } : {}),
    ...(sampleRate ? { sampleRate: sampleRate as 44100 | 48000 | 96000 } : {}),
    ...(flags.get("--encoding")?.[0] ? { encoding: flags.get("--encoding")![0] as "wav-f32" | "wav-pcm24" } : {}),
    ...(tail ? { tail } : {}),
  };
}

const commandUsage: Readonly<Record<string, string>> = {
  init: "audiocode init <folder> [--no-install] [--resume] [--offline] [--package tarball] [--yes] [--json]",
  docs: "audiocode docs [topic-or-export] [--json] | audiocode docs --search <text> [--json]",
  skill: "audiocode skill [install|check|remove <directory>] [--json]",
  guidance: "audiocode guidance [plan|apply|rollback] [directory] [--expect planId] [--skill directory] [--json]",
  cache: "audiocode cache [clean [--dry-run]] [--json]",
  check: "audiocode check [tsconfig.json] [--json]",
  dsp: "audiocode dsp <effect.rs> --params key[,key...] [--pages number] [--json]",
  build: "audiocode build [project.ts] [--json]",
  render: "audiocode render <target> [project.ts] [--intent preview|analysis|inspection|export] [--quality preview|final] [--encoding wav-f32|wav-pcm24] [--sample-rate 44100|48000|96000] [--range all|seconds:start..end] [--tail auto|truncate|ms:duration] [--seed integer] [--summary] [--json]",
  dev: "audiocode dev [file-or-directory] [--reuse] [--no-open] [--port number] [--watch path ...] [--json]",
  progress: 'audiocode progress ["short musical update" | --done] [--project project.ts] [--json]',
  canvas: "audiocode canvas [project.ts] [--session uuid] [--wait seconds] [--finished] [--ack] [--json]",
  "dev-status": "audiocode dev-status [file-or-directory] [--json]",
  "dev-attach": "audiocode dev-attach [file-or-directory] [--json]",
  samples: "audiocode samples stock [search words] | audiocode samples add <group-or-sound ...> [--project project.ts] | audiocode samples import <path.wav> --as <logical-name> [--project project.ts] [--json]",
};
function help(command?: string): unknown {
  if (command && !Object.hasOwn(commandUsage, command)) throw new AudioCodeError("INVALID_COMMAND", `unknown command: ${command}; use audiocode --help`);
  return { ok: true, command: command ?? null,
    ...(command ? { usage: commandUsage[command] } : { usage: "audiocode <command> [options]", commands: commandUsage }),
    ...(command === "dsp" ? {
      experimental: true,
      guidance: "Experimental. Compiling a processor requires rustc with the wasm32-unknown-unknown target. Run audiocode docs dsp --json for setup and playable examples.",
    } : {
      guidance: "Use audiocode docs --json for installed topics and recipes. Help never evaluates a project, starts a server or creates files.",
    }),
  };
}
function renderSummary(result: Awaited<ReturnType<typeof render>>): unknown {
  const m = result.measurements;
  return { summary: true, path: result.path, manifestPath: result.manifestPath,
    target: result.target, renderHash: result.renderHash, nativePcmHash: result.nativePcmHash,
    encodedFileHash: result.encodedFileHash, cached: result.cached,
    reproducibility: result.reproducibility, temporalAccuracy: result.temporalAccuracy,
    diagnostics: result.diagnostics, wallClockMs: result.wallClockMs,
    measurements: { detail: m.detail, peak: m.peak, clipping: m.clipping, crestFactor: m.crestFactor,
      ...(m.detail === "full" ? { loudness: { integrated: m.loudness.integrated, range: m.loudness.range },
        stereo: m.stereo, transients: { count: m.transients.count, densityPerSecond: m.transients.densityPerSecond } } : {}),
    },
  };
}

async function main(): Promise<unknown> {
  const command = process.argv[2];
  const args = process.argv.slice(3);
  if (!command || command === "--help" || command === "-h") return help();
  if (command === "help") {
    const topics = args.filter(arg => arg !== "--json");
    if (topics.length > 1) throw new AudioCodeError("INVALID_COMMAND", "audiocode help [command] [--json]");
    return help(topics[0]);
  }
  if (args.includes("--help") || args.includes("-h")) return help(command);
  const { positionals, flags } = splitArguments(process.argv.slice(3));
  if (command === "dsp") {
    if (positionals.length !== 1 || !flags.has("--params") || [...flags.keys()].some(k => !["--params","--pages","--json"].includes(k))
      || [...flags.values()].some(v => v.length > 1)) throw new AudioCodeError("INVALID_COMMAND", commandUsage.dsp!);
    return buildDsp(positionals[0]!, flags.get("--params")![0]!, Number(flags.get("--pages")?.[0] ?? 4));
  }
  if (command === "guidance") {
    if (positionals.length > 2 || [...flags.keys()].some(flag => !["--json", "--expect", "--skill"].includes(flag)) || [...flags.values()].some(values => values.length > 1)) throw new AudioCodeError("INVALID_COMMAND", "audiocode guidance [plan|apply|rollback] [project-directory] [--expect planId] [--skill directory] [--json]");
    return agentGuidance(positionals[0], positionals[1], { ...(flags.get("--expect")?.[0] ? { expected: flags.get("--expect")![0] } : {}), ...(flags.get("--skill")?.[0] ? { skill: flags.get("--skill")![0] } : {}) });
  }
  if (command === "skill") {
    if (positionals.length > 2 || [...flags.keys()].some(flag => flag !== "--json")) throw new AudioCodeError("INVALID_COMMAND", "audiocode skill [install|check|remove <directory>] [--json]");
    return agentSkill(positionals[0], positionals[1]);
  }
  if (command === "init") {
    if (positionals.length !== 1 || [...flags.keys()].some(flag => !["--json", "--no-install", "--resume", "--offline", "--yes", "--package"].includes(flag))) throw new AudioCodeError("INVALID_COMMAND", "audiocode init <folder> [--no-install] [--resume] [--offline] [--package tarball] [--yes] [--json]");
    return initializeProject(positionals[0]!, { noInstall: flags.has("--no-install"), resume: flags.has("--resume"), offline: flags.has("--offline"), ...(flags.get("--package")?.[0] ? { packagePath: flags.get("--package")![0] } : {}) });
  }
  if (command === "docs") {
    if (positionals.length > 1 || [...flags.keys()].some(flag => !["--json", "--search"].includes(flag))) throw new AudioCodeError("INVALID_COMMAND", "audiocode docs [topic-or-symbol] [--search text] [--json]");
    return lookupAgentDocs(positionals[0], flags.get("--search")?.[0]);
  }
  if (command === "cache") {
    const clean = positionals[0] === "clean";
    if (positionals.length !== Number(clean) || [...flags.keys()].some(key => key !== "--json" && !(clean && key === "--dry-run"))) {
      throw new AudioCodeError("INVALID_COMMAND", commandUsage.cache!);
    }
    const dry = flags.has("--dry-run");
    const report = await manageCache(process.cwd(), !clean ? "inspect" : dry ? "dry-run" : "clean");
    if (flags.has("--json")) return report;
    const size = (n: number) => n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(1)} MiB`;
    const summary = !clean
      ? `${size(report.bytesBefore)} in managed objects. Renders use ${size(report.renderBytes)} of ${size(report.renderLimitBytes)}.\nRun audiocode cache clean --dry-run to preview cleanup.`
      : dry ? `Would remove ${size(report.selectedBytes)}. No files changed.`
      : `Removed ${size(report.removedBytes)}. ${size(report.bytesAfter)} remaining.`;
    return [report.directory, summary, ...(report.skippedBusy ? [`Skipped ${report.skippedBusy} busy or changed objects.`] : [])].join("\n");
  }
  if (command === "check") {
    if (positionals.length > 1 || [...flags.keys()].some(flag => flag !== "--json")) throw new AudioCodeError("INVALID_COMMAND", "audiocode check [tsconfig.json] [--json]");
    return checkProject(positionals[0]);
  }
  if (command === "build") return build((await resolveProject(positionals[0])).project);
  if (command === "render") {
    const target = positionals[0];
    if (!target) throw new AudioCodeError("INVALID_COMMAND", "audiocode render requires a target");
    const { project } = await resolveProject(positionals[1]);
    const result = await render(project, target, renderOptions(flags));
    return flags.has("--summary") ? renderSummary(result) : result;
  }
  if (command === "progress") {
    const file = flags.get("--project")?.[0];
    const message = positionals[0];
    const update = flags.has("--done") ? { phase: "ready" } :
      { phase: "working", ...(message === undefined ? {} : { message }) };
    if (positionals.length > (flags.has("--done") ? 0 : 1) ||
        [...flags].some(([flag, values]) => !["--done", "--json", "--project"].includes(flag) || values.length > 1) ||
        (flags.has("--project") && (!file || file.startsWith("--"))) || !validProgressUpdate(update)) {
      throw new AudioCodeError("INVALID_COMMAND", commandUsage.progress! + " (one line, 1–128 characters if supplied)");
    }
    return publishProgress(file ?? "audiocode.project.ts", update);
  }
  if (command === "canvas") {
    if (positionals.length > 1 || [...flags].some(([flag, values]) => !["--json", "--session", "--wait", "--finished", "--ack"].includes(flag) || values.length > 1)) {
      throw new AudioCodeError("INVALID_COMMAND", commandUsage.canvas!);
    }
    return canvasFeedback(positionals[0], flags.get("--session")?.[0], flags.get("--wait")?.[0], performance.timeOrigin, flags.has("--finished"), flags.has("--ack"));
  }
  if (command === "dev-status" || command === "dev-attach") {
    if (positionals.length > 1 || [...flags.keys()].some(flag => flag !== "--json")) throw new AudioCodeError("INVALID_COMMAND", `${command} [file-or-directory] [--json]`);
    return inspectInstance({ ...(positionals[0] ? { path: positionals[0] } : {}) }, command === "dev-attach");
  }
  if (command === "dev") {
    const path = resolve(positionals[0] ?? process.cwd());
    const portText = flags.get("--port")?.[0];
    const port = portText === undefined ? undefined : Number(portText);
    const instance = await startOrReuseInstance({
      path,
      ...(flags.has("--watch") ? { watchRoots: flags.get("--watch")! } : {}),
      reuse: flags.has("--reuse"),
      ...(port === undefined ? {} : { port }),
      open: !flags.has("--no-open"),
    });
    activeDevServer = instance.server;
    if (!activeDevServer) return instance.result;
    const shutdown = (): void => {
      const server = activeDevServer;
      activeDevServer = undefined;
      if (server) void server.close().catch((error) => console.error(JSON.stringify({
        ok: false,
        error: { code: "DEV_SERVER_SHUTDOWN_FAILED", message: error instanceof Error ? error.message : String(error) },
      })));
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
    return instance.result;
  }
  if (command === "samples" && (positionals[0] === "stock" || positionals[0] === "add")) {
    const add = positionals[0] === "add";
    if ([...flags].some(([key, values]) => key !== "--json" && !(add && key === "--project" && values.length === 1 && values[0]))) {
      throw new AudioCodeError("INVALID_COMMAND", commandUsage.samples!);
    }
    if (!add) return stockLibrary(positionals.slice(1));
    const file = flags.get("--project")?.[0];
    return addStock(file ? resolve(file, "..") : process.cwd(), positionals.slice(1));
  }
  if (command === "samples" && positionals[0] === "import") {
    const source = positionals[1]; const logicalName = flags.get("--as")?.[0];
    if (!source || !logicalName) throw new AudioCodeError("INVALID_COMMAND", "audiocode samples import <path> --as <logical-name>");
    const projectPath = flags.get("--project")?.[0];
    const root = projectPath ? resolve(projectPath, "..") : process.cwd();
    return registry(root).import(source, { as: logicalName });
  }
  throw new AudioCodeError("INVALID_COMMAND", "supported commands: init, docs, skill, guidance, cache, check, dsp, build, render, dev, progress, canvas, dev-status, dev-attach, samples stock/add/import");
}

try {
  const result = await main();
  console.log(typeof result === "string" ? result : JSON.stringify(result));
} catch (error) {
  const failure = error instanceof AudioCodeError ? error : new AudioCodeError("INTERNAL_ERROR", error instanceof Error ? error.message : String(error));
  console.log(JSON.stringify({ ok: false, error: { code: failure.code, message: failure.message, details: failure.details } }));
  process.exitCode = 1;
}
