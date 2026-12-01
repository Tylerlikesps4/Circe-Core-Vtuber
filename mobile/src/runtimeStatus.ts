// Read-only status endpoints of the PC runtime gateway (src/runtime.ts / src/stream.ts).
// Each probe resolves to one of: ok (data), off (404 = feature/flag not enabled), or error.

export type Probe<T> =
  | { state: "ok"; data: T }
  | { state: "off" }
  | { state: "error"; message: string };

/** GET /arbiter (only registered when CIRCE_ARBITER or CIRCE_BARGE_IN is on). */
export interface ArbiterStatus {
  busy: boolean;
  current: {
    source: string;
    priority: number;
    text: string;
    requestedAt: number;
    grantedAt: number;
    playingAt: number | null;
  } | null;
  queued: { source: string; priority: number }[];
  granted: number;
  dropped: number;
  interrupted: number;
}

/** GET /decisions?limit=N (most recent first). */
export interface DecisionEntry {
  ts: number;
  actor: string;
  action: string;
  reason: string;
  source?: number;
}

export interface Percentiles {
  p50: number;
  p95: number;
}

/** GET /latency */
export interface LatencyStatus {
  count: number;
  total: Percentiles;
  chatToBrain: Percentiles;
  brainToFirstSentence: Percentiles;
  firstSentenceToAudio: Percentiles;
  budgetMs: number;
  overBudget: boolean;
  maxTokens: number | null;
}

export interface RuntimeSnapshot {
  health: Probe<true>;
  arbiter: Probe<ArbiterStatus>;
  decisions: Probe<DecisionEntry[]>;
  latency: Probe<LatencyStatus>;
  at: number;
}

const TIMEOUT_MS = 4000;

async function getJson(url: string): Promise<{ status: number; body: any }> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers: { Accept: "application/json" }, signal: ctrl.signal });
    const body = await res.json().catch(() => null);
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

async function probe<T>(url: string, pick: (body: any) => T | null): Promise<Probe<T>> {
  try {
    const { status, body } = await getJson(url);
    if (status === 404) return { state: "off" };
    if (status < 200 || status >= 300) return { state: "error", message: body?.error ?? `HTTP ${status}` };
    const data = body && body.ok !== false ? pick(body) : null;
    if (data === null) return { state: "error", message: body?.error ?? "unexpected response" };
    return { state: "ok", data };
  } catch (e) {
    const msg = (e as Error)?.name === "AbortError" ? "timed out" : (e as Error)?.message || "network error";
    return { state: "error", message: msg };
  }
}

const num = (v: unknown, d = 0) => (typeof v === "number" && isFinite(v) ? v : d);
const pct = (v: any): Percentiles => ({ p50: num(v?.p50), p95: num(v?.p95) });

export function parseArbiter(b: any): ArbiterStatus | null {
  if (!b || typeof b.busy !== "boolean") return null;
  const c = b.current;
  return {
    busy: b.busy,
    current:
      c && typeof c === "object"
        ? {
            source: String(c.source ?? "?"),
            priority: num(c.priority),
            text: String(c.text ?? ""),
            requestedAt: num(c.requestedAt),
            grantedAt: num(c.grantedAt),
            playingAt: typeof c.playingAt === "number" ? c.playingAt : null,
          }
        : null,
    queued: Array.isArray(b.queued)
      ? b.queued.map((q: any) => ({ source: String(q?.source ?? "?"), priority: num(q?.priority) }))
      : [],
    granted: num(b.granted),
    dropped: num(b.dropped),
    interrupted: num(b.interrupted),
  };
}

export function parseDecisions(b: any): DecisionEntry[] | null {
  if (!b || !Array.isArray(b.decisions)) return null;
  return b.decisions
    .filter((d: any) => d && typeof d === "object")
    .map((d: any) => ({
      ts: num(d.ts),
      actor: String(d.actor ?? "?"),
      action: String(d.action ?? ""),
      reason: String(d.reason ?? ""),
      source: typeof d.source === "number" ? d.source : undefined,
    }));
}

export function parseLatency(b: any): LatencyStatus | null {
  if (!b || typeof b.count !== "number") return null;
  return {
    count: b.count,
    total: pct(b.total),
    chatToBrain: pct(b.chatToBrain),
    brainToFirstSentence: pct(b.brainToFirstSentence),
    firstSentenceToAudio: pct(b.firstSentenceToAudio),
    budgetMs: num(b.budgetMs),
    overBudget: b.overBudget === true,
    maxTokens: typeof b.maxTokens === "number" ? b.maxTokens : null,
  };
}

/** Probe every status endpoint in parallel; never throws. */
export async function fetchRuntime(base: string, decisionLimit = 20): Promise<RuntimeSnapshot> {
  const [health, arbiter, decisions, latency] = await Promise.all([
    probe<true>(`${base}/health`, (b) => (b?.ok ? true : null)),
    probe(`${base}/arbiter`, parseArbiter),
    probe(`${base}/decisions?limit=${decisionLimit}`, parseDecisions),
    probe(`${base}/latency`, parseLatency),
  ]);
  return { health, arbiter, decisions, latency, at: Date.now() };
}

/** "12s ago", "3m ago", "1h ago". */
export function ago(ts: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ts) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  return `${Math.floor(s / 3600)}h ago`;
}
