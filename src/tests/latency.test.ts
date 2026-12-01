import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LatencyTracker, percentile } from "../latency.js";
import { CirceRuntime } from "../runtime.js";

test("percentile uses nearest rank", () => {
  assert.equal(percentile([], 95), 0);
  assert.equal(percentile([5], 50), 5);
  const values = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(values, 50), 50);
  assert.equal(percentile(values, 95), 95);
});

test("LatencyTurn records each stage once and splits the timeline", () => {
  let now = 1000;
  const tracker = new LatencyTracker({}, () => now);
  const turn = tracker.begin(true, 1000);
  now = 1100;
  turn.mark("brain");
  now = 1600;
  turn.mark("firstSentence");
  now = 1700;
  turn.mark("firstSentence"); // ignored
  now = 2400;
  turn.mark("audio");
  now = 3000;
  const sample = turn.end();
  assert.deepEqual(
    [sample.chatToBrainMs, sample.brainToFirstSentenceMs, sample.firstSentenceToAudioMs, sample.totalMs],
    [100, 500, 800, 1400],
  );
  const snap = tracker.snapshot();
  assert.equal(snap.count, 1);
  assert.equal(snap.total.p95, 1400);
  assert.equal(snap.overBudget, false);
});

test("adjust shrinks over budget, restores when fast, and respects floors", () => {
  const tracker = new LatencyTracker({ autoShrink: true, budgetMs: 4000, minSamples: 3, minTokens: 100, window: 3 });
  const feed = (ms: number, n: number) => {
    for (let i = 0; i < n; i++)
      tracker.record({ ts: 0, chatToBrainMs: 0, brainToFirstSentenceMs: ms, firstSentenceToAudioMs: 0, totalMs: ms, streaming: false });
  };
  feed(6000, 2);
  assert.equal(tracker.adjust(256, 256), null, "needs minSamples");
  feed(6000, 1);
  assert.equal(tracker.snapshot().overBudget, true);
  assert.equal(tracker.adjust(256, 256), 192);
  assert.equal(tracker.snapshot().count, 0, "window cleared after a change");
  feed(6000, 3);
  assert.equal(tracker.adjust(110, 256), 100);
  feed(6000, 3);
  assert.equal(tracker.adjust(100, 256), null, "at the floor");
  feed(500, 3);
  assert.equal(tracker.adjust(100, 256), 115);
  feed(500, 3);
  assert.equal(tracker.adjust(256, 256), null, "at the ceiling");
  const off = new LatencyTracker({ autoShrink: false, minSamples: 1 });
  off.record({ ts: 0, chatToBrainMs: 0, brainToFirstSentenceMs: 0, firstSentenceToAudioMs: 0, totalMs: 9999, streaming: false });
  assert.equal(off.adjust(256, 256), null);
});

test("runtime times turns, serves GET /latency, and shrinks the brain's token budget", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-lat-"));
  const maxTokensSeen: number[] = [];
  const runtime = new CirceRuntime({
    port: 0,
    logFile: join(dir, "events.jsonl"),
    latency: { autoShrink: true, budgetMs: 5, minSamples: 2 },
    brain: {
      baseUrl: "http://brain/v1",
      model: "m",
      maxTokens: 200,
      systemPrompt: "You are Circe.",
      fetchImpl: async (_u, init) => {
        maxTokensSeen.push(JSON.parse(String(init?.body)).max_tokens);
        await new Promise((r) => setTimeout(r, 20));
        return new Response(JSON.stringify({ choices: [{ message: { content: "*giggles* Hi." } }] }), { status: 200 });
      },
    },
  });
  await runtime.start();
  try {
    const latencyEvents: unknown[] = [];
    runtime.bus.on((e) => {
      if (e.type === "latency") latencyEvents.push(e);
    });
    await runtime.chat("one");
    await runtime.chat("two");
    await runtime.chat("three");
    assert.equal(latencyEvents.length, 3);
    assert.deepEqual(maxTokensSeen, [200, 200, 150]);
    assert.equal(runtime.brain?.maxTokens(), 150);
    assert.match(runtime.decisions.list()[0].action, /shrank token budget 200 → 150/);
    const res = (await (await fetch(`http://127.0.0.1:${runtime.stream.port}/latency`)).json()) as {
      count: number;
      maxTokens: number;
      total: { p95: number };
    };
    assert.equal(res.count, 1);
    assert.equal(res.maxTokens, 150);
    assert.ok(res.total.p95 >= 15);
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
