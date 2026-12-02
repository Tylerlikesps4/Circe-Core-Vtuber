// Streaming over XMLHttpRequest: RN's XHR delivers incremental responseText via onprogress,
// which works for both SSE (Circe /events) and OpenAI-compatible streamed completions.

import { classify, extractError } from "./fallback";
import type { AttemptResult, BodyError } from "./fallback";

export interface StreamHandle {
  abort: () => void;
}

export interface DoneInfo {
  status: number;
  text: string; // full response text
  retryAfter: string | null;
  transport?: "timeout" | "network";
  events: number; // SSE data payloads seen
}

/** Feed each complete SSE `data:` payload to onData. */
export function sseRequest(opts: {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  onData: (data: string) => void;
  onDone: (err?: string, info?: DoneInfo) => void;
  /** Abort with a timeout error when no bytes arrive for this long (off by default). */
  idleTimeoutMs?: number;
}): StreamHandle {
  const xhr = new XMLHttpRequest();
  let seen = 0;
  let buf = "";
  let finished = false;
  let events = 0;
  let idle: ReturnType<typeof setTimeout> | null = null;
  const info = (transport?: "timeout" | "network"): DoneInfo => {
    let retryAfter: string | null = null;
    try {
      retryAfter = xhr.getResponseHeader("retry-after");
    } catch {
      /* not available */
    }
    return { status: xhr.status || 0, text: xhr.responseText ?? "", retryAfter, transport, events };
  };
  const finish = (err?: string, transport?: "timeout" | "network") => {
    if (finished) return;
    finished = true;
    if (idle) clearTimeout(idle);
    opts.onDone(err, info(transport));
  };
  const arm = () => {
    if (!opts.idleTimeoutMs) return;
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => {
      if (finished) return;
      finish("timeout", "timeout");
      xhr.abort();
    }, opts.idleTimeoutMs);
  };
  const pump = () => {
    const text = xhr.responseText ?? "";
    buf += text.slice(seen);
    seen = text.length;
    let idx: number;
    while ((idx = buf.search(/\r?\n\r?\n/)) >= 0) {
      const block = buf.slice(0, idx);
      buf = buf.slice(idx).replace(/^\r?\n\r?\n/, "");
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) {
        events++;
        opts.onData(data);
      }
    }
  };
  xhr.open(opts.method ?? "GET", opts.url);
  for (const [k, v] of Object.entries(opts.headers ?? {})) xhr.setRequestHeader(k, v);
  xhr.onprogress = () => {
    arm();
    pump();
  };
  xhr.onreadystatechange = () => {
    if (xhr.readyState === 4) {
      pump();
      if (xhr.status >= 200 && xhr.status < 300) finish();
      else finish(`HTTP ${xhr.status || "error"} ${(xhr.responseText ?? "").slice(0, 200)}`);
    }
  };
  xhr.onerror = () => finish("network error", "network");
  xhr.ontimeout = () => finish("timeout", "timeout");
  xhr.send(opts.body ?? null);
  arm();
  return {
    abort: () => {
      finished = true;
      if (idle) clearTimeout(idle);
      xhr.abort();
    },
  };
}

export function chatStream(opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: { role: string; content: string }[];
  onToken: (t: string) => void;
  onDone: (err?: string) => void;
}): StreamHandle {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
  return sseRequest({
    url: opts.baseUrl.replace(/\/+$/, "") + "/chat/completions",
    method: "POST",
    headers,
    body: JSON.stringify({ model: opts.model, messages: opts.messages, stream: true }),
    onData: (data) => {
      if (data.trim() === "[DONE]") return;
      try {
        const j = JSON.parse(data);
        const t = j?.choices?.[0]?.delta?.content;
        if (typeof t === "string" && t) opts.onToken(t);
      } catch {
        /* ignore keep-alives */
      }
    },
    onDone: opts.onDone,
  });
}

/**
 * One streamed completion attempt, resolved as an AttemptResult so the fallback chain can
 * classify it: HTTP errors, transport timeouts/network errors, OpenRouter error bodies returned
 * with HTTP 200, and `{"error":…}` chunks mid-stream all become failures.
 */
export function chatAttempt(opts: {
  baseUrl: string;
  apiKey: string;
  model: string;
  messages: { role: string; content: string }[];
  onToken: (t: string) => void;
  idleTimeoutMs?: number;
}): { result: Promise<AttemptResult>; abort: () => void } {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "text/event-stream" };
  if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
  let streamErr: BodyError | null = null;
  let acc = "";
  let aborted = false;
  let resolve!: (r: AttemptResult) => void;
  const result = new Promise<AttemptResult>((r) => (resolve = r));
  const h = sseRequest({
    url: opts.baseUrl.replace(/\/+$/, "") + "/chat/completions",
    method: "POST",
    headers,
    body: JSON.stringify({ model: opts.model, messages: opts.messages, stream: true }),
    idleTimeoutMs: opts.idleTimeoutMs ?? 45_000,
    onData: (data) => {
      if (data.trim() === "[DONE]" || streamErr) return;
      try {
        const j = JSON.parse(data);
        const e = extractError(j);
        if (e) {
          streamErr = e;
          return;
        }
        const t = j?.choices?.[0]?.delta?.content;
        if (typeof t === "string" && t) {
          acc += t;
          opts.onToken(t);
        }
      } catch {
        /* ignore keep-alives */
      }
    },
    onDone: (err, info) => {
      if (aborted) return;
      const status = info?.status ?? 0;
      const text = info?.text ?? "";
      if (streamErr) {
        resolve({ ok: false, failure: classify({ model: opts.model, status, bodyError: streamErr, bodyText: text.slice(-2000) }) });
        return;
      }
      if (err) {
        resolve({
          ok: false,
          failure: classify({ model: opts.model, status, bodyText: text, transport: info?.transport, retryAfter: info?.retryAfter }),
        });
        return;
      }
      if (!info?.events) {
        // Not SSE: a plain JSON body. OpenRouter can answer 200 with {"error":{…}}; some servers ignore stream:true.
        try {
          const j = JSON.parse(text);
          const e = extractError(j);
          if (e) {
            resolve({ ok: false, failure: classify({ model: opts.model, status, bodyError: e, bodyText: text }) });
            return;
          }
          const c = j?.choices?.[0]?.message?.content;
          if (typeof c === "string" && c) {
            acc += c;
            opts.onToken(c);
          }
        } catch {
          /* empty / non-JSON */
        }
      }
      resolve({ ok: true, text: acc });
    },
  });
  return {
    result,
    abort: () => {
      if (aborted) return;
      aborted = true;
      h.abort();
      resolve({ ok: false, aborted: true });
    },
  };
}

export async function postJson(url: string, body: unknown): Promise<any> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(j?.error ?? `HTTP ${res.status}`);
  return j;
}
