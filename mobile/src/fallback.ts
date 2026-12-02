// Pure model-fallback logic for Standalone mode: error classification, fallback ordering,
// retry/fallback sequencing and user-facing messages. No React Native imports, so it runs
// under plain Node too (scripts/test-fallback.mjs, Node >= 22.18 strips the types).

export type FailKind = "rate" | "overload" | "timeout" | "network" | "auth" | "credits" | "bad" | "other";

export interface ChatFailure {
  model: string;
  status: number; // HTTP status (0 = none / transport failure)
  code?: number; // error.code from an OpenRouter-style error body
  kind: FailKind;
  retryable: boolean; // worth retrying / falling back
  provider?: string; // error.metadata.provider_name, e.g. "Nvidia"
  message: string;
  raw: string; // raw body / detail for the "details" expander
  retryAfterMs?: number;
}

export interface BodyError {
  code?: number;
  message?: string;
  provider?: string;
  detail?: string;
}

export type AttemptResult = { ok: true; text: string } | { ok: false; failure: ChatFailure } | { ok: false; aborted: true };

/** Static fallback list used when the OpenRouter models fetch fails. */
export const STATIC_FREE_FALLBACKS = [
  "google/gemma-4-31b-it:free",
  "google/gemma-4-26b-a4b-it:free",
  "nvidia/nemotron-3.5-super-vl:free",
  "nvidia/nemotron-3.5-lightning:free",
  "baidu/ernie-5.5-flash-preview:free",
];

export const MAX_FALLBACKS = 5; // fallback models tried per message, after the primary retry
export const DEFAULT_BACKOFF_MS = 1000;
export const MAX_BACKOFF_MS = 3000;
export const CHAIN_DEADLINE_MS = 120_000; // stop starting new attempts after this long

const STRING_CODES: Record<string, number> = {
  rate_limit: 429,
  rate_limit_exceeded: 429,
  rate_limited: 429,
  too_many_requests: 429,
  server_error: 502,
  overloaded: 503,
  overloaded_error: 503,
  service_unavailable: 503,
  timeout: 504,
  gateway_timeout: 504,
};

function toCode(c: unknown): number | undefined {
  if (typeof c === "number" && Number.isFinite(c)) return c;
  if (typeof c === "string") {
    if (/^\d{3}$/.test(c.trim())) return Number(c.trim());
    const k = c.trim().toLowerCase();
    if (k in STRING_CODES) return STRING_CODES[k];
  }
  return undefined;
}

/** Pull an OpenRouter/OpenAI-style error out of a parsed JSON object (whole body or one SSE chunk). */
export function extractError(obj: any): BodyError | null {
  if (!obj || typeof obj !== "object") return null;
  const e = obj.error;
  const finishedWithError = obj?.choices?.[0]?.finish_reason === "error";
  if (!e && !finishedWithError) return null;
  if (typeof e === "string") return { message: e };
  const meta = (e && typeof e === "object" && e.metadata) || {};
  let detail: string | undefined;
  if (typeof meta.raw === "string") detail = meta.raw;
  else if (meta.raw != null) detail = JSON.stringify(meta.raw);
  return {
    code: toCode(e?.code) ?? toCode(e?.status) ?? (finishedWithError ? 502 : undefined),
    message: typeof e?.message === "string" ? e.message : finishedWithError ? "stream ended with an error" : undefined,
    provider: typeof meta.provider_name === "string" ? meta.provider_name : undefined,
    detail,
  };
}

/** Parse a response body (plain JSON, or SSE text with `data:` lines) for an error object. */
export function parseErrorBody(text: string | undefined | null): BodyError | null {
  if (!text) return null;
  const t = text.trim();
  try {
    return extractError(JSON.parse(t));
  } catch {
    /* maybe SSE */
  }
  for (const line of t.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const d = line.slice(5).trim();
    if (!d || d === "[DONE]") continue;
    try {
      const err = extractError(JSON.parse(d));
      if (err) return err;
    } catch {
      /* ignore */
    }
  }
  return null;
}

/** Retry-After: delta-seconds or an HTTP date. */
export function parseRetryAfter(v: string | null | undefined, now = Date.now()): number | undefined {
  if (!v) return undefined;
  const s = v.trim();
  if (/^\d+(\.\d+)?$/.test(s)) return Math.round(Number(s) * 1000);
  const d = Date.parse(s);
  return Number.isFinite(d) ? Math.max(0, d - now) : undefined;
}

export function backoffMs(f: ChatFailure): number {
  return Math.min(Math.max(f.retryAfterMs ?? DEFAULT_BACKOFF_MS, 0), MAX_BACKOFF_MS);
}

export function classify(input: {
  model: string;
  status?: number;
  bodyText?: string | null;
  bodyError?: BodyError | null;
  transport?: "timeout" | "network";
  retryAfter?: string | null;
  now?: number;
}): ChatFailure {
  const status = input.status ?? 0;
  const err = input.bodyError ?? parseErrorBody(input.bodyText);
  const raw = (input.bodyText ?? (input.bodyError ? JSON.stringify(input.bodyError) : "")).slice(0, 2000);
  const retryAfterMs = parseRetryAfter(input.retryAfter, input.now);
  const base = { model: input.model, status, code: err?.code, provider: err?.provider, raw, retryAfterMs };
  if (input.transport === "timeout")
    return { ...base, kind: "timeout", retryable: true, message: "no response (timed out)", raw: raw || "timeout" };
  if (input.transport === "network")
    return { ...base, kind: "network", retryable: true, message: "network error", raw: raw || "network error" };

  const code = err?.code;
  const text = `${err?.message ?? ""} ${err?.detail ?? ""}`;
  const message = err?.message || (status ? `HTTP ${status}` : "error");
  const is5xx = (n?: number) => n !== undefined && n >= 500 && n < 600;
  if (status === 429 || code === 429 || /rate.?limit/i.test(text))
    return { ...base, kind: "rate", retryable: true, message };
  if (status === 504 || code === 504 || code === 408)
    return { ...base, kind: "timeout", retryable: true, message };
  if (status === 502 || status === 503 || is5xx(code))
    return { ...base, kind: /overload|capacity|unavailable|busy/i.test(text) || status === 503 || code === 503 ? "overload" : "other", retryable: true, message };
  if (status === 401 || status === 403 || code === 401 || code === 403)
    return { ...base, kind: "auth", retryable: false, message };
  if (status === 402 || code === 402) return { ...base, kind: "credits", retryable: false, message };
  if ((status >= 400 && status < 500) || (code !== undefined && code >= 400 && code < 500))
    return { ...base, kind: "bad", retryable: false, message };
  return { ...base, kind: "other", retryable: false, message };
}

export const providerOf = (model: string) => (model.includes("/") ? model.split("/")[0].toLowerCase() : "");

/** Drop the failing model and duplicates; models from a different provider come first (stable). */
export function orderFallbacks(failing: string, candidates: string[], failingProvider?: string): string[] {
  const bad = new Set([providerOf(failing), (failingProvider ?? "").toLowerCase()].filter(Boolean));
  const seen = new Set<string>([failing]);
  const uniq: string[] = [];
  for (const c of candidates) {
    const m = c.trim();
    if (!m || seen.has(m)) continue;
    seen.add(m);
    uniq.push(m);
  }
  const other = uniq.filter((m) => !bad.has(providerOf(m)));
  const same = uniq.filter((m) => bad.has(providerOf(m)));
  return [...other, ...same];
}

/** One model id per line (commas also accepted); blank lines and `#` comments ignored. */
export function parseModelList(text: string | undefined | null): string[] {
  if (!text) return [];
  const out: string[] = [];
  for (const part of text.split(/[\n,]/)) {
    const m = part.replace(/#.*$/, "").trim();
    if (m && !out.includes(m)) out.push(m);
  }
  return out;
}

const NOT_CHAT_ID = /tool.?call|embed|rerank|moderation|guard/i;
const NOT_CHAT_DESC = /constrained decod|never generates text|embedding model|reranker/i;

/**
 * From an OpenRouter /api/v1/models response: free (`:free`) text-chat models. >=128K context
 * first; within each group the known-good `preferred` models first (in that order), then API order.
 */
export function pickFreeModels(json: any, minContext = 128_000, preferred: string[] = STATIC_FREE_FALLBACKS): string[] {
  const data: any[] = Array.isArray(json?.data) ? json.data : [];
  const chat = data.filter((m) => {
    if (typeof m?.id !== "string" || !m.id.endsWith(":free")) return false;
    if (NOT_CHAT_ID.test(m.id) || NOT_CHAT_DESC.test(String(m.description ?? "").slice(0, 300))) return false;
    const arch = m.architecture ?? {};
    const outs: unknown = arch.output_modalities;
    if (Array.isArray(outs)) return outs.includes("text");
    if (typeof arch.modality === "string") return /->\s*text/.test(arch.modality);
    return true;
  });
  const ctx = (m: any) => Number(m.context_length ?? m.top_provider?.context_length ?? 0);
  const rank = (id: string) => {
    const i = preferred.indexOf(id);
    return i < 0 ? preferred.length : i;
  };
  const sorted = (xs: any[]) =>
    xs
      .map((m, i) => ({ id: m.id as string, i }))
      .sort((a, b) => rank(a.id) - rank(b.id) || a.i - b.i)
      .map((x) => x.id);
  return [...sorted(chat.filter((m) => ctx(m) >= minContext)), ...sorted(chat.filter((m) => ctx(m) < minContext))];
}

export interface ChainOptions {
  primary: string;
  fallbacks: string[] | (() => Promise<string[]>); // candidates (lazy ok); ordered after the primary fails
  autoFallback?: boolean; // default true
  max?: number;
  attempt: (model: string, index: number) => Promise<AttemptResult>;
  sleep: (ms: number) => Promise<void>;
  isAborted?: () => boolean;
  now?: () => number;
  deadlineMs?: number;
  onSwitch?: (failure: ChatFailure, nextModel: string, isRetry: boolean) => void;
}

export interface ChainResult {
  ok: boolean;
  aborted?: boolean;
  model?: string; // model that answered
  text?: string;
  switched?: boolean; // answered by a fallback model
  failures: ChatFailure[]; // every failed attempt, in order
}

/**
 * Primary model: try, and on a retryable failure retry once after backoff (Retry-After honored,
 * capped at 3 s). Then each fallback once (different provider first). Stops early on auth/credit
 * errors, on a non-retryable error from the primary, on plain network errors (not model-specific),
 * on abort, or when the deadline passes.
 */
export async function runChain(o: ChainOptions): Promise<ChainResult> {
  const failures: ChatFailure[] = [];
  const now = o.now ?? Date.now;
  const start = now();
  const deadline = o.deadlineMs ?? CHAIN_DEADLINE_MS;
  const aborted = () => !!o.isAborted?.();
  let n = 0;
  const run = async (model: string): Promise<ChainResult | ChatFailure> => {
    const r = await o.attempt(model, n++);
    if (r.ok) return { ok: true, model, text: r.text, switched: model !== o.primary, failures };
    if ("aborted" in r) return { ok: false, aborted: true, failures };
    failures.push(r.failure);
    return r.failure;
  };
  const isResult = (x: ChainResult | ChatFailure): x is ChainResult => "failures" in x;

  let r = await run(o.primary);
  if (isResult(r)) return r;
  if (!r.retryable) return { ok: false, failures };
  if (aborted()) return { ok: false, aborted: true, failures };
  o.onSwitch?.(r, o.primary, true);
  await o.sleep(backoffMs(r));
  if (aborted()) return { ok: false, aborted: true, failures };
  r = await run(o.primary);
  if (isResult(r)) return r;
  if (r.kind === "auth" || r.kind === "credits" || r.kind === "network") return { ok: false, failures };
  if (o.autoFallback === false) return { ok: false, failures };

  let cands: string[] = [];
  try {
    cands = typeof o.fallbacks === "function" ? await o.fallbacks() : o.fallbacks;
  } catch {
    cands = [];
  }
  const ordered = orderFallbacks(o.primary, cands, failures[0].provider).slice(0, o.max ?? MAX_FALLBACKS);
  for (const m of ordered) {
    if (aborted()) return { ok: false, aborted: true, failures };
    if (now() - start > deadline) break;
    o.onSwitch?.(failures[failures.length - 1], m, false);
    const f = await run(m);
    if (isResult(f)) return f;
    if (f.kind === "auth" || f.kind === "credits" || f.kind === "network") break;
  }
  return { ok: false, failures };
}

/* ---------------- user-facing text ---------------- */

/** "nvidia/nemotron-3-ultra-550b-a55b:free" -> "nemotron-3-ultra-550b-a55b" */
export const shortModel = (m: string) => m.replace(/:free$/, "").split("/").pop() || m;
/** "nvidia/nemotron-3-ultra-550b-a55b:free" -> "Nemotron" */
export function familyName(m: string): string {
  const w = shortModel(m).split(/[-_.\s]/)[0] || m;
  return w.charAt(0).toUpperCase() + w.slice(1);
}
const cap = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

const KIND_WORD: Record<FailKind, string> = {
  rate: "rate-limited",
  overload: "overloaded",
  timeout: "timed out",
  network: "unreachable",
  auth: "rejected the key",
  credits: "out of credits",
  bad: "refused",
  other: "errored",
};
export const kindWord = (k: FailKind) => KIND_WORD[k];

/** Chat note when a fallback answered, e.g. "switched to gemma-4-31b-it (Nemotron overloaded)". */
export function switchNote(from: string, to: string, cause?: ChatFailure): string {
  return `switched to ${shortModel(to)} (${familyName(from)} ${cause ? kindWord(cause.kind) : "failed"})`;
}

export function friendlyError(primary: string, failures: ChatFailure[], host?: string): { text: string; details: string } {
  const details = failures
    .map((f) => `${f.model}: ${f.status ? `HTTP ${f.status}` : f.kind}${f.code && f.code !== f.status ? ` (code ${f.code})` : ""}\n${f.raw || f.message}`)
    .join("\n\n");
  const first = failures[0];
  if (!first) return { text: "Something went wrong. Try again.", details };
  const free = /:free$/.test(primary);
  const prov = first.provider || cap(providerOf(primary)) || familyName(primary);
  const who = `${prov}'s ${free ? "free " : ""}model`;
  const others = new Set(failures.map((f) => f.model).filter((m) => m !== primary)).size;
  let text: string;
  switch (first.kind) {
    case "overload":
      text = `${who} is overloaded.`;
      break;
    case "rate":
      text = `${who} is rate-limited${free ? " (free tier)" : ""}.`;
      break;
    case "timeout":
      text = `${who} didn't respond in time.`;
      break;
    case "network":
      text = `Couldn't reach ${host || "the server"}. Check your connection${host && /^(\d|localhost)/.test(host) ? " and that the PC is on" : ""}.`;
      break;
    case "auth":
      text = `${prov} rejected the API key (HTTP ${first.status || first.code}). Check the key in Settings.`;
      break;
    case "credits":
      text = `${prov} says the account is out of credits (HTTP 402).`;
      break;
    case "bad":
      text = `${shortModel(primary)} refused the request (HTTP ${first.status || first.code}): ${first.message.slice(0, 120)}`;
      break;
    default:
      text = `${who} returned an error${first.status ? ` (HTTP ${first.status})` : ""}.`;
  }
  if (others > 0) {
    const allBusy = failures.filter((f) => f.model !== primary).every((f) => f.kind === "overload" || f.kind === "rate");
    text += ` Tried ${others} other${others > 1 ? "s" : ""}, ${allBusy ? "all busy" : "none answered"}.`;
  }
  if (first.retryable && first.kind !== "network") text += " Try again in a minute.";
  return { text, details };
}
