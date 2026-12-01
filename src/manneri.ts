/**
 * Anti-repetition (idea credit: @aituber-onair/manneri by shinshin86, MIT,
 * which detects conversational ruts — "manneri" is Japanese for falling into
 * a rut). A small native take, no dependency: track her recent turns, spot
 * repeated opening phrases, high n-gram overlap with a recent line, a topic
 * she keeps circling back to, and words she leans on, then
 *
 * - `nudge()` returns a short `[VARIETY]` block to append to the prompt, and
 * - `check(draft)` flags a draft reply before it is spoken.
 */
export interface ManneriOptions {
  /** How many recent turns to remember (default 8). */
  window?: number;
  /** n for the n-gram overlap (default 3). */
  ngram?: number;
  /** Share of a draft's n-grams found in one recent turn that counts as a repeat (default 0.35). */
  overlapThreshold?: number;
  /** Words that make up an opening phrase (default 3). */
  openingWords?: number;
  /** An opening used this many times in the window gets called out in the nudge (default 2). */
  openingRepeat?: number;
  /** A content word in this many recent turns counts as overused (default 3). */
  overusedMin?: number;
  /** Content-word overlap with the previous turn that counts as the same topic (default 0.6). */
  topicThreshold?: number;
  /** Words never treated as overused (her catchphrases, names). */
  allow?: string[];
}

export interface RepeatReport {
  repeated: boolean;
  reasons: string[];
  /** Highest n-gram overlap with any recent turn (0..1). */
  overlap: number;
  /** Overused words the draft uses again. */
  overused: string[];
}

const STOP = new Set(
  (
    "a an the and or but if so of to in on at by for with from as is are was were be been am i me my you your " +
    "we our us he she it its they them their this that these those there here what which who whom how why when " +
    "do does did done not no yes just very really too also than then can could would should will shall may might " +
    "must have has had im youre its dont cant wont oh ah um uh hmm well like get got go going one all any some " +
    "about into out up down over again more most much such only own same now"
  ).split(" "),
);

function strip(text: string): string {
  return text
    .toLowerCase()
    .replace(/\*[^*]*\*/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/['’]/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ");
}

export function tokens(text: string): string[] {
  return strip(text).split(/\s+/).filter(Boolean);
}

function ngrams(words: string[], n: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n <= words.length; i++) out.add(words.slice(i, i + n).join(" "));
  return out;
}

function contentWords(words: string[]): Set<string> {
  return new Set(words.filter((w) => w.length >= 4 && !STOP.has(w) && !/^\d+$/.test(w)));
}

export class Manneri {
  private turns: string[][] = [];
  private readonly o: Required<Omit<ManneriOptions, "allow">>;
  private readonly allow: Set<string>;

  constructor(options: ManneriOptions = {}) {
    this.o = {
      window: Math.max(2, options.window ?? 8),
      ngram: Math.max(2, options.ngram ?? 3),
      overlapThreshold: options.overlapThreshold ?? 0.35,
      openingWords: Math.max(1, options.openingWords ?? 3),
      openingRepeat: Math.max(2, options.openingRepeat ?? 2),
      overusedMin: Math.max(2, options.overusedMin ?? 3),
      topicThreshold: options.topicThreshold ?? 0.6,
    };
    this.allow = new Set((options.allow ?? []).flatMap((w) => tokens(w)));
  }

  /** Remember one spoken turn. */
  record(text: string): void {
    const words = tokens(text);
    if (words.length === 0) return;
    this.turns.push(words);
    if (this.turns.length > this.o.window) this.turns.shift();
  }

  /** Remembered turns (normalized), oldest first. */
  get size(): number {
    return this.turns.length;
  }

  /** Opening phrases used at least `openingRepeat` times in the window. */
  repeatedOpenings(): string[] {
    const counts = new Map<string, number>();
    for (const words of this.turns) {
      if (words.length < this.o.openingWords) continue;
      const key = words.slice(0, this.o.openingWords).join(" ");
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return [...counts].filter(([, c]) => c >= this.o.openingRepeat).map(([k]) => k);
  }

  /** Content words that showed up in at least `overusedMin` recent turns, most used first. */
  overusedWords(): string[] {
    const counts = new Map<string, number>();
    for (const words of this.turns) {
      for (const w of contentWords(words)) if (!this.allow.has(w)) counts.set(w, (counts.get(w) ?? 0) + 1);
    }
    return [...counts]
      .filter(([, c]) => c >= this.o.overusedMin)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .map(([w]) => w);
  }

  /** Prompt block nudging her out of a rut; empty when nothing repeats. */
  nudge(): string {
    const openings = this.repeatedOpenings();
    const words = this.overusedWords().slice(0, 6);
    const lines: string[] = [];
    if (openings.length) lines.push(`Do not open with ${openings.map((o) => `"${o}…"`).join(" or ")} again.`);
    if (words.length) lines.push(`You keep saying: ${words.join(", ")}. Use different words or a different angle.`);
    if (lines.length === 0) return "";
    return ["[VARIETY]", ...lines, "Vary sentence shape and length; surprise chat a little."].join("\n");
  }

  /** Flag a draft that would repeat her recent turns. */
  check(draft: string): RepeatReport {
    const words = tokens(draft);
    const reasons: string[] = [];
    let overlap = 0;
    if (words.length === 0 || this.turns.length === 0) return { repeated: false, reasons, overlap, overused: [] };

    if (words.length >= this.o.openingWords) {
      const opening = words.slice(0, this.o.openingWords).join(" ");
      if (this.turns.some((t) => t.slice(0, this.o.openingWords).join(" ") === opening)) {
        reasons.push(`same opening as a recent line ("${opening}…")`);
      }
    }

    const grams = ngrams(words, this.o.ngram);
    if (grams.size > 0) {
      for (const turn of this.turns) {
        const theirs = ngrams(turn, this.o.ngram);
        let shared = 0;
        for (const g of grams) if (theirs.has(g)) shared++;
        overlap = Math.max(overlap, shared / grams.size);
      }
      if (overlap >= this.o.overlapThreshold) reasons.push(`${Math.round(overlap * 100)}% of its phrasing repeats a recent line`);
    }

    const mine = contentWords(words);
    const last = contentWords(this.turns[this.turns.length - 1]);
    if (mine.size >= 3 && last.size >= 3) {
      let shared = 0;
      for (const w of mine) if (last.has(w)) shared++;
      const topic = shared / Math.min(mine.size, last.size);
      if (topic >= this.o.topicThreshold) reasons.push("same topic as her previous line");
    }

    const overusedSet = new Set(this.overusedWords());
    const overused = [...mine].filter((w) => overusedSet.has(w));
    if (overused.length >= 2) reasons.push(`leans on overused words (${overused.join(", ")})`);

    return { repeated: reasons.length > 0, reasons, overlap, overused };
  }
}

/** Feedback for a one-shot regeneration after `check` flagged a draft. */
export function repeatFeedback(report: RepeatReport): string {
  return [
    "[VARIETY CHECK FAILED]",
    `Your draft repeats yourself: ${report.reasons.join("; ")}.`,
    "Rewrite it in character with a fresh opening, new wording, and a new angle. Keep it short.",
  ].join("\n");
}
