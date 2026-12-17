import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolve } from "node:path";

interface StartedDev {
  readonly child: ChildProcessWithoutNullStreams;
  readonly startup: { ok: true; url: string; projectPath: string; pid: number };
  readonly stdoutLines: string[];
  readonly stderrLines: string[];
}

export async function startDev(
  projectPath: string,
  port?: number,
  cliPath = resolve("tests/support/dev-server.mjs"),
  environment: NodeJS.ProcessEnv = {},
  extraArgs: readonly string[] = [],
): Promise<StartedDev> {
  const args = [cliPath, "dev", projectPath, "--no-open", "--json", ...extraArgs];
  if (port !== undefined) args.push("--port", String(port));
  const child = spawn(process.execPath, args, {
    stdio: "pipe",
    env: { ...process.env, ...environment },
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  child.stderr.on("data", (chunk: string) => stderrLines.push(...chunk.split("\n").filter(Boolean)));
  const startup = await new Promise<StartedDev["startup"]>((resolveStartup, reject) => {
    const timeout = setTimeout(() => reject(new Error(`dev startup timed out: ${stderrLines.join("\n")}`)), 10_000);
    let pending = "";
    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines.filter(Boolean)) {
        stdoutLines.push(line);
        const value = JSON.parse(line) as StartedDev["startup"] | { ok: false; error: { message: string } };
        clearTimeout(timeout);
        if (!value.ok) reject(new Error(value.error.message));
        else resolveStartup(value);
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`dev exited before startup with ${code}: ${stderrLines.join("\n")}`));
    });
  });
  return { child, startup, stdoutLines, stderrLines };
}

export async function stopDev(started: StartedDev): Promise<void> {
  const exited = new Promise<void>((resolveExit, reject) => {
    const timeout = setTimeout(() => reject(new Error(`dev did not stop: ${started.stderrLines.join("\n")}`)), 5_000);
    started.child.once("exit", () => { clearTimeout(timeout); resolveExit(); });
  });
  started.child.kill("SIGINT");
  await exited;
}
