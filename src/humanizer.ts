import { readFileSync } from "node:fs";

/**
 * Humanizer pass (idea credit: blader/humanizer, which catalogs the tells of
 * AI-written prose). A deterministic, configurable rewrite that runs on every
 * line right before TTS: strips assistant-speak ("as an AI language model",
 * "I'd be happy to help", "it's important to note"), swaps stock AI words
 * ("delve", "tapestry", "leverage") for plain ones, collapses stuttered
 * repeats, and caps her verbal tics at N per line. No model call, so it adds
 * microseconds, not latency.
 */
export interface HumanizerRule {
  id: string;
  /** Regex source (case-insensitive, global). */
  pattern: string;
  /** Replacement; may use $1..$n. Empty string deletes the match. */
  replace: string;
}

export interface HumanizerOptions {
  /** Rule ids to switch off (e.g. "as-an-ai" if her lore leans on it). */
  disable?: string[];
  /** Extra rules appended after the defaults. */
  rules?: HumanizerRule[];
  /** JSON file with `{ "disable": [...], "rules": [...], "tics": [...] }`. */
  rulesFile?: string;
  /** Catchphrases to cap per line (e.g. "My Little Piglets", "heart"). */
  tics?: string[];
  /** Max occurrences of each tic per line (default 1). */
  maxTic?: number;
}

export const DEFAULT_RULES: HumanizerRule[] = [
  { id: "as-an-ai-lm", pattern: "\\bas an ai language model,?\\s*", replace: "" },
  { id: "as-an-ai", pattern: "\\bas an ai,\\s*", replace: "" },
  { id: "happy-to-help", pattern: "\\b(?:i'?d|i would) be (?:happy|glad) to help(?: you)?(?: with that)?[.!]?\\s*", replace: "" },
  { id: "great-question", pattern: "\\b(?:great|excellent|what a great) question[.!]?\\s*", replace: "" },
  { id: "certainly", pattern: "^((?:\\*[^*]*\\*\\s*)?)(?:certainly|absolutely|of course)[!.,]\\s*", replace: "$1" },
  { id: "important-to-note", pattern: "\\b(?:it'?s|it is) (?:important|worth) (?:to note|noting) that\\s*", replace: "" },
  { id: "in-conclusion", pattern: "\\b(?:in conclusion|in summary|overall),\\s*", replace: "" },
  { id: "delves", pattern: "\\bdelves\\b", replace: "digs" },
  { id: "delved", pattern: "\\bdelved\\b", replace: "dug" },
  { id: "delving", pattern: "\\bdelving\\b", replace: "digging" },
  { id: "delve", pattern: "\\bdelve\\b", replace: "dig" },
  { id: "tapestry", pattern: "\\b(?:rich |vibrant )?tapestry\\b", replace: "mix" },
  { id: "testament", pattern: "\\b(?:a )?testament to\\b", replace: "proof of" },
  { id: "myriad", pattern: "\\ba myriad of\\b", replace: "lots of" },
  { id: "leverage", pattern: "\\bleverag(e|es|ed|ing)\\b", replace: "us$1" },
  { id: "utilize", pattern: "\\butiliz(e|es|ed|ing)\\b", replace: "us$1" },
  { id: "seamless", pattern: "\\bseamless(ly)?\\b", replace: "smooth$1" },
  { id: "furthermore", pattern: "\\b(?:furthermore|moreover|additionally),\\s*", replace: "also, " },
  { id: "navigate-complexities", pattern: "\\bnavigat(?:e|ing) the complexities of\\b", replace: "handling" },
  { id: "let-that-sink-in", pattern: "\\blet that sink in[.!]?\\s*", replace: "" },
];

function fixCase(original: string, replacement: string): string {
  if (!replacement) return replacement;
  if (original[0] && original[0] === original[0].toUpperCase() && original[0] !== original[0].toLowerCase()) {
    return replacement[0].toUpperCase() + replacement.slice(1);
  }
  return replacement;
}

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export class Humanizer {
  private readonly rules: { id: string; re: RegExp; replace: string }[];
  private readonly tics: string[];
  private readonly maxTic: number;

  constructor(options: HumanizerOptions = {}) {
    let fileCfg: Pick<HumanizerOptions, "disable" | "rules" | "tics"> = {};
    if (options.rulesFile) {
      try {
        fileCfg = JSON.parse(readFileSync(options.rulesFile, "utf8")) as typeof fileCfg;
      } catch {
        // missing or malformed file: defaults only
      }
    }
    const disabled = new Set([...(options.disable ?? []), ...(fileCfg.disable ?? [])]);
    const all = [...DEFAULT_RULES, ...(fileCfg.rules ?? []), ...(options.rules ?? [])];
    this.rules = [];
    for (const rule of all) {
      if (!rule || disabled.has(rule.id) || typeof rule.pattern !== "string") continue;
      try {
        this.rules.push({ id: rule.id, re: new RegExp(rule.pattern, "gim"), replace: String(rule.replace ?? "") });
      } catch {
        // skip invalid user regex rather than crash the speech path
      }
    }
    this.tics = [...(options.tics ?? []), ...(fileCfg.tics ?? [])].filter((t) => typeof t === "string" && t.trim());
    this.maxTic = Math.max(0, options.maxTic ?? 1);
  }

  /** Rewrite one line; returns the text and the ids of rules that fired. */
  apply(input: string): { text: string; fired: string[] } {
    const fired: string[] = [];
    let text = input;
    for (const rule of this.rules) {
      rule.re.lastIndex = 0;
      if (!rule.re.test(text)) continue;
      rule.re.lastIndex = 0;
      fired.push(rule.id);
      text = text.replace(rule.re, (match, ...groups) => {
        const replaced = rule.replace.replace(/\$(\d)/g, (_m, n) => {
          const g = groups[Number(n) - 1];
          return typeof g === "string" ? g : "";
        });
        return fixCase(match, replaced);
      });
    }
    // stuttered repeats: "heart heart", "the the"
    const stutter = text.replace(/\b(\w+)(\s+\1\b)+/gi, "$1");
    if (stutter !== text) {
      fired.push("stutter");
      text = stutter;
    }
    for (const tic of this.tics) {
      const re = new RegExp(`[,;]?\\s*\\b${escapeRe(tic)}\\b`, "gi");
      let seen = 0;
      let capped = false;
      text = text.replace(re, (match) => {
        seen++;
        if (seen <= this.maxTic) return match;
        capped = true;
        return "";
      });
      if (capped) fired.push(`tic:${tic}`);
    }
    if (fired.length === 0) return { text: input, fired };
    text = text
      .replace(/[ \t]{2,}/g, " ")
      .replace(/\s+([,.!?;:])/g, "$1")
      .replace(/([,;:])(?=[.!?])/g, "")
      .replace(/^[\s,;:.]+/, "")
      .replace(/(^|[.!?]\s+|^\*[^*]*\*\s+)([a-z])/g, (_m, pre: string, ch: string) => pre + ch.toUpperCase())
      .trim();
    return { text, fired };
  }
}
