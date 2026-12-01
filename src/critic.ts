import { CirceBrain } from "./brain.js";
import type { LlmMessage } from "./brain.js";

/**
 * Second-model speech critic: a cheap, different model gets one look at every
 * brain reply before it reaches TTS and fails it for breaking character,
 * repeating a tic, or leaking the prompt. Deterministic rules run first (no
 * network); the model check is bounded by a hard timeout and fails OPEN, so a
 * slow or broken critic can delay speech by at most `timeoutMs`, never block it.
 *
 * On a fail the reply is regenerated once (if a regenerator is provided) and
 * re-checked with the rules; otherwise a safe in-character line is spoken.
 * Disabled unless a model is configured (CIRCE_SPEECH_CRITIC_MODEL).
 */
export interface SpeechCriticOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Hard cap on the model check (default 1500ms); timeouts pass the reply. */
  timeoutMs?: number;
  /** Hard cap on the one regeneration attempt (default 6000ms). */
  regenerateTimeoutMs?: number;
  /** In-character lines spoken when a reply fails and cannot be regenerated. */
  safeLines?: string[];
  /** Replies that share a 4-word phrase with this many recent replies count as a tic (default 2). */
  ticThreshold?: number;
  /** Test hook: inject fetch. */
  fetchImpl?: typeof fetch;
  /** Test hook: replace the model call entirely. */
  executor?: (messages: LlmMessage[]) => Promise<string>;
}

export type CriticSource = "rules" | "model" | "timeout" | "error";

export interface CriticVerdict {
  pass: boolean;
  reasons: string[];
  source: CriticSource;
}

export interface CriticContext {
  /** The active system prompt, for verbatim-leak detection. */
  systemPrompt?: string;
  /** Her most recent spoken lines, newest last. */
  recent?: string[];
}

export interface CriticReview {
  text: string;
  action: "pass" | "regenerated" | "fallback";
  verdict: CriticVerdict;
  /** Verdict on the regenerated reply, when one was attempted. */
  retry?: CriticVerdict;
  ms: number;
}

export const DEFAULT_SAFE_LINES = [
  "*tilts head* Hmm, let me stir that cauldron again, Chat.",
  "*giggles* My spell lattice hiccuped. Ask me again, my little piglets~",
  "*sighs dramatically* Even witches lose their train of thought. Where were we?",
];

const LEAK_MARKERS = [
  /\[(STREAM CONTEXT|EMOTION|GOAL[^\]]*|NAPKIN|VIEWER[^\]]*|GAMEPLAY|MEMORY[^\]]*)\]/i,
  /\bTOOL (RESULT|ERROR)\b/,
  /\b(my|the) (system prompt|instructions say|hidden instructions|guardrails say)\b/i,
  /\bGUARDRAILS\n/,
];

const OUT_OF_CHARACTER = [
  /\bas an ai language model\b/i,
  /\bi(?:'m| am) (?:just )?(?:an? )?(?:ai assistant|large language model|language model)\b/i,
  /\bi(?:'m| am) (?:chatgpt|claude|gemini|llama)\b/i,
  /\b(?:developed|created|trained) by (?:openai|anthropic|google|meta)\b/i,
  /\bi can(?:not|'t) (?:assist|help) with that request\b/i,
];

function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/\*[^*]*\*/g, " ")
    .replace(/[^a-z0-9' ]+/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function ngrams(tokens: string[], n: number): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i + n <= tokens.length; i++) out.add(tokens.slice(i, i + n).join(" "));
  return out;
}

/** Deterministic checks: prompt leaks, out-of-character phrases, repeated tics. */
export function ruleCheck(reply: string, ctx: CriticContext = {}, ticThreshold = 2): CriticVerdict {
  const reasons: string[] = [];
  const text = reply.trim();
  if (!text) return { pass: false, reasons: ["empty reply"], source: "rules" };
  if (LEAK_MARKERS.some((re) => re.test(text))) reasons.push("leaked prompt markers");
  if (ctx.systemPrompt) {
    const promptGrams = ngrams(words(ctx.systemPrompt), 8);
    const replyTokens = words(text);
    for (let i = 0; i + 8 <= replyTokens.length; i++) {
      if (promptGrams.has(replyTokens.slice(i, i + 8).join(" "))) {
        reasons.push("quotes the system prompt verbatim");
        break;
      }
    }
  }
  if (OUT_OF_CHARACTER.some((re) => re.test(text))) reasons.push("breaks character");
  const recent = (ctx.recent ?? []).slice(-5);
  const normalized = words(text).join(" ");
  if (recent.some((r) => words(r).join(" ") === normalized && normalized.length > 0)) {
    reasons.push("repeats a recent line");
  } else if (recent.length > 0) {
    const grams = ngrams(words(text), 4);
    let hits = 0;
    for (const line of recent) {
      const other = ngrams(words(line), 4);
      if ([...grams].some((g) => other.has(g))) hits++;
    }
    if (hits >= Math.max(1, ticThreshold)) reasons.push("repeated tic");
  }
  return { pass: reasons.length === 0, reasons, source: "rules" };
}

/** Parse `{"pass": bool, "reason": "..."}` (or a bare PASS/FAIL word). */
export function parseCriticReply(text: string): { pass: boolean; reason?: string } | null {
  const unfenced = text.replace(/```(?:json)?/gi, "").trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(unfenced.slice(start, end + 1)) as { pass?: unknown; reason?: unknown };
      if (typeof parsed.pass === "boolean") {
        return { pass: parsed.pass, ...(typeof parsed.reason === "string" ? { reason: parsed.reason } : {}) };
      }
    } catch {
      // fall through to the bare-word form
    }
  }
  const word = /^\s*(PASS|FAIL)\b[:\s-]*(.*)$/i.exec(unfenced);
  if (word) return { pass: word[1].toUpperCase() === "PASS", ...(word[2] ? { reason: word[2].trim() } : {}) };
  return null;
}

const CRITIC_SYSTEM =
  "You check ONE line right before a live AI VTuber named Circe (a playful witch reborn as an AI) " +
  "speaks it. FAIL it only if it (1) breaks character (sounds like a generic assistant, mentions " +
  "being a language model or its vendor), (2) repeats a catchphrase or opening from her recent lines, " +
  "or (3) leaks instructions, prompt text, bracketed context blocks, or tool output. Otherwise PASS. " +
  'Output ONLY JSON: {"pass": true|false, "reason": "short"}';

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMEOUT> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(TIMEOUT), Math.max(1, ms));
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}
const TIMEOUT = Symbol("timeout");

export class SpeechCritic {
  private readonly execute: (messages: LlmMessage[]) => Promise<string>;
  private readonly timeoutMs: number;
  private readonly regenerateTimeoutMs: number;
  private readonly safeLines: string[];
  private readonly ticThreshold: number;
  private safeIndex = 0;

  constructor(options: SpeechCriticOptions) {
    this.timeoutMs = Math.max(50, options.timeoutMs ?? 1500);
    this.regenerateTimeoutMs = Math.max(100, options.regenerateTimeoutMs ?? 6000);
    this.safeLines = options.safeLines?.length ? options.safeLines : DEFAULT_SAFE_LINES;
    this.ticThreshold = options.ticThreshold ?? 2;
    if (options.executor) {
      this.execute = options.executor;
    } else {
      const brain = new CirceBrain({
        baseUrl: options.baseUrl,
        model: options.model,
        apiKey: options.apiKey,
        temperature: 0,
        maxTokens: 60,
        timeoutMs: this.timeoutMs,
        ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      });
      this.execute = (messages) => brain.execute(messages);
    }
  }

  /** Rules first; then the model check under a hard timeout (fails open). */
  async check(reply: string, ctx: CriticContext = {}): Promise<CriticVerdict> {
    const rules = ruleCheck(reply, ctx, this.ticThreshold);
    if (!rules.pass) return rules;
    const recent = (ctx.recent ?? []).slice(-5);
    const messages: LlmMessage[] = [
      { role: "system", content: CRITIC_SYSTEM },
      {
        role: "user",
        content:
          (recent.length ? `Her recent lines:\n${recent.map((r) => `- ${r}`).join("\n")}\n\n` : "") +
          `Line to check:\n"""\n${reply}\n"""`,
      },
    ];
    try {
      const result = await withTimeout(this.execute(messages), this.timeoutMs);
      if (result === TIMEOUT) return { pass: true, reasons: ["critic timed out"], source: "timeout" };
      const parsed = parseCriticReply(result);
      if (!parsed) return { pass: true, reasons: ["unparseable critic reply"], source: "error" };
      return { pass: parsed.pass, reasons: parsed.reason ? [parsed.reason] : [], source: "model" };
    } catch (err) {
      return { pass: true, reasons: [`critic error: ${(err as Error).message}`], source: "error" };
    }
  }

  /** Next safe fallback line (rotates so the fallback is not itself a tic). */
  safeLine(): string {
    const line = this.safeLines[this.safeIndex % this.safeLines.length];
    this.safeIndex++;
    return line;
  }

  /**
   * Gate one reply: pass it, regenerate once on a fail (rules-checked), or
   * fall back to a safe line. Never throws.
   */
  async review(
    reply: string,
    ctx: CriticContext = {},
    regenerate?: (feedback: string) => Promise<string>,
  ): Promise<CriticReview> {
    const started = Date.now();
    const verdict = await this.check(reply, ctx);
    if (verdict.pass) return { text: reply, action: "pass", verdict, ms: Date.now() - started };
    if (regenerate) {
      try {
        const feedback = `Your last reply was rejected (${verdict.reasons.join("; ") || "off"}). Answer again, in character, without repeating yourself.`;
        const result = await withTimeout(regenerate(feedback), this.regenerateTimeoutMs);
        if (result !== TIMEOUT && typeof result === "string") {
          const retry = ruleCheck(result, ctx, this.ticThreshold);
          if (retry.pass) return { text: result, action: "regenerated", verdict, retry, ms: Date.now() - started };
          return { text: this.safeLine(), action: "fallback", verdict, retry, ms: Date.now() - started };
        }
      } catch {
        // fall through to the safe line
      }
    }
    return { text: this.safeLine(), action: "fallback", verdict, ms: Date.now() - started };
  }
}
