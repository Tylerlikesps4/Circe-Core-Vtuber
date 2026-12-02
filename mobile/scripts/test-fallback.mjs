// Unit tests for src/fallback.ts (pure logic). Needs Node >= 22.18 (built-in TypeScript type stripping):
//   npm run test:fallback
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  classify,
  parseErrorBody,
  parseRetryAfter,
  backoffMs,
  orderFallbacks,
  parseModelList,
  pickFreeModels,
  runChain,
  friendlyError,
  switchNote,
  STATIC_FREE_FALLBACKS,
} from "../src/fallback.ts";

const NEMO = "nvidia/nemotron-3-ultra-550b-a55b:free";
const NVIDIA_503 = JSON.stringify({
  error: {
    message: "Provider returned error",
    code: 503,
    metadata: { raw: '{"error":"Service temporarily overloaded"}', provider_name: "Nvidia" },
  },
});

test("classify: the reported Nvidia 503 is a retryable overload with provider", () => {
  const f = classify({ model: NEMO, status: 503, bodyText: NVIDIA_503 });
  assert.equal(f.kind, "overload");
  assert.equal(f.retryable, true);
  assert.equal(f.provider, "Nvidia");
  assert.equal(f.code, 503);
});

test("classify: HTTP statuses", () => {
  for (const s of [429, 502, 503, 504]) assert.equal(classify({ model: "m", status: s }).retryable, true, String(s));
  assert.equal(classify({ model: "m", status: 429 }).kind, "rate");
  assert.equal(classify({ model: "m", status: 504 }).kind, "timeout");
  for (const s of [400, 401, 402, 403, 404]) assert.equal(classify({ model: "m", status: s }).retryable, false, String(s));
  assert.equal(classify({ model: "m", status: 401 }).kind, "auth");
  assert.equal(classify({ model: "m", status: 402 }).kind, "credits");
});

test("classify: error inside HTTP 200 body, and transport failures", () => {
  const f = classify({ model: "m", status: 200, bodyText: JSON.stringify({ error: { code: 429, message: "Rate limit exceeded: free-models-per-min" } }) });
  assert.equal(f.kind, "rate");
  assert.equal(f.retryable, true);
  assert.equal(classify({ model: "m", status: 200, bodyText: '{"error":{"code":500,"message":"x"}}' }).retryable, true);
  assert.equal(classify({ model: "m", transport: "timeout" }).kind, "timeout");
  assert.equal(classify({ model: "m", transport: "network" }).kind, "network");
  assert.equal(classify({ model: "m", transport: "network" }).retryable, true);
});

test("parseErrorBody: mid-stream SSE error chunk with string code", () => {
  const sse =
    'data: {"choices":[{"delta":{"content":"Hi"}}]}\n\n' +
    'data: {"error":{"code":"server_error","message":"Upstream overloaded"},"choices":[{"delta":{"content":""},"finish_reason":"error"}]}\n\n';
  const e = parseErrorBody(sse);
  assert.equal(e.code, 502);
  const f = classify({ model: "m", status: 200, bodyError: e });
  assert.equal(f.retryable, true);
  assert.equal(f.kind, "overload");
  assert.equal(parseErrorBody('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'), null);
});

test("retry-after: seconds, date, cap at 3 s, default 1 s", () => {
  assert.equal(parseRetryAfter("2"), 2000);
  assert.equal(parseRetryAfter(new Date(10_000 + 1500).toUTCString(), 10_000) <= 1500, true);
  assert.equal(parseRetryAfter("soon"), undefined);
  assert.equal(backoffMs(classify({ model: "m", status: 429, retryAfter: "30" })), 3000);
  assert.equal(backoffMs(classify({ model: "m", status: 429, retryAfter: "0.5" })), 500);
  assert.equal(backoffMs(classify({ model: "m", status: 503 })), 1000);
});

test("orderFallbacks: drops failing + dupes, other providers first, stable", () => {
  const out = orderFallbacks(NEMO, [...STATIC_FREE_FALLBACKS, NEMO, "google/gemma-4-31b-it:free", " "], "Nvidia");
  assert.deepEqual(out, [
    "google/gemma-4-31b-it:free",
    "google/gemma-4-26b-a4b-it:free",
    "baidu/ernie-5.5-flash-preview:free",
    "nvidia/nemotron-3.5-super-vl:free",
    "nvidia/nemotron-3.5-lightning:free",
  ]);
  // Ollama-style ids without a provider prefix keep their order
  assert.deepEqual(orderFallbacks("qwen3:8b", ["llama3.2", "qwen3:8b", "gemma3"]), ["llama3.2", "gemma3"]);
});

test("parseModelList and pickFreeModels", () => {
  assert.deepEqual(parseModelList("a/b:free\n\n# comment\nc/d, a/b:free\n  e/f # note"), ["a/b:free", "c/d", "e/f"]);
  const json = {
    data: [
      { id: "x/small:free", context_length: 32768, architecture: { output_modalities: ["text"] } },
      { id: "x/paid", context_length: 200000 },
      { id: "y/big:free", context_length: 262144, architecture: { output_modalities: ["text"] } },
      { id: "z/img:free", context_length: 200000, architecture: { output_modalities: ["image"] } },
      { id: "w/old:free", context_length: 131072, architecture: { modality: "text+image->text" } },
    ],
  };
  assert.deepEqual(pickFreeModels(json), ["y/big:free", "w/old:free", "x/small:free"]);
  // known-good models first; tool-call-only models dropped
  const json2 = {
    data: [
      { id: "scaledown/toolcall:free", context_length: 1000000, description: "Toolcall is a Constrained Decoding Model" },
      { id: "liquid/lfm-3-1.7b:free", context_length: 262144 },
      { id: "google/gemma-4-31b-it:free", context_length: 262144 },
      { id: "baidu/ernie-5.5-flash-preview:free", context_length: 1024000 },
    ],
  };
  assert.deepEqual(pickFreeModels(json2), ["google/gemma-4-31b-it:free", "baidu/ernie-5.5-flash-preview:free", "liquid/lfm-3-1.7b:free"]);
  assert.deepEqual(pickFreeModels({}), []);
});

// Fake attempt runner: script = { model: [result, result, ...] }
function fake(script) {
  const calls = [];
  const sleeps = [];
  const counts = {};
  return {
    calls,
    sleeps,
    attempt: async (model) => {
      calls.push(model);
      const i = (counts[model] = (counts[model] ?? 0) + 1) - 1;
      const r = script[model]?.[i] ?? script[model]?.at(-1) ?? { status: 503 };
      if (r.ok) return { ok: true, text: r.text ?? "hello" };
      if (r.aborted) return { ok: false, aborted: true };
      return { ok: false, failure: classify({ model, ...r }) };
    },
    sleep: async (ms) => void sleeps.push(ms),
  };
}

test("runChain: success first try = one call, no switch", async () => {
  const f = fake({ [NEMO]: [{ ok: true }] });
  const r = await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, attempt: f.attempt, sleep: f.sleep });
  assert.equal(r.ok, true);
  assert.equal(r.switched, false);
  assert.deepEqual(f.calls, [NEMO]);
});

test("runChain: 503 then retry succeeds on same model after backoff", async () => {
  const f = fake({ [NEMO]: [{ status: 503, bodyText: NVIDIA_503 }, { ok: true }] });
  const r = await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, attempt: f.attempt, sleep: f.sleep });
  assert.equal(r.ok, true);
  assert.equal(r.model, NEMO);
  assert.deepEqual(f.calls, [NEMO, NEMO]);
  assert.deepEqual(f.sleeps, [1000]);
});

test("runChain: overloaded twice -> falls back to other provider first", async () => {
  const f = fake({ [NEMO]: [{ status: 503, bodyText: NVIDIA_503 }], "google/gemma-4-31b-it:free": [{ ok: true }] });
  const switches = [];
  const r = await runChain({
    primary: NEMO,
    fallbacks: async () => STATIC_FREE_FALLBACKS.slice().reverse(), // lazy + reversed: ordering still puts google/baidu first
    attempt: f.attempt,
    sleep: f.sleep,
    onSwitch: (fl, next, isRetry) => switches.push([next, isRetry]),
  });
  assert.equal(r.ok, true);
  assert.equal(r.switched, true);
  assert.deepEqual(f.calls, [NEMO, NEMO, "baidu/ernie-5.5-flash-preview:free", "google/gemma-4-26b-a4b-it:free", "google/gemma-4-31b-it:free"]);
  assert.equal(r.model, "google/gemma-4-31b-it:free");
  assert.equal(switches[0][1], true);
  assert.equal(r.failures.length, f.calls.length - 1);
});

test("runChain: everything busy -> each fallback tried once, friendly message", async () => {
  const f = fake({ [NEMO]: [{ status: 503, bodyText: NVIDIA_503 }] }); // default for others: 503
  const r = await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, attempt: f.attempt, sleep: f.sleep });
  assert.equal(r.ok, false);
  assert.equal(f.calls.length, 2 + STATIC_FREE_FALLBACKS.length);
  assert.equal(new Set(f.calls.slice(2)).size, STATIC_FREE_FALLBACKS.length);
  const msg = friendlyError(NEMO, r.failures);
  assert.equal(msg.text, "Nvidia's free model is overloaded. Tried 5 others, all busy. Try again in a minute.");
  assert.match(msg.details, /Service temporarily overloaded/);
});

test("runChain: max caps fallbacks; autoFallback=false means retry only", async () => {
  let f = fake({});
  await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, max: 2, attempt: f.attempt, sleep: f.sleep });
  assert.equal(f.calls.length, 4);
  f = fake({});
  await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, autoFallback: false, attempt: f.attempt, sleep: f.sleep });
  assert.deepEqual(f.calls, [NEMO, NEMO]);
});

test("runChain: Ollama with no list -> retry once only", async () => {
  const f = fake({ "qwen3:8b": [{ transport: "timeout" }] });
  const r = await runChain({ primary: "qwen3:8b", fallbacks: [], attempt: f.attempt, sleep: f.sleep });
  assert.equal(r.ok, false);
  assert.deepEqual(f.calls, ["qwen3:8b", "qwen3:8b"]);
});

test("runChain: non-retryable primary error stops immediately; auth on fallback stops chain", async () => {
  let f = fake({ [NEMO]: [{ status: 401, bodyText: '{"error":{"code":401,"message":"No auth credentials found"}}' }] });
  let r = await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, attempt: f.attempt, sleep: f.sleep });
  assert.deepEqual(f.calls, [NEMO]);
  assert.match(friendlyError(NEMO, r.failures).text, /rejected the API key/);
  f = fake({ [NEMO]: [{ status: 429 }], "google/gemma-4-31b-it:free": [{ status: 402 }] });
  r = await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, attempt: f.attempt, sleep: f.sleep });
  assert.deepEqual(f.calls, [NEMO, NEMO, "google/gemma-4-31b-it:free"]);
});

test("runChain: 400 on a fallback skips to the next one", async () => {
  const f = fake({ [NEMO]: [{ status: 503 }], "google/gemma-4-31b-it:free": [{ status: 400 }], "google/gemma-4-26b-a4b-it:free": [{ ok: true }] });
  const r = await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, attempt: f.attempt, sleep: f.sleep });
  assert.equal(r.model, "google/gemma-4-26b-a4b-it:free");
});

test("runChain: network error retries once but does not fall back", async () => {
  const f = fake({ [NEMO]: [{ transport: "network" }] });
  const r = await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, attempt: f.attempt, sleep: f.sleep });
  assert.deepEqual(f.calls, [NEMO, NEMO]);
  assert.match(friendlyError(NEMO, r.failures, "openrouter.ai").text, /Couldn't reach openrouter.ai/);
});

test("runChain: abort and deadline", async () => {
  let stop = false;
  let f = fake({ [NEMO]: [{ status: 503 }] });
  const sleep = async () => {
    stop = true;
  };
  let r = await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, attempt: f.attempt, sleep, isAborted: () => stop });
  assert.equal(r.aborted, true);
  assert.deepEqual(f.calls, [NEMO]);
  f = fake({ [NEMO]: [{ aborted: true }] });
  r = await runChain({ primary: NEMO, fallbacks: STATIC_FREE_FALLBACKS, attempt: f.attempt, sleep: f.sleep });
  assert.equal(r.aborted, true);
  let t = 0;
  f = fake({});
  r = await runChain({
    primary: NEMO,
    fallbacks: STATIC_FREE_FALLBACKS,
    attempt: async (m) => {
      t += 50_000;
      return f.attempt(m);
    },
    sleep: f.sleep,
    now: () => t,
    deadlineMs: 120_000,
  });
  assert.equal(f.calls.length, 3); // 2 primary + 1 fallback, then past the deadline
});

test("switchNote", () => {
  const f = classify({ model: NEMO, status: 503, bodyText: NVIDIA_503 });
  assert.equal(switchNote(NEMO, "google/gemma-4-31b-it:free", f), "switched to gemma-4-31b-it (Nemotron overloaded)");
});
