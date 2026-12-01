import type { CirceEvent, EventBus } from "./bus.js";

/**
 * Decision log: whenever Circe acts unprompted (the autopilot speaks up, a goal
 * activates or advances on its own, the latency budget shrinks, the fallback
 * ladder kicks in), record WHY in plain words. Each entry is emitted as a
 * `decision` bus event (so the dashboard's SSE feed shows it live) and kept in
 * a small ring buffer served at GET /decisions.
 */
export interface Decision {
  ts: number;
  /** Who decided: "autopilot", "goals", "latency", "fallback", "obs", ... */
  actor: string;
  /** What it did. */
  action: string;
  /** Why, in plain words. */
  reason: string;
  /** Bus seq of the event that triggered it, when there is one. */
  source?: number;
}

function names(users: unknown): string {
  if (!Array.isArray(users)) return "";
  const unique = [...new Set(users.filter((u): u is string => typeof u === "string"))];
  if (unique.length === 0) return "";
  return unique.length <= 3 ? unique.join(", ") : `${unique.slice(0, 3).join(", ")} +${unique.length - 3}`;
}

/** Translate a bus event into a decision, or null when it is not one. */
export function decisionFor(event: CirceEvent): Omit<Decision, "ts"> | null {
  switch (event.type) {
    case "autopilot-fire": {
      const who = names(event.users);
      const count = Number(event.messages) || 0;
      const reason =
        event.reason === "direct-question"
          ? `${who || "a chatter"} asked her a question directly`
          : event.reason === "batch"
            ? `${count} chat lines piled up (${who})`
            : `chat went quiet with ${count} unanswered line${count === 1 ? "" : "s"} (${who})`;
      return { actor: "autopilot", action: "spoke up unprompted", reason, source: event.seq };
    }
    case "goal-active":
      return {
        actor: "goals",
        action: `started goal "${String(event.description ?? event.id ?? "?")}"`,
        reason: "it was next in the queue and its conditions allowed it",
        source: event.seq,
      };
    case "goal-step":
      return {
        actor: "goals",
        action: `moved to step ${Number(event.index) + 1}/${String(event.totalSteps ?? "?")}`,
        reason: typeof event.reason === "string" && event.reason ? event.reason : "the previous step was done",
        source: event.seq,
      };
    case "goal-done":
      return {
        actor: "goals",
        action: `completed goal "${String(event.description ?? event.id ?? "?")}"`,
        reason: "its success condition was met",
        source: event.seq,
      };
    case "obs-scene":
      return {
        actor: "obs",
        action: `switched to scene "${String(event.scene)}"`,
        reason: String(event.reason ?? "requested"),
        source: event.seq,
      };
    default:
      return null;
  }
}

export class DecisionLog {
  private readonly entries: Decision[] = [];
  private readonly max: number;
  private readonly unsubscribe: () => void;

  constructor(
    private readonly bus: EventBus,
    options: { max?: number } = {},
  ) {
    this.max = Math.max(1, options.max ?? 50);
    this.unsubscribe = bus.on((event) => {
      if (event.type === "decision") return;
      const decision = decisionFor(event);
      if (decision) this.record(decision);
    });
  }

  /** Record a decision directly (for actors that do not emit their own event). */
  record(decision: Omit<Decision, "ts">): Decision {
    const entry: Decision = { ts: Date.now(), ...decision };
    this.entries.push(entry);
    if (this.entries.length > this.max) this.entries.shift();
    this.bus.emit("decision", { ...entry });
    return entry;
  }

  /** Most recent first. */
  list(limit = this.max): Decision[] {
    return this.entries.slice(-limit).reverse();
  }

  stop(): void {
    this.unsubscribe();
  }
}
