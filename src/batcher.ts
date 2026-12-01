/**
 * Input batching (idea credit: emqnuele/projectBEA, which waits for a short
 * quiet gap before answering so a burst of input becomes one turn). Inputs go
 * into a per-source bucket; a bucket closes after a quiet gap (300 ms for live
 * voice, 1500 ms for chat text by default) or a hard max wait (4 s) since its
 * first input, whichever comes first. One closed bucket = one batch = one turn.
 */
export type BatchSource = "chat" | "voice";

export interface BatchInput {
  source: BatchSource;
  user: string;
  text: string;
  ts: number;
}

export interface Batch {
  source: BatchSource;
  items: BatchInput[];
  /** Why it closed: the quiet gap passed, the max wait hit, size cap, or a manual flush. */
  closedBy: "gap" | "max-wait" | "max-items" | "flush";
  openedAt: number;
  closedAt: number;
}

export interface BatcherTimers {
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}

export interface BatcherOptions {
  /** Quiet gap that closes a voice batch, ms (default 300). */
  voiceGapMs?: number;
  /** Quiet gap that closes a chat batch, ms (default 1500). */
  chatGapMs?: number;
  /** Hard cap from a batch's first input to its close, ms (default 4000). */
  maxWaitMs?: number;
  /** Close a batch early once it holds this many inputs (default 20). */
  maxItems?: number;
  /** Test hook: fake clock/timers. */
  timers?: BatcherTimers;
}

interface Bucket {
  items: BatchInput[];
  openedAt: number;
  gapTimer: unknown;
  maxTimer: unknown;
}

const REAL_TIMERS: BatcherTimers = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export class InputBatcher {
  private readonly buckets = new Map<BatchSource, Bucket>();
  private readonly timers: BatcherTimers;
  private readonly gap: Record<BatchSource, number>;
  private readonly maxWaitMs: number;
  private readonly maxItems: number;
  private stopped = false;

  constructor(
    private readonly onBatch: (batch: Batch) => void,
    options: BatcherOptions = {},
  ) {
    this.timers = options.timers ?? REAL_TIMERS;
    this.gap = {
      voice: Math.max(0, options.voiceGapMs ?? 300),
      chat: Math.max(0, options.chatGapMs ?? 1500),
    };
    this.maxWaitMs = Math.max(0, options.maxWaitMs ?? 4000);
    this.maxItems = Math.max(1, options.maxItems ?? 20);
  }

  /** Add one input; (re)starts its bucket's quiet-gap timer. */
  push(source: BatchSource, user: string, text: string): void {
    const cleaned = text.trim();
    if (this.stopped || !cleaned) return;
    const now = this.timers.now();
    let bucket = this.buckets.get(source);
    if (!bucket) {
      bucket = { items: [], openedAt: now, gapTimer: null, maxTimer: null };
      this.buckets.set(source, bucket);
      bucket.maxTimer = this.timers.setTimeout(() => this.close(source, "max-wait"), this.maxWaitMs);
    }
    bucket.items.push({ source, user, text: cleaned, ts: now });
    if (bucket.items.length >= this.maxItems) {
      this.close(source, "max-items");
      return;
    }
    if (bucket.gapTimer !== null) this.timers.clearTimeout(bucket.gapTimer);
    bucket.gapTimer = this.timers.setTimeout(() => this.close(source, "gap"), this.gap[source]);
  }

  /** Inputs waiting per source. */
  pending(source?: BatchSource): number {
    if (source) return this.buckets.get(source)?.items.length ?? 0;
    let total = 0;
    for (const b of this.buckets.values()) total += b.items.length;
    return total;
  }

  /** Close every open bucket now. */
  flush(): void {
    for (const source of [...this.buckets.keys()]) this.close(source, "flush");
  }

  /** Drop pending input and stop accepting more. */
  stop(): void {
    this.stopped = true;
    for (const bucket of this.buckets.values()) this.clearTimers(bucket);
    this.buckets.clear();
  }

  private close(source: BatchSource, closedBy: Batch["closedBy"]): void {
    const bucket = this.buckets.get(source);
    if (!bucket) return;
    this.buckets.delete(source);
    this.clearTimers(bucket);
    if (bucket.items.length === 0) return;
    this.onBatch({ source, items: bucket.items, closedBy, openedAt: bucket.openedAt, closedAt: this.timers.now() });
  }

  private clearTimers(bucket: Bucket): void {
    if (bucket.gapTimer !== null) this.timers.clearTimeout(bucket.gapTimer);
    if (bucket.maxTimer !== null) this.timers.clearTimeout(bucket.maxTimer);
    bucket.gapTimer = null;
    bucket.maxTimer = null;
  }
}

/**
 * Fold a batch into one turn's text. A single speaker's fragments are joined
 * into one utterance; several speakers become attributed lines.
 */
export function batchText(batch: Pick<Batch, "items">): { user: string; text: string } {
  const users = [...new Set(batch.items.map((i) => i.user))];
  if (users.length <= 1) {
    return { user: users[0] ?? "anon", text: batch.items.map((i) => i.text).join(" ") };
  }
  return { user: users.join(", "), text: batch.items.map((i) => `${i.user}: ${i.text}`).join("\n") };
}

/** Prompt note for the brain after a barge-in: what she managed to say before the cut. */
export function bargeInNote(spoken: string, full: string): string {
  const said = spoken.trim();
  return [
    "[INTERRUPTED]",
    said
      ? `You were cut off mid-line. You only got this far: "${said}…" (the full line was: "${full.trim()}").`
      : `You were cut off before saying anything of: "${full.trim()}".`,
    "Do not repeat the unheard part verbatim; react to what was just said to you.",
  ].join("\n");
}
