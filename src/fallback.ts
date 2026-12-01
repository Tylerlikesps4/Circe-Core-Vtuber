import { speak as defaultSpeak } from "./tts.js";
import type { TtsOptions, TtsResult } from "./tts.js";

/**
 * Fallback ladder (idea credit: Aether's graceful-degradation ladders): when a
 * stage of the live pipeline fails, step down one rung instead of going silent.
 *
 *   LLM slow        → one in-character stall line while she keeps thinking
 *   LLM error/timeout → in-character filler line instead of the answer
 *   TTS failure     → backup TTS engine(s) → `text-overlay` event (captions)
 *   VTS disconnect  → idle pose on reconnect (vtube.ts `idle`) + backoff
 *   chat flood      → RateBuffer: token-bucket buffering of inbound chat
 */
export interface FallbackOptions {
  /** Lines spoken when the brain fails outright. */
  fillerLines?: string[];
  /** Lines spoken once when the brain is slower than `stallMs`. */
  stallLines?: string[];
  /** Speak a stall line when the brain has not answered after this long (0/unset = off). */
  stallMs?: number;
  /** Backup TTS configs tried in order when the primary fails. */
  ttsBackups?: TtsOptions[];
}

export const DEFAULT_FILLER_LINES = [
  "*taps the cauldron* Hmm, my spell lattice fizzled. Give me a moment, piglets.",
  "*sighs* The mana reserves hiccuped. Say that again, Chat?",
  "*giggles nervously* Even a witch drops a scroll sometimes. One more time?",
];

export const DEFAULT_STALL_LINES = [
  "*hmm* Let me think about that one...",
  "*stirs the cauldron* Brewing an answer...",
  "*tilts head* Ooh, give me a second...",
];

/** Rotating line picker so fallbacks do not become their own tic. */
export class LinePicker {
  private index = 0;
  constructor(private readonly lines: string[]) {}
  next(): string {
    const line = this.lines[this.index % this.lines.length];
    this.index++;
    return line;
  }
}

/**
 * Await `work`, calling `onStall` once if it has not settled after `stallMs`.
 * The stall callback runs concurrently; its promise is returned so callers can
 * wait for the stall line to finish before speaking the real answer.
 */
export async function withStall<T>(
  work: Promise<T>,
  stallMs: number | undefined,
  onStall: () => Promise<unknown>,
): Promise<{ value: T; stalled: Promise<unknown> | null }> {
  if (!stallMs || stallMs <= 0) return { value: await work, stalled: null };
  let stalled: Promise<unknown> | null = null;
  const timer = setTimeout(() => {
    stalled = onStall().catch(() => undefined);
  }, stallMs);
  try {
    const value = await work;
    return { value, stalled };
  } finally {
    clearTimeout(timer);
  }
}

export interface LadderTtsResult {
  result: TtsResult;
  /** Which rung spoke: 0 = primary, n = nth backup, -1 = nobody (overlay). */
  rung: number;
  overlay: boolean;
  failures: { backend: string; detail?: string }[];
}

/** Speak with the primary TTS, then each backup; report when only captions remain. */
export async function speakWithFallback(
  text: string,
  primary: TtsOptions,
  backups: TtsOptions[] = [],
  speakFn: (text: string, options: TtsOptions) => Promise<TtsResult> = defaultSpeak,
): Promise<LadderTtsResult> {
  const failures: LadderTtsResult["failures"] = [];
  const rungs = [primary, ...backups];
  let last: TtsResult | null = null;
  for (let i = 0; i < rungs.length; i++) {
    try {
      last = await speakFn(text, rungs[i]);
    } catch (err) {
      last = { ok: false, backend: rungs[i].backend ?? "none", text, detail: (err as Error).message };
    }
    if (last.ok) return { result: last, rung: i, overlay: false, failures };
    failures.push({ backend: last.backend, detail: last.detail });
  }
  return {
    result: last ?? { ok: false, backend: "none", text, detail: "no tts configured" },
    rung: -1,
    overlay: true,
    failures,
  };
}

export interface RateBufferOptions {
  /** Sustained messages per second released downstream (default 2). */
  perSecond?: number;
  /** Burst allowance (default 5). */
  burst?: number;
  /** Oldest buffered messages are dropped beyond this (default 50). */
  maxQueue?: number;
}

/**
 * Token-bucket buffer for inbound chat: bursts pass straight through, floods
 * are queued and released at `perSecond`, and the oldest lines are dropped
 * (counted) once `maxQueue` is exceeded, so a raid cannot drown the brain.
 */
export class RateBuffer<T> {
  private tokens: number;
  private last: number;
  private queue: T[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private dropped = 0;
  private readonly perSecond: number;
  private readonly burst: number;
  private readonly maxQueue: number;

  constructor(
    private readonly release: (item: T) => void,
    options: RateBufferOptions = {},
    private readonly onDrop?: (dropped: number) => void,
    private readonly now: () => number = Date.now,
  ) {
    this.perSecond = Math.max(0.1, options.perSecond ?? 2);
    this.burst = Math.max(1, options.burst ?? 5);
    this.maxQueue = Math.max(1, options.maxQueue ?? 50);
    this.tokens = this.burst;
    this.last = this.now();
  }

  private refill(): void {
    const now = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((now - this.last) / 1000) * this.perSecond);
    this.last = now;
  }

  push(item: T): void {
    this.refill();
    if (this.queue.length === 0 && this.tokens >= 1) {
      this.tokens -= 1;
      this.release(item);
      return;
    }
    this.queue.push(item);
    if (this.queue.length > this.maxQueue) {
      this.queue.shift();
      this.dropped++;
      this.onDrop?.(this.dropped);
    }
    this.schedule();
  }

  private schedule(): void {
    if (this.timer || this.queue.length === 0) return;
    const wait = Math.max(0, Math.ceil(((1 - this.tokens) / this.perSecond) * 1000));
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refill();
      while (this.queue.length > 0 && this.tokens >= 1) {
        this.tokens -= 1;
        this.release(this.queue.shift() as T);
      }
      this.schedule();
    }, wait);
    this.timer.unref?.();
  }

  get pending(): number {
    return this.queue.length;
  }

  get droppedCount(): number {
    return this.dropped;
  }

  stop(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
  }
}
