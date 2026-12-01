import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../bus.js";
import { DecisionLog, decisionFor } from "../decisions.js";
import { StreamContextFeed } from "../stream.js";
import { CirceRuntime } from "../runtime.js";
import { dashboardHtml } from "../dashboard.js";

test("decisionFor explains autopilot and goal actions", () => {
  const ev = (type: string, data: Record<string, unknown>) => ({ type, seq: 9, ts: 0, ...data });
  assert.deepEqual(decisionFor(ev("autopilot-fire", { reason: "direct-question", users: ["alice"], messages: 1 })), {
    actor: "autopilot",
    action: "spoke up unprompted",
    reason: "alice asked her a question directly",
    source: 9,
  });
  assert.match(decisionFor(ev("autopilot-fire", { reason: "batch", users: ["a", "b", "a"], messages: 3 }))!.reason, /3 chat lines piled up \(a, b\)/);
  assert.match(decisionFor(ev("autopilot-fire", { reason: "idle", users: ["a"], messages: 1 }))!.reason, /quiet with 1 unanswered line \(a\)/);
  assert.match(decisionFor(ev("goal-step", { index: 0, totalSteps: 3, reason: "auto after 2 turns" }))!.action, /step 1\/3/);
  assert.match(decisionFor(ev("goal-active", { description: "get chat moving" }))!.action, /started goal "get chat moving"/);
  assert.equal(decisionFor(ev("chat", {})), null);
});

test("DecisionLog records, emits decision events, and caps its buffer", () => {
  const bus = new EventBus();
  const log = new DecisionLog(bus, { max: 2 });
  const emitted: unknown[] = [];
  bus.on((e) => {
    if (e.type === "decision") emitted.push(e);
  });
  bus.emit("goal-done", { description: "one" });
  bus.emit("goal-done", { description: "two" });
  log.record({ actor: "latency", action: "shrank token budget", reason: "p95 over 4s" });
  assert.equal(emitted.length, 3);
  const list = log.list();
  assert.equal(list.length, 2);
  assert.equal(list[0].actor, "latency");
  log.stop();
});

test("GET /decisions and extra routes are served by the stream feed", async () => {
  const bus = new EventBus();
  const log = new DecisionLog(bus);
  const feed = new StreamContextFeed(bus, {
    port: 0,
    decisions: (limit) => log.list(limit),
    routes: [{ method: "POST", path: "/echo", handle: (body) => ({ status: 200, body: { ok: true, body } }) }],
  });
  await feed.start();
  try {
    bus.emit("autopilot-fire", { reason: "batch", users: ["a"], messages: 3 });
    const base = `http://127.0.0.1:${feed.port}`;
    const data = (await (await fetch(`${base}/decisions`)).json()) as { decisions: { actor: string }[] };
    assert.equal(data.decisions[0].actor, "autopilot");
    const echo = (await (await fetch(`${base}/echo`, { method: "POST", body: '{"x":1}' })).json()) as { body: { x: number } };
    assert.equal(echo.body.x, 1);
    assert.equal((await fetch(`${base}/echo`, { method: "POST", body: "{bad" })).status, 400);
  } finally {
    await feed.stop();
  }
});

test("runtime wires the decision log and the dashboard shows it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-dec-"));
  const runtime = new CirceRuntime({ port: 0, logFile: join(dir, "events.jsonl") });
  try {
    runtime.bus.emit("goal-active", { id: "g", description: "say hi" });
    assert.equal(runtime.decisions.list()[0].actor, "goals");
    assert.match(dashboardHtml(), /Why she acted/);
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
