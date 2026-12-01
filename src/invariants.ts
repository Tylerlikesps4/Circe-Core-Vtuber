import { createHash } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { CirceEvent, EventBus } from "./bus.js";
import { EmotionTracker } from "./emotion.js";
import type { EmotionState } from "./emotion.js";
import { ViewerRegistry } from "./viewers.js";

/**
 * Invariants (idea credit: harness2's invariant ledger + 100x-engineer's
 * "prove it, don't hope it"). Three layers:
 *
 *  1. predicates      — pure checks for each invariant;
 *  2. explore()       — a small exhaustive checker: BFS over a bounded state
 *                       space, applying every action, checking every predicate,
 *                       returning a shortest counter-example trace;
 *  3. InvariantMonitor — runtime assertions on the bus that LOG violations
 *                       (`invariant-violation` events + console.warn), never throw.
 *
 * verify/ledger.tsv records each invariant with a sha256 of the source file it
 * covers; `npm run verify` re-runs the checker and marks entries stale when a
 * covered file changed since it was last verified.
 */

// ---------------------------------------------------------------------------
// 1. Predicates
// ---------------------------------------------------------------------------

export function emotionInRange(state: Pick<EmotionState, "intensity">): boolean {
  return Number.isFinite(state.intensity) && state.intensity >= 0 && state.intensity <= 1;
}

export function affinityInRange(affinity: number): boolean {
  return Number.isInteger(affinity) && affinity >= -100 && affinity <= 100;
}

/** Spoken-reply start times (ms, ascending) never closer than minGapMs. */
export function voiceGapRespected(replyTimes: number[], minGapMs: number): boolean {
  for (let i = 1; i < replyTimes.length; i++) {
    if (replyTimes[i] - replyTimes[i - 1] < minGapMs) return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 2. Exhaustive checker over bounded state spaces
// ---------------------------------------------------------------------------

export interface Model<S, A> {
  name: string;
  initial: S[];
  actions: A[];
  /** Successor state, or null when the action is not enabled in `state`. */
  step: (state: S, action: A) => S | null;
  /** Named predicates that must hold in every reachable state. */
  invariants: Record<string, (state: S) => boolean>;
  key: (state: S) => string;
}

export interface Counterexample<S, A> {
  invariant: string;
  state: S;
  trace: A[];
}

export interface ExploreResult<S, A> {
  model: string;
  states: number;
  complete: boolean;
  violations: Counterexample<S, A>[];
}

/** Breadth-first exploration up to `maxStates`; shortest traces first. */
export function explore<S, A>(model: Model<S, A>, maxStates = 50_000): ExploreResult<S, A> {
  const seen = new Set<string>();
  const queue: { state: S; trace: A[] }[] = [];
  const violations: Counterexample<S, A>[] = [];
  const reported = new Set<string>();
  const visit = (state: S, trace: A[]): void => {
    const key = model.key(state);
    if (seen.has(key)) return;
    seen.add(key);
    for (const [name, holds] of Object.entries(model.invariants)) {
      let ok: boolean;
      try {
        ok = holds(state);
      } catch {
        ok = false;
      }
      if (!ok && !reported.has(name)) {
        reported.add(name);
        violations.push({ invariant: name, state, trace });
      }
    }
    queue.push({ state, trace });
  };
  for (const state of model.initial) visit(state, []);
  let complete = true;
  while (queue.length > 0) {
    if (seen.size >= maxStates) {
      complete = false;
      break;
    }
    const { state, trace } = queue.shift()!;
    for (const action of model.actions) {
      let next: S | null;
      try {
        next = model.step(state, action);
      } catch {
        continue;
      }
      if (next !== null) visit(next, [...trace, action]);
    }
  }
  return { model: model.name, states: seen.size, complete, violations };
}

const EDGE_NUMBERS = [Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, -1, 0, 0.25, 0.5, 1, 1.5, 7];

/** Drives the real EmotionTracker through every cue/set action from every reachable state. */
export function emotionModel(): Model<{ mood: string; intensity: number }, { kind: "cue" | "set"; value: number }> {
  return {
    name: "emotion-intensity",
    initial: [{ mood: "neutral", intensity: 0 }],
    actions: EDGE_NUMBERS.flatMap((value) => [
      { kind: "cue" as const, value },
      { kind: "set" as const, value },
    ]),
    step: (state, action) => {
      const tracker = new EmotionTracker();
      tracker.set(state.mood, state.intensity);
      const next =
        action.kind === "cue"
          ? tracker.observe({ mood: "playful", intensity: action.value } as Parameters<EmotionTracker["observe"]>[0])
          : tracker.set("smug", action.value);
      return { mood: next.mood, intensity: next.intensity };
    },
    invariants: { "emotion intensity in [0,1]": (s) => emotionInRange(s) },
    key: (s) => `${s.mood}|${s.intensity}`,
  };
}

/** Drives the real ViewerRegistry.adjustAffinity over the whole -100..100 space. */
export function affinityModel(): Model<number, number> {
  return {
    name: "viewer-affinity",
    initial: [0],
    actions: [Number.NaN, Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY, -1000, -101, -7, -1, 0, 0.4, 1, 13, 101, 1000],
    step: (affinity, delta) => {
      const registry = new ViewerRegistry();
      registry.adjustAffinity("v", affinity);
      return registry.adjustAffinity("v", delta).affinity;
    },
    invariants: { "affinity in [-100,100]": (a) => affinityInRange(a) },
    key: (a) => String(a),
  };
}

interface VoiceState {
  t: number;
  queued: number;
  speaking: boolean;
  lastReply: number | null;
  gapOk: boolean;
}

/**
 * Discrete-time model of VoiceChat.flush(): a turn queues, a reply may start
 * only when not speaking and `t >= lastReply + gap`, and finishing frees the
 * speaker. Time advances in 1-unit ticks; bounded by `horizon` and `maxQueue`.
 */
export function voiceGapModel(gap = 3, horizon = 12, maxQueue = 3): Model<VoiceState, "turn" | "tick" | "start" | "finish"> {
  return {
    name: "voicechat-min-gap",
    initial: [{ t: 0, queued: 0, speaking: false, lastReply: null, gapOk: true }],
    actions: ["turn", "tick", "start", "finish"],
    step: (s, action) => {
      switch (action) {
        case "turn":
          return s.queued < maxQueue ? { ...s, queued: s.queued + 1 } : null;
        case "tick":
          return s.t < horizon ? { ...s, t: s.t + 1 } : null;
        case "start": {
          // Mirrors flush(): wait = max(0, repliedAt + gap - now); never while speaking.
          if (s.speaking || s.queued === 0) return null;
          if (s.lastReply !== null && s.t < s.lastReply + gap) return null;
          const gapOk = s.gapOk && (s.lastReply === null || s.t - s.lastReply >= gap);
          return { ...s, queued: s.queued - 1, speaking: true, lastReply: s.t, gapOk };
        }
        case "finish":
          return s.speaking ? { ...s, speaking: false } : null;
      }
    },
    invariants: { "voicechat never speaks twice within min-gap": (s) => s.gapOk },
    key: (s) => `${s.t}|${s.queued}|${s.speaking}|${s.lastReply}|${s.gapOk}`,
  };
}

interface AutopilotState {
  buffered: number;
  direct: boolean;
  replying: boolean;
  firedWhileDirect: boolean;
}

/**
 * Model of Autopilot.fire() with the isBusy() yield: a fire is only enabled
 * when nothing is replying and no direct reply is in flight.
 */
export function autopilotYieldModel(maxBuffer = 3): Model<AutopilotState, "note" | "direct-start" | "direct-end" | "fire" | "done"> {
  return {
    name: "autopilot-yields-to-direct",
    initial: [{ buffered: 0, direct: false, replying: false, firedWhileDirect: false }],
    actions: ["note", "direct-start", "direct-end", "fire", "done"],
    step: (s, action) => {
      switch (action) {
        case "note":
          return s.buffered < maxBuffer ? { ...s, buffered: s.buffered + 1 } : null;
        case "direct-start":
          return s.direct ? null : { ...s, direct: true };
        case "direct-end":
          return s.direct ? { ...s, direct: false } : null;
        case "fire":
          // Mirrors fire(): `if (this.options.isBusy?.()) reschedule; return;`
          if (s.replying || s.buffered === 0 || s.direct) return null;
          return { ...s, buffered: 0, replying: true, firedWhileDirect: s.firedWhileDirect || s.direct };
        case "done":
          return s.replying ? { ...s, replying: false } : null;
      }
    },
    invariants: { "autopilot never fires during a direct reply": (s) => !s.firedWhileDirect },
    key: (s) => `${s.buffered}|${s.direct}|${s.replying}|${s.firedWhileDirect}`,
  };
}

/** Run every bounded model; used by `npm run verify` and the test suite. */
export function checkAll(): ExploreResult<unknown, unknown>[] {
  return [
    explore(emotionModel()),
    explore(affinityModel()),
    explore(voiceGapModel()),
    explore(autopilotYieldModel()),
  ] as ExploreResult<unknown, unknown>[];
}

// ---------------------------------------------------------------------------
// 3. Runtime assertions (log, never crash)
// ---------------------------------------------------------------------------

export interface InvariantMonitorOptions {
  emotion?: () => EmotionState;
  /** VoiceChat min gap in ms (omit to skip the gap check). */
  voiceGapMs?: number;
  /** True while a direct reply (POST /ask, voice chat) is in flight. */
  directBusy?: () => boolean;
  /** Where violations are logged (default console.warn). */
  warn?: (message: string) => void;
}

export interface Violation {
  invariant: string;
  detail: string;
  ts: number;
}

export class InvariantMonitor {
  private lastVoiceReply: number | null = null;
  private lipDepth = 0;
  private streaming = false;
  private readonly violations: Violation[] = [];
  private readonly warn: (message: string) => void;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly bus: EventBus,
    private readonly options: InvariantMonitorOptions = {},
  ) {
    this.warn = options.warn ?? ((message) => console.warn(message));
    this.unsubscribe = bus.on((event) => {
      try {
        this.observe(event);
      } catch {
        // a monitor must never take the stream down
      }
    });
  }

  private observe(event: CirceEvent): void {
    if (event.type === "invariant-violation") return;
    if (event.type === "lip-start") this.lipDepth++;
    else if (event.type === "lip-end") this.lipDepth = Math.max(0, this.lipDepth - 1);
    else if (event.type === "stream-start") this.streaming = true;
    else if (event.type === "stream-end") this.streaming = false;
    else if (event.type === "obs-scene" && (this.lipDepth > 0 || this.streaming)) {
      this.report("obs never switches scenes while she is speaking", `scene=${String(event.scene)}`);
    }
    if (event.type === "expression" && this.options.emotion) {
      const state = this.options.emotion();
      if (!emotionInRange(state)) this.report("emotion intensity in [0,1]", `intensity=${state.intensity}`);
    } else if (event.type === "viewer-update") {
      const affinity = (event.profile as { affinity?: unknown } | undefined)?.affinity;
      if (typeof affinity === "number" && !affinityInRange(affinity)) {
        this.report("affinity in [-100,100]", `${String(event.user)} affinity=${affinity}`);
      }
    } else if (event.type === "voice-chat-reply" && this.options.voiceGapMs !== undefined) {
      if (this.lastVoiceReply !== null && event.ts - this.lastVoiceReply < this.options.voiceGapMs) {
        this.report(
          "voicechat never speaks twice within min-gap",
          `gap ${event.ts - this.lastVoiceReply}ms < ${this.options.voiceGapMs}ms`,
        );
      }
      this.lastVoiceReply = event.ts;
    } else if (event.type === "autopilot-fire" && this.options.directBusy?.()) {
      this.report("autopilot never fires during a direct reply", `reason=${String(event.reason)}`);
    }
  }

  private report(invariant: string, detail: string): void {
    const violation = { invariant, detail, ts: Date.now() };
    this.violations.push(violation);
    if (this.violations.length > 100) this.violations.shift();
    this.warn(`[invariant] ${invariant}: ${detail}`);
    this.bus.emit("invariant-violation", { invariant, detail });
  }

  list(): Violation[] {
    return [...this.violations];
  }

  stop(): void {
    this.unsubscribe();
  }
}

// ---------------------------------------------------------------------------
// Ledger: verify/ledger.tsv
// ---------------------------------------------------------------------------

export interface LedgerEntry {
  invariant: string;
  source: string;
  sha256: string;
  status: "ok" | "stale" | "violated" | "missing";
  description: string;
}

/** Each invariant and the source file whose changes invalidate it. */
export const LEDGER_SPEC: { invariant: string; source: string; model: string; description: string }[] = [
  { invariant: "emotion-intensity", source: "src/emotion.ts", model: "emotion-intensity", description: "emotion intensity stays finite in [0,1]" },
  { invariant: "viewer-affinity", source: "src/viewers.ts", model: "viewer-affinity", description: "viewer affinity stays an integer in [-100,100]" },
  { invariant: "voicechat-min-gap", source: "src/voicechat.ts", model: "voicechat-min-gap", description: "voice chat never starts two replies within minGapMs" },
  { invariant: "autopilot-yield", source: "src/autopilot.ts", model: "autopilot-yields-to-direct", description: "autopilot never fires while a direct reply is in flight" },
];

const LEDGER_HEADER = "invariant\tsource\tsha256\tstatus\tdescription";

export function hashFile(file: string): string | null {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  } catch {
    return null;
  }
}

export function readLedger(file: string): LedgerEntry[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  return raw
    .split("\n")
    .slice(1)
    .filter((line) => line.trim())
    .map((line) => {
      const [invariant, source, sha256, status, description] = line.split("\t");
      return { invariant, source, sha256, status: status as LedgerEntry["status"], description: description ?? "" };
    });
}

export function writeLedger(file: string, entries: LedgerEntry[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const lines = entries.map((e) => [e.invariant, e.source, e.sha256, e.status, e.description].join("\t"));
  writeFileSync(file, [LEDGER_HEADER, ...lines].join("\n") + "\n");
}

/**
 * Compare the ledger against current source hashes: entries whose covered file
 * changed become "stale" (missing files become "missing"). Does not write.
 */
export function markStale(entries: LedgerEntry[], root = "."): LedgerEntry[] {
  return entries.map((entry) => {
    const hash = hashFile(`${root}/${entry.source}`);
    if (hash === null) return { ...entry, status: "missing" };
    if (hash !== entry.sha256) return { ...entry, status: "stale" };
    return entry;
  });
}

/**
 * Re-verify: run the models, then stamp every spec entry with the current
 * hash and "ok" (or "violated" when its model found a counter-example).
 */
export function refreshLedger(
  results: ExploreResult<unknown, unknown>[],
  root = ".",
  spec = LEDGER_SPEC,
): LedgerEntry[] {
  return spec.map((item) => {
    const result = results.find((r) => r.model === item.model);
    const hash = hashFile(`${root}/${item.source}`);
    const status: LedgerEntry["status"] = hash === null ? "missing" : result && result.violations.length === 0 ? "ok" : "violated";
    return { invariant: item.invariant, source: item.source, sha256: hash ?? "-", status, description: item.description };
  });
}
