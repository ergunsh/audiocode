import ts from "typescript";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { AudioCodeError } from "./units.js";

/** CLI-only typecheck using the toolchain bundled with the selected AudioCode. */
export function checkProject(configPath = "tsconfig.json", entry?: string): unknown {
  const path = resolve(configPath);
  const config = ts.readConfigFile(path, ts.sys.readFile);
  const format = (diagnostics: readonly ts.Diagnostic[]): string => ts.formatDiagnostics(diagnostics, {
    getCanonicalFileName: file => file,
    getCurrentDirectory: () => process.cwd(),
    getNewLine: () => "\n",
  });
  if (config.error) throw new AudioCodeError("TYPECHECK_CONFIG", format([config.error]));
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(path), { noEmit: true }, path);
  if (parsed.errors.length) throw new AudioCodeError("TYPECHECK_CONFIG", format(parsed.errors));
  // Keep project-specific type roots; add our bundled Node declarations without
  // requiring a second npm installation in every new music project.
  const require = createRequire(import.meta.url);
  const bundledTypes = dirname(dirname(require.resolve("@types/node/package.json")));
  parsed.options.typeRoots = [...new Set([...(ts.getEffectiveTypeRoots(parsed.options, ts.sys) ?? []), bundledTypes])];
  const program = ts.createProgram({ rootNames: parsed.fileNames, options: parsed.options,
    ...(parsed.projectReferences ? { projectReferences: parsed.projectReferences } : {}),
  });
  if (entry && !program.getSourceFile(entry)) {
    throw new AudioCodeError("TYPECHECK_CONFIG", `${path} does not include ${entry}`);
  }
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) throw new AudioCodeError("TYPECHECK_FAILED", format(diagnostics));
  return { ok: true, configPath: path, sourceFiles: parsed.fileNames.length };
}
