import { readFileSync } from "node:fs";

/**
 * Optional JSON settings for the runtime entry points. Reads the `circeEnv`
 * object from `circe.settings.json` (or the file named by CIRCE_SETTINGS) and
 * fills in any CIRCE_* environment variable that is not already set, so env
 * always wins and nothing changes when the file is absent. Empty strings are
 * placeholders and are skipped.
 *
 *   { "circeEnv": { "CIRCE_SHIELD": "1", "CIRCE_LATENCY_BUDGET_MS": "4000" } }
 */
export function applySettingsEnv(
  file = process.env.CIRCE_SETTINGS ?? "circe.settings.json",
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return [];
  }
  const block = (parsed as { circeEnv?: unknown })?.circeEnv;
  if (!block || typeof block !== "object") return [];
  const applied: string[] = [];
  for (const [key, value] of Object.entries(block as Record<string, unknown>)) {
    if (!/^CIRCE_[A-Z0-9_]+$/.test(key)) continue;
    if (env[key] !== undefined) continue;
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") continue;
    if (value === "") continue; // empty placeholders in the example file mean "unset"
    env[key] = typeof value === "boolean" ? (value ? "1" : "0") : String(value);
    applied.push(key);
  }
  return applied;
}
