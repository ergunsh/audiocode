import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { binaryHash } from "./canonical.js";
import { registry } from "./registry.js";
import sounds from "./stock.json" with { type: "json" };
import { AudioCodeError } from "./units.js";

const here = dirname(fileURLToPath(import.meta.url));
const directory = resolve(here, "../stock");
const groups = [...new Set(sounds.map(sound => sound.name.split("/")[0]!))];

// A search can lead directly to an editable score, even without importing a kit.
export const stockRecipes = [
  { title: "Hammer · layered kick", file: "hammer.ts", tags: "ingredients club hard techno kick hardtechno industrial rumble punch offbeat bass tail" },
  { title: "Rivet · pitched tail", file: "rivet.ts", tags: "ingredients club gabber kick hardcore hardstyle distorted distortion pitch dive rasp attack tail" },
  { title: "Metal and wood", file: "percussion.ts", tags: "ingredients percussion breakbeat sub bass snare hat metallic noise wire steel" },
  { title: "Side Street", file: "stock.ts", tags: "club hands keys bass tone air piano house jazz sax" },
  { title: "Neap Tide", file: "tide.ts", tags: "dust hands keys bass tone air ambient downtempo piano harp" },
];

export function stockLibrary(query: string[]) {
  const words = query.join(" ").toLowerCase().split(/[\s-]+/);
  const matches = (text: string) => words.every(word => text.toLowerCase().includes(word));
  const recipes = stockRecipes.filter(r => matches(r.title + " " + r.tags))
    .map(({ title, file }) => ({ title, path: resolve(here, "agent-docs/recipes", file) }));
  return { ok: true, directory, browser: resolve(here, "stock.html"), groups, recipes,
    sounds: sounds.filter(s => matches([s.name, s.description, s.rootNote, ...s.tags ?? []].join(" ")))
      .map(({ name, description, rootNote, tags }) => ({ name, description, rootNote, tags })) };
}

export async function addStock(root: string, selectors: string[]) {
  if (!selectors.length) throw new AudioCodeError("INVALID_COMMAND", "Choose a group or sound from audiocode samples stock");
  for (const selector of selectors) {
    if (!groups.includes(selector) && !sounds.some(sound => sound.name === selector)) {
      throw new AudioCodeError("MISSING_SAMPLE", `Unknown stock sound or group: ${selector}. Run audiocode samples stock.`);
    }
  }
  const selected = sounds.filter(({ name }) => selectors.includes(name) || selectors.includes(name.split("/")[0]!));
  const project = registry(root);
  const existing = (await project.entries()).samples;
  // Check the whole selection before importing. A project may already own a name.
  for (const { name, sha256 } of selected) {
    if (existing[name] && existing[name].sourceHash !== "sha256:" + sha256) {
      throw new AudioCodeError("SAMPLE_CONFLICT", `Preserved project sample ${name}. Use samples import with another name.`);
    }
    const path = resolve(directory, name + ".wav");
    const bytes = await readFile(path).catch(() => undefined);
    if (!bytes || binaryHash(bytes) !== "sha256:" + sha256) {
      throw new AudioCodeError("STOCK_INVALID", `Missing or changed stock recording: ${name}. Reinstall the matching AudioCode package.`);
    }
  }
  // The native importer owns both the decoded audio and the project lockfile.
  // Import serially and allow repeat requests to restore a missing asset object.
  const added = [];
  for (const { name, rootNote } of selected) {
    await project.import(resolve(directory, name + ".wav"), { as: name });
    const options = rootNote ? `, { rootNote: pitch("${rootNote}") }` : "";
    added.push({ name, rootNote, player: `player(sample("${name}")${options})` });
  }
  return { ok: true, added };
}
