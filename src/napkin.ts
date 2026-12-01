import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * data/napkin.md — a running "mistakes I should not repeat" file (idea credit:
 * Napkin). Corrections are one-line bullets added by the streamer (CLI, POST
 * /napkin, dashboard) or by Circe herself through the `napkin_add` tool. The
 * newest entries are read into her context every session as a bounded
 * `[NAPKIN]` block, so a correction sticks without touching the persona.
 */
export const NAPKIN_HEADER = "# Napkin — corrections Circe should remember\n\n";

export interface NapkinEntry {
  date: string;
  text: string;
}

/** Normalize a correction to one bounded line. */
export function cleanCorrection(text: string, max = 300): string {
  return String(text ?? "")
    .replace(/[\r\n]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

export function readNapkinEntries(file: string): NapkinEntry[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: NapkinEntry[] = [];
  for (const line of raw.split("\n")) {
    const match = /^- (?:\[(\d{4}-\d{2}-\d{2})\]\s*)?(.+)$/.exec(line.trim());
    if (match) out.push({ date: match[1] ?? "", text: match[2].trim() });
  }
  return out;
}

/**
 * Append a correction (deduped, case-insensitive). Returns the entry, or null
 * when the text was empty or already on the napkin.
 */
export function addCorrection(file: string, text: string, now = new Date()): NapkinEntry | null {
  const clean = cleanCorrection(text);
  if (!clean) return null;
  if (readNapkinEntries(file).some((e) => e.text.toLowerCase() === clean.toLowerCase())) return null;
  const date = now.toISOString().slice(0, 10);
  mkdirSync(dirname(file), { recursive: true });
  if (!existsSync(file)) writeFileSync(file, NAPKIN_HEADER);
  appendFileSync(file, `- [${date}] ${clean}\n`);
  return { date, text: clean };
}

/** Bounded prompt block: newest corrections first, within `maxChars`. */
export function napkinPrompt(file: string, maxChars = 1200): string {
  const entries = readNapkinEntries(file).reverse();
  const lines: string[] = [];
  let used = 0;
  for (const entry of entries) {
    const line = `- ${entry.text}`;
    if (used + line.length + 1 > maxChars) break;
    used += line.length + 1;
    lines.push(line);
  }
  if (lines.length === 0) return "";
  return ["[NAPKIN] Corrections from past streams (follow them):", ...lines].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.env.CIRCE_NAPKIN_FILE ?? "data/napkin.md";
  const text = process.argv.slice(2).join(" ");
  if (!text.trim()) {
    const prompt = napkinPrompt(file, Number.MAX_SAFE_INTEGER);
    console.log(prompt || `(napkin empty: ${file})`);
  } else {
    const entry = addCorrection(file, text);
    console.log(entry ? `added to ${file}: ${entry.text}` : "already on the napkin (or empty)");
  }
}
