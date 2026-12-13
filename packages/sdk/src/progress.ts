// Shared by the local CLI, workspace coordinator and companion.
export const progressLifetimeMs = 120_000;
export type ProgressUpdate = { readonly phase: "working"; readonly message?: string } | { readonly phase: "ready" };
export type SongProgress = ProgressUpdate & { readonly expiresAt: number };

export function validProgressUpdate(value: unknown): value is ProgressUpdate {
  if (!value || typeof value !== "object" || !("phase" in value)) return false;
  if (value.phase === "ready") return !("message" in value);
  return value.phase === "working" && (!("message" in value) ||
    (typeof value.message === "string" && value.message.length <= 128 &&
      !!value.message.trim() && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(value.message)));
}
