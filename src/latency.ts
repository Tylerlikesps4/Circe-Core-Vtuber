/**
 * Latency metrics + budget (idea credit: Aether's latency budgets). Each turn
 * is timed through four marks:
 *
 *   received ──► brain (request sent) ──► first sentence ready ──► first audio done
 *
 * Rolling p50/p95 are kept over the last `window` turns (shown on the
 * dashboard next to the mana meter). With `autoShrink`, once p95 of the full
 * received→audio time exceeds `budgetMs` (default 4000) the brain's max_tokens
 * is cut by 25% (never below `minTokens`), and it creeps back up while p95 sits
 * comfortably under half the budget.
 */
export interface LatencyOptions {
  /** Rolling window of turns (default 50). */
  window?: number;
  /** p95 budget for received → first audio, in ms (default 4000). */
  budgetMs?: number;
  /** Shrink/restore the brain's token budget automatically (default false). */
  autoShrink?: boolean;
  /** Floor for the shrunk token budget (default 64). */
  minTokens?: number;
  /** Turns needed before the budget is enforced (default 5). */
  minSamples?: number;
}

export type LatencyStage = "brain" | "firstSentence" | "audio";

export interface LatencySample {
  ts: number;
  /** received → brain request sent. */
  chatToBrainMs: number;
  /** brain request sent → first sentence ready for TTS. */
  brainToFirstSentenceMs: number;
  /** first sentence ready → its audio synthesized/played. */
  firstSentenceToAudioMs: number;
  /** received → first audio done. */
  totalMs: number;
  streaming: boolean;
}

export interface Percentiles {
  p50: number;
  p95: number;
}

export interface LatencySnapshot {
  count: number;
  total: Percentiles;
  chatToBrain: Percentiles;
  brainToFirstSentence: Percentiles;
  firstSentenceToAudio: Percentiles;
  budgetMs: number;
  overBudget: boolean;
}

/** Nearest-rank percentile; 0 for an empty list. */
export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((Math.max(0, Math.min(100, p)) / 100) * sorted.length);
  return sorted[Math.max(0, rank - 1)];
}

function pct(values: number[]): Percentiles {
  return { p50: percentile(values, 50), p95: percentile(values, 95) };
}

/** One in-flight turn's timing marks. */
export class LatencyTurn {
  private readonly marks: Partial<Record<LatencyStage, number>> = {};

  constructor(
    private readonly tracker: LatencyTracker,
    readonly receivedAt: number,
    readonly streaming: boolean,
    private readonly now: () => number,
  ) {}

  /** Record a stage the first time it happens (later calls are ignored). */
  mark(stage: LatencyStage): void {
    if (this.marks[stage] === undefined) this.marks[stage] = this.now();
  }

  /** Close the turn and fold it into the rolling window. */
  end(): LatencySample {
    const end = this.now();
    const brain = this.marks.brain ?? this.receivedAt;
    const first = this.marks.firstSentence ?? end;
    const audio = this.marks.audio ?? end;
    return this.tracker.record({
      ts: end,
      chatToBrainMs: Math.max(0, brain - this.receivedAt),
      brainToFirstSentenceMs: Math.max(0, first - brain),
      firstSentenceToAudioMs: Math.max(0, audio - first),
      totalMs: Math.max(0, audio - this.receivedAt),
      streaming: this.streaming,
    });
  }
}

export class LatencyTracker {
  private samples: LatencySample[] = [];
  private readonly window: number;
  readonly budgetMs: number;
  readonly autoShrink: boolean;
  private readonly minTokens: number;
  private readonly minSamples: number;

  constructor(
    options: LatencyOptions = {},
    private readonly now: () => number = Date.now,
  ) {
    this.window = Math.max(1, options.window ?? 50);
    this.budgetMs = Math.max(1, options.budgetMs ?? 4000);
    this.autoShrink = options.autoShrink ?? false;
    this.minTokens = Math.max(1, options.minTokens ?? 64);
    this.minSamples = Math.max(1, options.minSamples ?? 5);
  }

  begin(streaming = false, receivedAt = this.now()): LatencyTurn {
    return new LatencyTurn(this, receivedAt, streaming, this.now);
  }

  record(sample: LatencySample): LatencySample {
    this.samples.push(sample);
    if (this.samples.length > this.window) this.samples.shift();
    return sample;
  }

  snapshot(): LatencySnapshot {
    const total = pct(this.samples.map((s) => s.totalMs));
    return {
      count: this.samples.length,
      total,
      chatToBrain: pct(this.samples.map((s) => s.chatToBrainMs)),
      brainToFirstSentence: pct(this.samples.map((s) => s.brainToFirstSentenceMs)),
      firstSentenceToAudio: pct(this.samples.map((s) => s.firstSentenceToAudioMs)),
      budgetMs: this.budgetMs,
      overBudget: this.samples.length >= this.minSamples && total.p95 > this.budgetMs,
    };
  }

  /**
   * New token budget for the brain, or null to leave it alone. Shrinks by 25%
   * when p95 is over budget; restores by 15% (up to `ceiling`) when p95 is
   * under half the budget. The window is cleared after a change so the next
   * decision is made on fresh turns.
   */
  adjust(current: number, ceiling: number): number | null {
    if (!this.autoShrink || this.samples.length < this.minSamples) return null;
    const p95 = this.snapshot().total.p95;
    let next: number | null = null;
    if (p95 > this.budgetMs && current > this.minTokens) {
      next = Math.max(this.minTokens, Math.floor(current * 0.75));
    } else if (p95 < this.budgetMs / 2 && current < ceiling) {
      next = Math.min(ceiling, Math.ceil(current * 1.15));
    }
    if (next !== null && next !== current) {
      this.samples = [];
      return next;
    }
    return null;
  }
}
