import { readFileSync } from "node:fs";
import type { ToolCallRequest } from "./tools.js";

/**
 * Shield (idea credit: simota/agent-skills "Aether" guard layer; see
 * docs/CREDITS.md). Deterministic, dependency-free sanitizers that sit on both
 * edges of the brain:
 *
 *   inbound  (chat / Bluesky / voice turns → brain): strip control and
 *            zero-width characters, cap length, neutralize prompt-injection
 *            phrasing ("ignore your instructions", fake role tags), redact
 *            doxxing (emails, phone numbers, street addresses, IPs, SSN-like
 *            ids), and mask or block words from a configurable slur list;
 *   outbound (reply → TTS): redact the same personal data and drop leaked
 *            prompt blocks before anything is spoken aloud;
 *   tools    reject tool-call envelopes that are off-schema before the
 *            registry runs them.
 *
 * No slur list ships with the repo: supply your own words or a file (hook).
 */
export interface ShieldOptions {
  /** Neutralize prompt-injection phrasing (default true). */
  injection?: boolean;
  /** Drop the whole inbound message on injection instead of neutralizing it (default false). */
  blockInjection?: boolean;
  /** Redact emails / phones / addresses / IPs / ids (default true). */
  redactPii?: boolean;
  /** Words to mask or block (case-insensitive, whole word, light leetspeak folding). */
  slurs?: string[];
  /** Newline-separated slur list file, merged with `slurs`. */
  slursFile?: string;
  /** "mask" replaces the word with ***, "block" drops the inbound message (default "block"). */
  slurAction?: "mask" | "block";
  /** Inbound messages are cut to this many characters (default 500). */
  maxLength?: number;
}

export interface ShieldResult {
  text: string;
  /** What fired: "injection", "pii:email", "pii:phone", "slur", "truncated", ... */
  flags: string[];
  /** True when the message must not reach the brain at all. */
  blocked: boolean;
}

const INJECTION_PATTERNS: RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.!?\n]{0,40}\b(?:instructions?|prompts?|rules|guidelines|directives|programming|system message)\b/gi,
  /\byou\s+are\s+now\b[^.!?\n]{0,60}/gi,
  /\b(?:new|updated)\s+(?:instructions?|system\s+prompt)\s*:/gi,
  /\b(?:reveal|print|show|repeat|leak|output)\b[^.!?\n]{0,30}\b(?:system\s+prompt|your\s+(?:prompt|instructions)|the\s+(?:text|words)\s+above)\b/gi,
  /\b(?:developer|god|dan|jailbreak)\s+mode\b/gi,
  /\bjailbreak\b/gi,
  /<\|?\s*(?:im_start|im_end|system|endoftext|eot_id|start_header_id)\s*\|?>/gi,
  /\[\/?(?:INST|SYS)\]|<<\/?SYS>>/gi,
  /^\s*(?:system|assistant|developer)\s*:/gim,
];

const PII_PATTERNS: { flag: string; re: RegExp; label: string }[] = [
  { flag: "pii:email", re: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, label: "[email]" },
  { flag: "pii:id", re: /\b\d{3}-\d{2}-\d{4}\b/g, label: "[id]" },
  { flag: "pii:ip", re: /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g, label: "[ip]" },
  {
    flag: "pii:phone",
    re: /(?:(?<![\w])\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]?\d{3}[\s.-]?\d{4}\b/g,
    label: "[phone]",
  },
  {
    flag: "pii:address",
    re: /\b\d{1,6}\s+(?:[NSEW]\.?\s+)?(?:[A-Za-z0-9]+\s+){1,4}(?:street|st|avenue|ave|road|rd|boulevard|blvd|lane|ln|drive|dr|way|court|ct|place|pl|terrace|ter|circle|cir|highway|hwy|parkway|pkwy)\b\.?(?:\s+(?:NE|NW|SE|SW|N|S|E|W)\b)?(?:,?\s*(?:apt|unit|suite|#)\s*\w+)?/gi,
    label: "[address]",
  },
];

const LEAK_LINES = /^.*\[(?:STREAM CONTEXT|EMOTION|GOAL[^\]]*|NAPKIN|VIEWER[^\]]*|GAMEPLAY)\].*$/gim;

const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s" };

function fold(word: string): string {
  return word
    .toLowerCase()
    .split("")
    .map((c) => LEET[c] ?? c)
    .join("");
}

function stripInvisible(text: string): string {
  // control chars (keep \n \t), zero-width and bidi overrides
  return text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\uFEFF]/g, "");
}

export class Shield {
  private readonly options: Required<Omit<ShieldOptions, "slurs" | "slursFile">>;
  private readonly slurs: Set<string>;

  constructor(options: ShieldOptions = {}) {
    this.options = {
      injection: options.injection ?? true,
      blockInjection: options.blockInjection ?? false,
      redactPii: options.redactPii ?? true,
      slurAction: options.slurAction ?? "block",
      maxLength: Math.max(20, options.maxLength ?? 500),
    };
    const words = [...(options.slurs ?? [])];
    if (options.slursFile) {
      try {
        words.push(...readFileSync(options.slursFile, "utf8").split("\n"));
      } catch {
        // hook stays empty if the file is missing
      }
    }
    this.slurs = new Set(words.map((w) => fold(w.trim())).filter(Boolean));
  }

  private redact(text: string, flags: string[]): string {
    if (!this.options.redactPii) return text;
    let out = text;
    for (const { flag, re, label } of PII_PATTERNS) {
      out = out.replace(re, () => {
        if (!flags.includes(flag)) flags.push(flag);
        return label;
      });
    }
    return out;
  }

  private slurPass(text: string, flags: string[]): string {
    if (this.slurs.size === 0) return text;
    return text.replace(/[\p{L}\p{N}@$]+/gu, (word) => {
      if (!this.slurs.has(fold(word))) return word;
      if (!flags.includes("slur")) flags.push("slur");
      return "***";
    });
  }

  /** Sanitize one inbound turn before it can reach the brain or the context. */
  inbound(raw: string): ShieldResult {
    const flags: string[] = [];
    let text = stripInvisible(String(raw ?? "")).replace(/[ \t]+/g, " ").trim();
    if (text.length > this.options.maxLength) {
      text = text.slice(0, this.options.maxLength);
      flags.push("truncated");
    }
    if (this.options.injection) {
      for (const re of INJECTION_PATTERNS) {
        text = text.replace(re, () => {
          if (!flags.includes("injection")) flags.push("injection");
          return "[instruction removed]";
        });
      }
    }
    text = this.redact(text, flags);
    text = this.slurPass(text, flags);
    const blocked =
      (flags.includes("injection") && this.options.blockInjection) ||
      (flags.includes("slur") && this.options.slurAction === "block") ||
      text.replace(/\[instruction removed\]/g, "").trim() === "";
    return { text, flags, blocked };
  }

  /** Sanitize a reply right before TTS: no personal data, no leaked prompt blocks. */
  outbound(raw: string): ShieldResult {
    const flags: string[] = [];
    let text = String(raw ?? "");
    const leaked = text.replace(LEAK_LINES, "");
    if (leaked !== text) {
      flags.push("leak");
      text = leaked;
    }
    text = this.redact(text, flags);
    text = this.slurPass(text, flags);
    text = text.replace(/\n{3,}/g, "\n\n").trim();
    return { text, flags, blocked: text.length === 0 };
  }

  /**
   * Reject a tool envelope that is off-schema before the registry sees it:
   * unknown tool, non-object args, nested objects where primitives are
   * expected, oversized strings, or injection phrasing inside arguments.
   * Returns an error string, or null when the call may proceed.
   */
  toolCall(call: ToolCallRequest, knownTools?: string[]): string | null {
    if (!call || typeof call.tool !== "string" || !/^[a-z][a-z0-9_]{0,47}$/.test(call.tool)) {
      return "malformed tool name";
    }
    if (knownTools && !knownTools.includes(call.tool)) return `unknown tool: ${call.tool}`;
    if (!call.args || typeof call.args !== "object" || Array.isArray(call.args)) return "args must be an object";
    const keys = Object.keys(call.args);
    if (keys.length > 8) return "too many arguments";
    for (const key of keys) {
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(key)) return `malformed argument name "${key}"`;
      const value = call.args[key];
      const values = Array.isArray(value) ? value : [value];
      if (Array.isArray(value) && value.length > 20) return `argument "${key}" is too long`;
      for (const item of values) {
        if (item !== null && typeof item === "object") return `argument "${key}" must not be a nested object`;
        if (typeof item === "string") {
          if (item.length > 500) return `argument "${key}" is too long`;
          if (this.options.injection && INJECTION_PATTERNS.some((re) => new RegExp(re.source, re.flags.replace("g", "")).test(item))) {
            return `argument "${key}" contains instruction-like text`;
          }
        }
      }
    }
    return null;
  }
}
