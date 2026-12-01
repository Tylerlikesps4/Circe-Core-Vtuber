import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { TuneAdoption } from "./tune.js";

/**
 * data/lessons.jsonl — one line per adopted tune change, with the evidence
 * that justified it (judge scores, the chat moments it was probed on, the
 * judge's rationale, the version it replaced). tune.ts reads the recent
 * lessons back to seed future proposals, so the tuner builds on what already
 * worked instead of rediscovering it.
 */
export interface Lesson {
  ts: number;
  component: string;
  version: string;
  previous: string | null;
  /** Judge score lead over the previous version. */
  gain: number;
  currentScore: number;
  winnerScore: number;
  rationale?: string;
  /** Bus event seqs of the chat moments the variant was probed on. */
  evidence: number[];
  /** First 200 chars of the adopted text. */
  preview: string;
}

export function lessonFromAdoption(adoption: TuneAdoption, now = Date.now()): Lesson {
  return {
    ts: now,
    component: adoption.component,
    version: adoption.version,
    previous: adoption.previous,
    gain: Math.round((adoption.winnerScore - adoption.currentScore) * 100) / 100,
    currentScore: adoption.currentScore,
    winnerScore: adoption.winnerScore,
    ...(adoption.rationale ? { rationale: adoption.rationale } : {}),
    evidence: adoption.momentIds,
    preview: adoption.text.replace(/\s+/g, " ").trim().slice(0, 200),
  };
}

/** Append one adopted change (best-effort; never throws). */
export function appendLesson(file: string, adoption: TuneAdoption): Lesson {
  const lesson = lessonFromAdoption(adoption);
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(lesson) + "\n");
  } catch {
    // lessons are advisory; a write failure must not undo an adoption
  }
  return lesson;
}

/** Read lessons, oldest first; corrupt lines are skipped. */
export function readLessons(file: string): Lesson[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: Lesson[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as Lesson;
      if (typeof parsed.component === "string" && typeof parsed.version === "string") out.push(parsed);
    } catch {
      // skip
    }
  }
  return out;
}

/**
 * Prompt lines for the proposer: lessons for `component` first, then the most
 * recent others, bounded by count and characters.
 */
export function lessonPromptLines(file: string, component?: string, limit = 8, maxChars = 1500): string[] {
  const lessons = readLessons(file).reverse();
  const ordered = component
    ? [...lessons.filter((l) => l.component === component), ...lessons.filter((l) => l.component !== component)]
    : lessons;
  const lines: string[] = [];
  let used = 0;
  for (const lesson of ordered.slice(0, limit)) {
    const line =
      `${lesson.component} ${lesson.version} adopted (+${lesson.gain} judge score over ${lesson.previous ?? "baseline"}, ` +
      `${lesson.evidence.length} moments)` +
      (lesson.rationale ? `: ${lesson.rationale}` : "") +
      ` — "${lesson.preview.slice(0, 120)}"`;
    if (used + line.length > maxChars) break;
    used += line.length;
    lines.push(line);
  }
  return lines;
}
