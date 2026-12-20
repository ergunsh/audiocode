import type { CanvasSpec, Values } from "../canvas.js";
import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { BuildResult, DevRenderPlan, PreparedProject } from "../runtime.js";
import { AudioCodeError } from "../units.js";

const childPath = fileURLToPath(new URL("./evaluate-child.js", import.meta.url));
const forkEvaluator = () => fork(childPath, [], {execArgv:[],stdio:["ignore","ignore","ignore","ipc"]});

// A standby has never imported a score. It can be consumed only once.
export function warmEvaluator() {
  const child = forkEvaluator();
  let available = true;
  const discard = () => {
    if (!available) return;
    available = false;
    child.kill("SIGKILL");
  };
  child.once("error", discard);
  child.send("warm", error => { if (error) discard(); });
  return {
    close: discard,
    take() {
      if (!available || !child.connected || child.killed) return;
      available = false;
      child.off("error", discard);
      return child;
    },
  };
}

export interface EvaluatedProject {
  readonly songTitle?: string;
  readonly takeNote?: string;
  readonly canvas?: CanvasSpec;
  readonly provenancePath: string;
  readonly path: string;
  readonly prepared: PreparedProject;
  readonly build: BuildResult;
  readonly plan: DevRenderPlan;
  readonly watchFiles: readonly string[];
}

interface ChildFailure {
  readonly ok: false;
  readonly error: { readonly code: string; readonly message: string; readonly details?: Readonly<Record<string, unknown>> };
}

// One cancellable process per active Canvas. The workspace still controls
// concurrency. The server never imports the project's user code.
export class EvaluationSession {
  onPublished?: ((prepared:PreparedProject)=>void) | undefined;
  #child?: ChildProcess | undefined;
  #timer?: NodeJS.Timeout | undefined;
  #cancel?: (() => void) | undefined;
  #selection?: string;

  close() {
    if (this.#cancel) this.#cancel();
    else this.#dispose();
  }

  #dispose() {
    clearTimeout(this.#timer);
    this.#child?.kill("SIGKILL");
    this.#child = undefined;
  }

  run(projectPath:string, watchRoots:readonly string[], signal?:AbortSignal, preview?:Values, fresh?:ChildProcess) {
    clearTimeout(this.#timer);
    const selection = JSON.stringify([projectPath, watchRoots]);
    if (!preview || this.#cancel || this.#selection !== selection) this.close();
    this.#selection = selection;
    const child = this.#child ?? fresh ?? forkEvaluator();
    if (!this.#child) {
      this.#child = child;
      child.once("exit",()=>{ if (this.#child === child) this.#child = undefined; });
    }
    return new Promise<EvaluatedProject>((resolve,reject) => {
      const finish = (error?:AudioCodeError, result?:EvaluatedProject) => {
        if (this.#cancel !== cancel) return;
        this.#cancel = undefined;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", cancel);
        child.off("error",failed).off("exit",exited).off("message",reply);
        if (error || !result?.canvas) this.#dispose();
        else {
          this.#timer = setTimeout(()=>this.close(), 90_000);
          this.#timer.unref();
        }
        if (error) reject(error); else resolve(result!);
      };
      const failed = (err:Error) => finish(new AudioCodeError("PROJECT_EVALUATION_FAILED",err.message));
      const exited = () => failed(new Error("project evaluation exited without a result"));
      const cancel = () => finish(new AudioCodeError("CANCELLED","project evaluation was superseded"));
      const reply = (raw: unknown) => {
        try {
          if ((preview || this.onPublished) && raw && typeof raw === "object" && "published" in raw) {
            this.onPublished?.(raw.published as PreparedProject);
            return;
          }
          if (typeof raw !== "string" || Buffer.byteLength(raw)>2*1024*1024) throw Error("invalid evaluation response");
          const value = JSON.parse(raw) as ChildFailure | ({ok:true} & EvaluatedProject);
          if (!value.ok) return finish(new AudioCodeError(value.error.code,value.error.message,value.error.details));
          const {ok:_ok,...evaluated}=value;
          finish(undefined,evaluated);
        } catch (error) { failed(error as Error); }
      };
      const timeout = setTimeout(()=>finish(new AudioCodeError("PROJECT_EVALUATION_TIMEOUT","project evaluation exceeded 10 seconds")),10_000);
      this.#cancel = cancel;
      child.once("error",failed).once("exit",exited).on("message",reply);
      if (signal?.aborted) return cancel();
      signal?.addEventListener("abort",cancel,{once:true});
      child.send({projectPath,watchRoots,preview,publishSource:!!this.onPublished},error=>{ if(error) failed(error); });
    });
  }
}

export async function evaluateProject(
  projectPath: string,
  watchRoots: readonly string[],
  signal?: AbortSignal,
  preview?: Values,
  session?: EvaluationSession,
): Promise<EvaluatedProject> {
  const owner = session ?? new EvaluationSession();
  try { return await owner.run(projectPath,watchRoots,signal,preview); }
  finally { if (!session) owner.close(); }
}
