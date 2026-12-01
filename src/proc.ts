import { spawn } from "node:child_process";

export interface ProcResult {
  ok: boolean;
  detail?: string;
}

/**
 * Run a command to completion, capturing only its exit status. An optional
 * AbortSignal kills the child (used to cut playback off mid-line); an aborted
 * run resolves `{ ok: true, detail: "aborted" }`.
 */
export function runProcess(cmd: string, args: string[], stdin?: string, signal?: AbortSignal): Promise<ProcResult> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ ok: true, detail: "aborted" });
      return;
    }
    const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"] });
    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // already gone
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) resolve({ ok: true, detail: "aborted" });
      else resolve({ ok: false, detail: err.message });
    });
    child.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        resolve({ ok: true, detail: "aborted" });
        return;
      }
      resolve({ ok: code === 0, detail: code === 0 ? undefined : `exit ${code}` });
    });
    if (stdin !== undefined) child.stdin?.write(stdin);
    child.stdin?.end();
  });
}
