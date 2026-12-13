import { resolve } from "node:path";

/** Non-semantic capability roots supplied by the benchmark runner. */
export function benchmarkContext(defaultProjectRoot: string): {
  readonly projectRoot: string;
  readonly artifactRoot: string;
} {
  const projectRoot = resolve(process.env.AUDIOCODE_BENCH_PROJECT_ROOT ?? defaultProjectRoot);
  return {
    projectRoot,
    artifactRoot: resolve(process.env.AUDIOCODE_BENCH_ARTIFACT_ROOT ?? resolve(projectRoot, ".audio")),
  };
}
