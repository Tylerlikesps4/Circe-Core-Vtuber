import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../bus.js";
import { LinePicker, RateBuffer, speakWithFallback, withStall, DEFAULT_FILLER_LINES } from "../fallback.js";
import { VtubeStudioDriver, VtubeSocket } from "../vtube.js";
import { CirceRuntime } from "../runtime.js";
import type { TtsOptions, TtsResult } from "../tts.js";

test("LinePicker rotates", () => {
  const p = new LinePicker(["a", "b"]);
  assert.deepEqual([p.next(), p.next(), p.next()], ["a", "b", "a"]);
});

test("withStall fires once for slow work and never for fast work", async () => {
  let stalls = 0;
  const slow = await withStall(new Promise((r) => setTimeout(() => r("done"), 60)), 10, async () => { stalls++; });
  assert.equal(slow.value, "done");
  assert.ok(slow.stalled);
  assert.equal(stalls, 1);
  const fast = await withStall(Promise.resolve(1), 50, async () => { stalls++; });
  assert.equal(fast.stalled, null);
  assert.equal(stalls, 1);
  await assert.rejects(withStall(Promise.reject(new Error("boom")), 50, async () => undefined), /boom/);
});

test("speakWithFallback walks primary → backups → overlay", async () => {
  const calls: string[] = [];
  const fake = async (text: string, o: TtsOptions): Promise<TtsResult> => {
    calls.push(o.backend ?? "none");
    if (o.backend === "piper") throw new Error("piper missing");
    return { ok: o.backend === "espeak", backend: o.backend ?? "none", text, detail: o.backend === "espeak" ? undefined : "fail" };
  };
  const ok = await speakWithFallback("hi", { backend: "edge-tts" }, [{ backend: "piper" }, { backend: "espeak" }], fake);
  assert.equal(ok.rung, 2);
  assert.equal(ok.overlay, false);
  assert.deepEqual(calls, ["edge-tts", "piper", "espeak"]);
  assert.deepEqual(ok.failures.map((f) => f.detail), ["fail", "piper missing"]);
  const none = await speakWithFallback("hi", { backend: "edge-tts" }, [], fake);
  assert.equal(none.overlay, true);
  assert.equal(none.rung, -1);
});

test("RateBuffer passes bursts, queues floods, drops the oldest", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const out: number[] = [];
  const drops: number[] = [];
  const buffer = new RateBuffer<number>((n) => out.push(n), { perSecond: 2, burst: 2, maxQueue: 2 }, (d) => drops.push(d));
  for (let i = 1; i <= 6; i++) buffer.push(i);
  assert.deepEqual(out, [1, 2]); // burst
  assert.equal(buffer.pending, 2); // 3,4 dropped -> keeps 5,6
  assert.deepEqual(drops, [1, 2]);
  t.mock.timers.tick(500);
  assert.deepEqual(out, [1, 2, 5]);
  t.mock.timers.tick(500);
  assert.deepEqual(out, [1, 2, 5, 6]);
  assert.equal(buffer.droppedCount, 2);
  buffer.stop();
});

class AutoSocket implements VtubeSocket {
  static all: AutoSocket[] = [];
  sent: { messageType: string; data?: Record<string, unknown> }[] = [];
  private handlers = new Map<string, ((e: unknown) => void)[]>();
  constructor() {
    AutoSocket.all.push(this);
    queueMicrotask(() => this.emit("open", {}));
  }
  addEventListener(type: string, h: (e: unknown) => void): void {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), h]);
  }
  emit(type: string, e: unknown): void {
    for (const h of this.handlers.get(type) ?? []) h(e);
  }
  send(raw: string): void {
    const msg = JSON.parse(raw) as { messageType: string; requestID: string; data?: Record<string, unknown> };
    this.sent.push(msg);
    const data: Record<string, unknown> =
      msg.messageType === "AuthenticationTokenRequest"
        ? { authenticationToken: "t" }
        : msg.messageType === "AuthenticationRequest"
          ? { authenticated: true }
          : msg.messageType === "HotkeysInCurrentModelRequest"
            ? { availableHotkeys: [{ name: "Idle", hotkeyID: "h-idle" }, { name: "circe_joy", hotkeyID: "h-joy" }] }
            : {};
    queueMicrotask(() =>
      this.emit("message", {
        data: JSON.stringify({ requestID: msg.requestID, messageType: msg.messageType.replace(/Request$/, "Response"), data }),
      }),
    );
  }
  close(): void {
    queueMicrotask(() => this.emit("close", {}));
  }
  hotkeys(): string[] {
    return this.sent.filter((m) => m.messageType === "HotkeyTriggerRequest").map((m) => String(m.data?.hotkeyID));
  }
}

const tick = () => new Promise<void>((r) => setTimeout(r, 10));

test("VTS drop: stale cues are discarded and the idle pose fires on reconnect", async () => {
  AutoSocket.all = [];
  const bus = new EventBus();
  const events: string[] = [];
  bus.on((e) => {
    if (e.type === "vtube-fallback") events.push(String(e.action));
  });
  const driver = new VtubeStudioDriver(bus, {
    idle: { kind: "hotkey", name: "Idle" },
    reconnectBaseMs: 5,
    wsFactory: () => new AutoSocket(),
  });
  driver.start();
  await tick();
  assert.equal(driver.isReady, true);
  AutoSocket.all[0].close();
  await tick();
  driver.handleCue({ expression: "joy", mood: "playful", intensity: 1, marker: "giggles" } as never);
  await tick();
  await tick();
  assert.equal(AutoSocket.all.length, 2);
  assert.equal(driver.isReady, true);
  assert.deepEqual(events, ["idle-on-reconnect"]);
  assert.equal(AutoSocket.all[1].hotkeys()[0], "h-idle");
  driver.stop();
});

test("runtime speaks a filler when the brain fails and captions when TTS fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-fb-"));
  const runtime = new CirceRuntime({
    port: 0,
    logFile: join(dir, "events.jsonl"),
    tts: { backend: "http" }, // no httpUrl -> always fails
    fallback: {},
    brain: {
      baseUrl: "http://brain/v1",
      model: "m",
      systemPrompt: "You are Circe.",
      fetchImpl: async () => new Response("down", { status: 503 }),
    },
  });
  try {
    const seen: Record<string, unknown>[] = [];
    runtime.bus.on((e) => {
      if (e.type === "fallback" || e.type === "text-overlay") seen.push(e);
    });
    const reply = await runtime.chat("hello?");
    assert.ok(DEFAULT_FILLER_LINES.includes(reply.answer));
    assert.equal(seen[0].type, "fallback");
    assert.equal(seen[0].stage, "llm");
    assert.ok(seen.some((e) => e.type === "text-overlay"));
    assert.ok(runtime.decisions.list().some((d) => d.action === "spoke a filler line"));
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime stall line plays before a slow answer; chat buffer releases inbound chat", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-fb-"));
  const runtime = new CirceRuntime({
    port: 0,
    logFile: join(dir, "events.jsonl"),
    fallback: { stallMs: 10, stallLines: ["*hmm*  Thinking."] },
    chatRate: { perSecond: 100, burst: 1 },
    brain: {
      baseUrl: "http://brain/v1",
      model: "m",
      systemPrompt: "You are Circe.",
      fetchImpl: async () => {
        await new Promise((r) => setTimeout(r, 60));
        return new Response(JSON.stringify({ choices: [{ message: { content: "Answer." } }] }), { status: 200 });
      },
    },
  });
  try {
    const speech: string[] = [];
    runtime.bus.on((e) => {
      if (e.type === "speech") speech.push(String(e.text));
    });
    await runtime.chat("slow one");
    assert.deepEqual(speech, ["Thinking.", "Answer."]);
    assert.ok(runtime.chatBuffer);
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
