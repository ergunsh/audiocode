import { readFile, readdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { semanticHash } from "./canonical.js";
import { stockRecipes } from "./stock.js";
import { AudioCodeError } from "./units.js";

interface Family {
  id: string;
  experimental?: boolean;
  summary: string;
  topic: string;
  examples: string[];
  symbols: string[];
}
interface SymbolRecord { name: string; family: string; declaration: string; signature: string }
interface DocsIndex { schemaVersion: 1; packageVersion: string; buildIdentity: string; families: Family[] }
interface DocsManifest {
  schemaVersion: 1;
  packageVersion: string;
  buildIdentity: string;
  docIdentity: string;
  files: Record<string, string>;
}
const here = dirname(fileURLToPath(import.meta.url));
const docsRoot = resolve(here, "agent-docs");
// Keep alternate names searchable without putting toolchains in the topic summaries.
const searchTerms: Record<string, readonly string[]> = {
  dsp: ["custom effects", "custom audio effects", "custom processors", "custom DSP", "custom distortion",
    "custom tape saturation", "Rust", "WebAssembly", "Wasm", "Glasshouse", "Double Take"],
  panels: ["custom panels", "HTML panels", "custom UI", "CanvasPanel", "panel bindings"],
};
const safePath = (path: string): boolean => /^[A-Za-z0-9_.\/-]+$/.test(path)
  && !path.startsWith("/") && !path.split("/").some(part => part === ".." || part === "");

/** Non-audio build identity. Uses the same canonical hash owner as every SDK hash. */
export async function agentBuildIdentity(root = here): Promise<string> {
  const names = (await readdir(root, { recursive: true })).filter(name =>
    !name.startsWith("agent-docs/") && (name.endsWith(".js") || name.endsWith(".d.ts") || name === "voice-capabilities.json" || name === "stock.json")).sort();
  return semanticHash(await Promise.all(names.map(async name => [name, semanticHash(await readFile(resolve(root, name), "utf8"))])));
}

export async function readAgentDocs(): Promise<{ index: DocsIndex; manifest: DocsManifest; symbols: SymbolRecord[]; root: string }> {
  let manifest: DocsManifest;
  try { manifest = JSON.parse(await readFile(resolve(docsRoot, "manifest.json"), "utf8")) as DocsManifest; }
  catch { throw new AudioCodeError("DOCS_MISSING", "installed guidance is missing or unreadable; reinstall the complete matching AudioCode package"); }
  try {
    if (manifest.schemaVersion !== 1 || typeof manifest.files !== "object" || manifest.files === null
      || Array.isArray(manifest.files) || typeof manifest.packageVersion !== "string"
      || typeof manifest.buildIdentity !== "string" || typeof manifest.docIdentity !== "string") throw new Error("invalid manifest schema");
    const files = Object.entries(manifest.files);
    if (!["index.json", "symbols.json", "README.md"].every(path => Object.hasOwn(manifest.files, path))) throw new Error("missing required manifest members");
    if (files.length < 3 || files.length > 512 || files.some(([path, hash]) => !safePath(path) || typeof hash !== "string")) throw new Error("invalid document file inventory");
    for (const [path, hash] of files) {
      if (semanticHash(await readFile(resolve(docsRoot, path), "utf8")) !== hash) throw new Error(`document checksum mismatch: ${path}`);
    }
    if (semanticHash(manifest.files) !== manifest.docIdentity) throw new Error("invalid document identity");
    const index = JSON.parse(await readFile(resolve(docsRoot, "index.json"), "utf8")) as DocsIndex;
    const symbols = JSON.parse(await readFile(resolve(docsRoot, "symbols.json"), "utf8")) as SymbolRecord[];
    if (index.schemaVersion !== 1 || index.packageVersion !== manifest.packageVersion || index.buildIdentity !== manifest.buildIdentity
      || !Array.isArray(index.families) || !Array.isArray(symbols)) throw new Error("invalid index schema");
    const ids = new Set<string>();
    for (const family of index.families) {
      if (typeof family.id !== "string" || ids.has(family.id) || typeof family.summary !== "string"
        || (family.experimental !== undefined && typeof family.experimental !== "boolean")
        || !Array.isArray(family.symbols) || !family.symbols.every(name => typeof name === "string")
        || !Array.isArray(family.examples) || ![family.topic, ...family.examples].every(path => typeof path === "string" && Object.hasOwn(manifest.files, path))) throw new Error("invalid family schema");
      ids.add(family.id);
    }
    const names = new Set<string>();
    for (const symbol of symbols) {
      if (typeof symbol.name !== "string" || names.has(symbol.name) || !ids.has(symbol.family)
        || typeof symbol.signature !== "string" || !safePath(symbol.declaration)) throw new Error("invalid symbol schema");
      names.add(symbol.name);
    }
    const pkg = JSON.parse(await readFile(resolve(here, "../package.json"), "utf8")) as { version?: string };
    if (pkg.version !== manifest.packageVersion || await agentBuildIdentity() !== manifest.buildIdentity) {
      throw new AudioCodeError("DOCS_MISMATCH", "installed SDK and guidance identities differ; reinstall the same complete package before authoring");
    }
    return { index, manifest, symbols, root: docsRoot };
  } catch (error) {
    if (error instanceof AudioCodeError) throw error;
    throw new AudioCodeError("DOCS_INVALID", `installed guidance is invalid: ${error instanceof Error ? error.message : String(error)}; reinstall the complete package`);
  }
}

export async function lookupAgentDocs(topic?: string, search?: string): Promise<unknown> {
  if ((topic?.length ?? 0) > 200 || (search?.length ?? 0) > 200 || (topic !== undefined && search !== undefined)) {
    throw new AudioCodeError("INVALID_COMMAND", "use docs [topic-or-symbol] or docs --search <text>, with at most 200 characters");
  }
  const { index, manifest, symbols, root } = await readAgentDocs();
  const identity = { schemaVersion: 1, packageVersion: manifest.packageVersion, buildIdentity: manifest.buildIdentity, docIdentity: manifest.docIdentity };
  if (search !== undefined) {
    const query = search.trim().toLowerCase();
    const recipes = stockRecipes.filter(r => `${r.title} ${r.tags}`.toLowerCase().includes(query));
    // A named topic or API should precede an incidental match in a recipe's tags.
    const topics = index.families.flatMap(f => {
      if (f.id === query) return [{ family: f, rank: 0 }];
      if (`${f.id} ${f.summary} ${f.symbols.join(" ")}`.toLowerCase().includes(query)) return [{ family: f, rank: 1 }];
      if (searchTerms[f.id]?.some(term => term.toLowerCase().includes(query))) return [{ family: f, rank: 2 }];
      if (recipes.some(r => f.examples.includes(`recipes/${r.file}`))) return [{ family: f, rank: 3 }];
      return [];
    }).sort((a, b) => a.rank - b.rank);
    const matches = [
      ...topics.map(({ family: f }) => ({ kind: "topic", name: f.id, summary: f.summary, ...(f.experimental && { experimental: true }) })),
      ...symbols.filter(s => s.name.toLowerCase().includes(query)).map(s => ({ kind: "symbol", name: s.name, family: s.family })),
    ];
    return { ok: true, ...identity, matches: matches.slice(0, 20), total: matches.length, truncated: matches.length > 20 };
  }
  if (!topic) {
    // Only list standalone recipes here. Multi-file projects need their guide's copy instructions.
    const families = index.families.map(f => ({ ...f, examples: f.examples.filter(path => dirname(path) === "recipes") }));
    return { ok: true, ...identity, root, entry: resolve(root, "README.md"), index: { ...index, families } };
  }
  const family = index.families.find(f => f.id === topic);
  if (family) return { ok: true, ...identity, ...family, path: resolve(root, family.topic), content: await readFile(resolve(root, family.topic), "utf8"), examples: family.examples.map(path => resolve(root, path)) };
  const symbol = symbols.find(s => s.name === topic);
  if (symbol) {
    const owner = index.families.find(f => f.id === symbol.family)!;
    return { ok: true, ...identity, ...symbol, ...(owner.experimental && {experimental: true}),
      declarationPath: resolve(here, symbol.declaration), guidance: resolve(root, owner.topic),
      note: "Declaration presence does not override the installed topic's supported-option limits." };
  }
  throw new AudioCodeError("DOCS_NOT_FOUND", `unknown installed topic or export: ${topic}; run audiocode docs --search <text>, or audiocode docs limitations`);
}
