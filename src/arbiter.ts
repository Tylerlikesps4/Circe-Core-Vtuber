/**
 * Speech arbiter (idea credit: MIO-456/Lumi_Nox, which routes every voice line
 * through one floor-holder). Exactly one line holds the floor at a time; every
 * other line asks for it with a policy:
 *
 * - `queue`         wait in line (higher priority first, then oldest first)
 * - `drop_if_busy`  skip the line when anyone already holds the floor
 * - `interrupt`     cut the current line off when it has equal or lower
 *                   priority, then speak next; otherwise wait in line
 *
 * The task that speaks a granted line receives an AbortSignal; playback that
 * honors it stops the moment the line is interrupted. Pure logic, no timers.
 */
export type FloorPolicy = "queue" | "drop_if_busy" | "interrupt";
export type SpeechSource = "autopilot" | "chat" | "duet" | "voice" | "system";

export interface FloorRequest {
  source: SpeechSource;
  policy?: FloorPolicy;
  /** Higher wins the queue and can interrupt lower (default per source). */
  priority?: number;
  /** The line itself, so an interruption can report how far she got. */
  text?: string;
}

export interface FloorHolder {
  id: number;
  source: SpeechSource;
  priority: number;
  text: string;
  requestedAt: number;
  grantedAt: number;
  /** When audio actually started (set by markPlaying); null while synthesizing. */
  playingAt: number | null;
}

export interface FloorOutcome<T> {
  granted: boolean;
  /** Why the line did not play, or was cut short. */
  reason?: "busy" | "interrupted" | "cleared";
  interrupted?: boolean;
  result?: T;
  waitedMs: number;
}

export interface InterruptInfo {
  source: SpeechSource;
  text: string;
  /** ms of audio played before the cut (0 when it was still synthesizing). */
  playedMs: number;
  by: string;
}

export interface ArbiterState {
  busy: boolean;
  current: Omit<FloorHolder, "id"> | null;
  queued: { source: SpeechSource; priority: number }[];
  granted: number;
  dropped: number;
  interrupted: number;
}

export const DEFAULT_PRIORITY: Record<SpeechSource, number> = {
  system: 0,
  autopilot: 1,
  duet: 2,
  chat: 2,
  voice: 3,
};

export const DEFAULT_POLICY: Record<SpeechSource, FloorPolicy> = {
  system: "drop_if_busy",
  autopilot: "drop_if_busy",
  duet: "queue",
  chat: "queue",
  voice: "queue",
};

interface Waiter {
  id: number;
  request: Required<Omit<FloorRequest, "text">> & { text: string };
  requestedAt: number;
  grant: () => void;
  cancel: () => void;
}

export interface ArbiterOptions {
  /** Per-source priority overrides. */
  priorities?: Partial<Record<SpeechSource, number>>;
  /** Per-source default policy overrides. */
  policies?: Partial<Record<SpeechSource, FloorPolicy>>;
  /** Monotonic clock (default performance.now). */
  now?: () => number;
  /** Fired on every floor change (granted / released / dropped / interrupted). */
  onChange?: (event: string, detail: Record<string, unknown>) => void;
}

export class SpeechArbiter {
  private current: (FloorHolder & { controller: AbortController }) | null = null;
  private waiters: Waiter[] = [];
  /** A queued line was handed the floor but its task has not started yet. */
  private reserved = false;
  private seq = 0;
  private counts = { granted: 0, dropped: 0, interrupted: 0 };
  private lastInterrupt: InterruptInfo | null = null;
  private readonly now: () => number;

  constructor(private readonly options: ArbiterOptions = {}) {
    this.now = options.now ?? (() => performance.now());
  }

  priorityOf(source: SpeechSource): number {
    return this.options.priorities?.[source] ?? DEFAULT_PRIORITY[source] ?? 0;
  }

  policyOf(source: SpeechSource): FloorPolicy {
    return this.options.policies?.[source] ?? DEFAULT_POLICY[source] ?? "queue";
  }

  get busy(): boolean {
    return this.current !== null || this.reserved;
  }

  /**
   * Ask for the floor and run `task` once granted. The task gets an
   * AbortSignal that fires if the line is interrupted. Never throws for floor
   * reasons; the task's own errors propagate.
   */
  async speak<T>(request: FloorRequest, task: (signal: AbortSignal) => Promise<T>): Promise<FloorOutcome<T>> {
    const full = {
      source: request.source,
      policy: request.policy ?? this.policyOf(request.source),
      priority: request.priority ?? this.priorityOf(request.source),
      text: request.text ?? "",
    };
    const requestedAt = this.now();
    if (this.busy) {
      if (full.policy === "drop_if_busy") {
        this.counts.dropped++;
        this.emit("dropped", { source: full.source, holder: this.current?.source ?? "handoff" });
        return { granted: false, reason: "busy", waitedMs: 0 };
      }
      if (full.policy === "interrupt" && this.current && full.priority >= this.current.priority) {
        this.interrupt(full.source);
      }
      const granted = await this.wait(full, requestedAt);
      if (!granted) return { granted: false, reason: "cleared", waitedMs: this.now() - requestedAt };
    }
    return this.run(full, requestedAt, task);
  }

  /** Mark that audio for the current line actually started playing. */
  markPlaying(): void {
    if (this.current && this.current.playingAt === null) this.current.playingAt = this.now();
  }

  /**
   * Cut off the line holding the floor. Returns what was cut (and how much of
   * it had played), or null when nobody was speaking.
   */
  interrupt(by = "manual"): InterruptInfo | null {
    const holder = this.current;
    if (!holder || holder.controller.signal.aborted) return null;
    const info: InterruptInfo = {
      source: holder.source,
      text: holder.text,
      playedMs: holder.playingAt === null ? 0 : Math.max(0, this.now() - holder.playingAt),
      by,
    };
    holder.controller.abort();
    this.counts.interrupted++;
    this.lastInterrupt = info;
    this.emit("interrupted", { ...info });
    return info;
  }

  /** Drop everything waiting (e.g. on shutdown or an emergency scene). */
  clear(): number {
    const waiting = this.waiters.splice(0);
    this.emit("cleared", { count: waiting.length });
    for (const w of waiting) w.cancel();
    return waiting.length;
  }

  /** The most recent interruption, if any. */
  lastInterruption(): InterruptInfo | null {
    return this.lastInterrupt;
  }

  state(): ArbiterState {
    const c = this.current;
    return {
      busy: this.busy,
      current: c
        ? {
            source: c.source,
            priority: c.priority,
            text: c.text,
            requestedAt: c.requestedAt,
            grantedAt: c.grantedAt,
            playingAt: c.playingAt,
          }
        : null,
      queued: this.waiters.map((w) => ({ source: w.request.source, priority: w.request.priority })),
      ...this.counts,
    };
  }

  private wait(request: Waiter["request"], requestedAt: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const waiter: Waiter = {
        id: ++this.seq,
        request,
        requestedAt,
        grant: () => resolve(true),
        cancel: () => resolve(false),
      };
      // interrupt-policy lines jump ahead of everything at their priority.
      const idx = this.waiters.findIndex((w) =>
        request.policy === "interrupt" ? w.request.priority <= request.priority : w.request.priority < request.priority,
      );
      if (idx === -1) this.waiters.push(waiter);
      else this.waiters.splice(idx, 0, waiter);
      this.emit("queued", { source: request.source, depth: this.waiters.length });
    });
  }

  private async run<T>(
    request: Waiter["request"],
    requestedAt: number,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<FloorOutcome<T>> {
    const controller = new AbortController();
    const grantedAt = this.now();
    this.reserved = false;
    this.current = {
      id: ++this.seq,
      source: request.source,
      priority: request.priority,
      text: request.text,
      requestedAt,
      grantedAt,
      playingAt: null,
      controller,
    };
    this.counts.granted++;
    this.emit("granted", { source: request.source, priority: request.priority, waitedMs: grantedAt - requestedAt });
    try {
      const result = await task(controller.signal);
      const interrupted = controller.signal.aborted;
      return {
        granted: true,
        result,
        interrupted,
        ...(interrupted ? { reason: "interrupted" as const } : {}),
        waitedMs: grantedAt - requestedAt,
      };
    } finally {
      this.current = null;
      const next = this.waiters.shift();
      // Hand the floor over synchronously so nobody can slip in between.
      if (next) {
        this.reserved = true;
        next.grant();
      }
      this.emit("released", { source: request.source, next: next?.request.source ?? null });
    }
  }

  private emit(event: string, detail: Record<string, unknown>): void {
    try {
      this.options.onChange?.(event, detail);
    } catch {
      // observers must never break the floor
    }
  }
}

/** Approximate the words already spoken after `playedMs` of audio at `wpm`. */
export function spokenPrefix(text: string, playedMs: number, wpm = 155): string {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0 || playedMs <= 0) return "";
  const count = Math.min(words.length, Math.floor(playedMs / (60_000 / wpm)));
  return words.slice(0, count).join(" ");
}
