import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../bus.js";
import { ObsBridge, ObsSocket, obsAuth } from "../obs.js";
import { CirceRuntime } from "../runtime.js";

/** Minimal obs-websocket v5 server double. */
class FakeObs implements ObsSocket {
  static last: FakeObs | null = null;
  sent: { op: number; d: Record<string, unknown> }[] = [];
  private handlers = new Map<string, ((e: unknown) => void)[]>();
  constructor(readonly auth?: { challenge: string; salt: string }) {
    FakeObs.last = this;
    queueMicrotask(() => this.push({ op: 0, d: { obsWebSocketVersion: "5.5.0", rpcVersion: 1, ...(auth ? { authentication: auth } : {}) } }));
  }
  addEventListener(type: string, h: (e: unknown) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), h]);
  }
  push(msg: unknown): void {
    for (const h of this.handlers.get("message") ?? []) h({ data: JSON.stringify(msg) });
  }
  send(raw: string): void {
    const msg = JSON.parse(raw) as { op: number; d: Record<string, unknown> };
    this.sent.push(msg);
    if (msg.op === 1) queueMicrotask(() => this.push({ op: 2, d: { negotiatedRpcVersion: 1 } }));
    if (msg.op === 6) {
      queueMicrotask(() =>
        this.push({ op: 7, d: { requestType: msg.d.requestType, requestId: msg.d.requestId, requestStatus: { result: true, code: 100 } } }),
      );
    }
  }
  close(): void {
    queueMicrotask(() => {
      for (const h of this.handlers.get("close") ?? []) h({});
    });
  }
  scenes(): string[] {
    return this.sent.filter((m) => m.op === 6).map((m) => String((m.d.requestData as { sceneName: string }).sceneName));
  }
}

const tick = () => new Promise<void>((r) => setTimeout(r, 5));

test("obsAuth matches the obs-websocket v5 recipe", () => {
  const secret = createHash("sha256").update("pw" + "salt").digest("base64");
  const expected = createHash("sha256").update(secret + "chal").digest("base64");
  assert.equal(obsAuth("pw", "salt", "chal"), expected);
});

test("identifies with auth and switches scenes on request", async () => {
  const bus = new EventBus();
  const obs = new ObsBridge(bus, { password: "pw", wsFactory: () => new FakeObs({ challenge: "c", salt: "s" }) });
  obs.start();
  await tick();
  const identify = FakeObs.last!.sent.find((m) => m.op === 1)!;
  assert.equal(identify.d.authentication, obsAuth("pw", "s", "c"));
  assert.equal(obs.status().state, "ready");
  assert.equal(obs.switchScene("Gameplay"), "switched");
  assert.deepEqual(FakeObs.last!.scenes(), ["Gameplay"]);
  obs.dispose();
});

test("never switches while she is speaking; emergency outranks other pending switches", async () => {
  const bus = new EventBus();
  const obs = new ObsBridge(bus, {
    brbScene: "BRB",
    emergencyScene: "Technical Difficulties",
    cueScenes: { gasp: "Closeup", "event:game": "Gameplay" },
    cueCooldownMs: 0,
    wsFactory: () => new FakeObs(),
  });
  const { InvariantMonitor } = await import("../invariants.js");
  const violations: string[] = [];
  const monitor = new InvariantMonitor(bus, { warn: (m) => violations.push(m) });
  obs.start();
  await tick();
  bus.emit("lip-start", {});
  assert.equal(obs.brb(), "deferred");
  assert.equal(obs.emergency(), "deferred");
  bus.emit("expression", { expression: "gasp", marker: "gasp" }); // cue must not override the emergency
  assert.deepEqual(FakeObs.last!.scenes(), []);
  assert.equal(obs.status().pending?.scene, "Technical Difficulties");
  bus.emit("lip-end", {});
  await tick();
  assert.deepEqual(FakeObs.last!.scenes(), ["Technical Difficulties"]);
  // streamed replies span many sentences
  bus.emit("stream-start", {});
  bus.emit("game", { title: "x" });
  bus.emit("lip-start", {});
  bus.emit("lip-end", {});
  await tick();
  assert.deepEqual(FakeObs.last!.scenes(), ["Technical Difficulties"], "still streaming");
  bus.emit("stream-end", {});
  await tick();
  assert.deepEqual(FakeObs.last!.scenes(), ["Technical Difficulties", "Gameplay"]);
  assert.deepEqual(violations, []);
  bus.emit("lip-start", {});
  bus.emit("obs-scene", { scene: "rogue" });
  assert.equal(violations.length, 1);
  monitor.stop();
  obs.dispose();
});

test("switches requested while disconnected apply once identified; missing password errors", async () => {
  const bus = new EventBus();
  const errors: string[] = [];
  bus.on((e) => {
    if (e.type === "obs-error") errors.push(String(e.message));
  });
  const obs = new ObsBridge(bus, { wsFactory: () => new FakeObs() });
  assert.equal(obs.switchScene("Starting"), "deferred");
  obs.start();
  await tick();
  assert.deepEqual(FakeObs.last!.scenes(), ["Starting"]);
  obs.dispose();
  const locked = new ObsBridge(bus, { reconnectBaseMs: 10_000, wsFactory: () => new FakeObs({ challenge: "c", salt: "s" }) });
  locked.start();
  await tick();
  assert.match(errors[0], /requires a password/);
  locked.dispose();
});

test("runtime exposes /obs routes and logs scene decisions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-obs-"));
  const runtime = new CirceRuntime({
    port: 0,
    logFile: join(dir, "events.jsonl"),
    obs: { brbScene: "BRB", wsFactory: () => new FakeObs() },
  });
  await runtime.start();
  try {
    await tick();
    const base = `http://127.0.0.1:${runtime.stream.port}`;
    const brb = (await (await fetch(`${base}/obs/brb`, { method: "POST" })).json()) as { outcome: string };
    assert.equal(brb.outcome, "switched");
    assert.equal((await fetch(`${base}/obs/emergency`, { method: "POST" })).status, 409);
    const status = (await (await fetch(`${base}/obs`)).json()) as { scene: string; state: string };
    assert.deepEqual([status.scene, status.state], ["BRB", "ready"]);
    assert.equal(runtime.decisions.list()[0].actor, "obs");
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
