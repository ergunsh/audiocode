import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SOURCE_EXTENSIONS = [".ts", ".mts", ".cts", ".tsx", ".js", ".mjs", ".cjs", ".json"];
const MAX_WATCH_FILES = 2_048;
const MAX_SOURCE_BYTES = 2 * 1024 * 1024;

async function existingFile(candidate: string): Promise<string | undefined> {
  const attempts = extname(candidate) ? [candidate] : [candidate, ...SOURCE_EXTENSIONS.map((extension) => `${candidate}${extension}`), ...SOURCE_EXTENSIONS.map((extension) => resolve(candidate, `index${extension}`))];
  for (const attempt of attempts) {
    try {
      if ((await stat(attempt)).isFile()) return resolve(attempt);
    } catch {}
  }
  return undefined;
}

function localSpecifier(specifier: string, importer: string): string | undefined {
  if (specifier.startsWith("file:")) return fileURLToPath(specifier);
  if (specifier.startsWith("./") || specifier.startsWith("../")) return resolve(dirname(importer), specifier);
  if (isAbsolute(specifier)) return specifier;
  return undefined;
}

function importSpecifiers(source: string): string[] {
  const values = new Set<string>();
  const staticPattern = /(?:^|[;\n])\s*(?:import|export)\s+(?:[^"';]*?\s+from\s*)?["']([^"']+)["']/gm;
  const dynamicPattern = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const pattern of [staticPattern, dynamicPattern]) {
    for (const match of source.matchAll(pattern)) if (match[1]) values.add(match[1]);
  }
  return [...values];
}

async function enumerateRoot(root: string, ignoredRoot: string | undefined, files: Set<string>): Promise<void> {
  const pending = [resolve(root)];
  while (pending.length > 0 && files.size < MAX_WATCH_FILES) {
    const current = pending.pop()!;
    if (ignoredRoot && (current === ignoredRoot || relative(ignoredRoot, current).split(/[\\/]/)[0] !== "..")) continue;
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      const path = resolve(current, entry.name);
      if (entry.isDirectory()) pending.push(path);
      else if (entry.isFile()) files.add(path);
      if (files.size >= MAX_WATCH_FILES) break;
    }
  }
}

export async function discoverWatchFiles(
  entryPath: string,
  projectRoot: string,
  artifactRoot: string,
  explicitRoots: readonly string[],
): Promise<readonly string[]> {
  const files = new Set<string>();
  const pending = [resolve(entryPath)];
  while (pending.length > 0 && files.size < MAX_WATCH_FILES) {
    const path = pending.pop()!;
    if (files.has(path)) continue;
    files.add(path);
    let source: string;
    try {
      const info = await stat(path);
      if (!info.isFile() || info.size > MAX_SOURCE_BYTES || !SOURCE_EXTENSIONS.includes(extname(path))) continue;
      source = await readFile(path, "utf8");
    } catch { continue; }
    for (const specifier of importSpecifiers(source)) {
      const local = localSpecifier(specifier, path);
      if (!local) continue;
      const dependency = await existingFile(local);
      if (dependency && dependency !== artifactRoot && !relative(artifactRoot, dependency).startsWith("..")) continue;
      if (dependency && !files.has(dependency)) pending.push(dependency);
    }
  }
  for (const name of ["package.json", "tsconfig.json", "audiocode.config.ts", "audiocode.config.json"]) {
    const file = await existingFile(resolve(projectRoot, name));
    if (file) files.add(file);
  }
  files.add(resolve(artifactRoot, "manifest.lock"));
  for (const root of explicitRoots) {
    const path = resolve(projectRoot, root);
    try {
      const info = await stat(path);
      if (info.isFile()) files.add(path);
      else if (info.isDirectory()) await enumerateRoot(path, artifactRoot, files);
    } catch {
      files.add(path);
    }
  }
  return Object.freeze([...files].sort().slice(0, MAX_WATCH_FILES));
}
