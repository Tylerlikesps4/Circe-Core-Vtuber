import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventBus } from "../bus.js";
import {
  affinityInRange,
  checkAll,
  emotionInRange,
  explore,
  InvariantMonitor,
  markStale,
  Model,
  readLedger,
  refreshLedger,
  voiceGapModel,
  voiceGapRespected,
  writeLedger,
} from "../invariants.js";
import { runVerify } from "../verify.js";
import { Autopilot, isDirectQuestion } from "../autopilot.js";
import { VoiceChat } from "../voicechat.js";
import { EmotionTracker } from "../emotion.js";
import { CirceRuntime } from "../runtime.js";

test("predicates", () => {
  assert.equal(emotionInRange({ intensity: 0.5 }), true);
  assert.equal(emotionInRange({ intensity: Number.NaN }), false);
  assert.equal(affinityInRange(100), true);
  assert.equal(affinityInRange(100.5), false);
  assert.equal(voiceGapRespected([0, 1000, 2500], 1000), true);
  assert.equal(voiceGapRespected([0, 999], 1000), false);
});

test("every bounded model holds against the real code", () => {
  for (const result of checkAll()) {
    assert.equal(result.violations.length, 0, `${result.model}: ${JSON.stringify(result.violations[0])}`);
    assert.equal(result.complete, true);
    assert.ok(result.states > 1);
  }
});

test("explore returns a shortest counter-example for a broken clamp (the pre-fix emotion bug)", () => {
  const naiveClamp = (v: number) => Math.min(1, Math.max(0, v)); // NaN slips through
  const model: Model<number, number> = {
    name: "naive",
    initial: [0],
    actions: [0.5, Number.NaN, 2],
    step: (_s, a) => naiveClamp(a),
    invariants: { "in range": (s) => emotionInRange({ intensity: s }) },
    key: String,
  };
  const result = explore(model);
  assert.equal(result.violations.length, 1);
  assert.deepEqual(result.violations[0].trace, [Number.NaN]);
  // and the real tracker is now NaN-safe
  assert.equal(new EmotionTracker().set("smug", Number.NaN).intensity, 0);
});

test("explore catches a voice model that ignores the gap", () => {
  const good = voiceGapModel(3, 8, 2);
  const broken: typeof good = {
    ...good,
    step: (s, a) => {
      if (a !== "start") return good.step(s, a);
      if (s.speaking || s.queued === 0) return null;
      const gapOk = s.gapOk && (s.lastReply === null || s.t - s.lastReply >= 3);
      return { ...s, queued: s.queued - 1, speaking: true, lastReply: s.t, gapOk };
    },
  };
  assert.equal(explore(good).violations.length, 0);
  const result = explore(broken);
  assert.equal(result.violations.length, 1);
  assert.ok(result.violations[0].trace.filter((a) => a === "start").length >= 2);
});

test("InvariantMonitor logs violations as events and never throws", () => {
  const bus = new EventBus();
  const warnings: string[] = [];
  let busy = false;
  const monitor = new InvariantMonitor(bus, {
    emotion: () => ({ mood: "x", intensity: 3, since: 0 }),
    voiceGapMs: 10_000,
    directBusy: () => busy,
    warn: (m) => warnings.push(m),
  });
  const seen: string[] = [];
  bus.on((e) => {
    if (e.type === "invariant-violation") seen.push(String(e.invariant));
  });
  bus.emit("expression", {});
  bus.emit("viewer-update", { user: "a", profile: { affinity: 150 } });
  bus.emit("viewer-update", { user: "b", profile: { affinity: 20 } });
  bus.emit("voice-chat-reply", {});
  bus.emit("voice-chat-reply", {});
  bus.emit("autopilot-fire", { reason: "batch" });
  busy = true;
  bus.emit("autopilot-fire", { reason: "idle" });
  assert.deepEqual(seen, [
    "emotion intensity in [0,1]",
    "affinity in [-100,100]",
    "voicechat never speaks twice within min-gap",
    "autopilot never fires during a direct reply",
  ]);
  assert.equal(warnings.length, 4);
  assert.equal(monitor.list().length, 4);
  monitor.stop();
});

test("ledger marks entries stale when the covered source changes", () => {
  const root = mkdtempSync(join(tmpdir(), "circe-ledger-"));
  try {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    const spec = [{ invariant: "a-holds", source: "src/a.ts", model: "m", description: "a holds" }];
    const entries = refreshLedger([{ model: "m", states: 1, complete: true, violations: [] }], root, spec);
    assert.equal(entries[0].status, "ok");
    const file = join(root, "verify", "ledger.tsv");
    writeLedger(file, entries);
    assert.deepEqual(readLedger(file), entries);
    assert.equal(markStale(readLedger(file), root)[0].status, "ok");
    writeFileSync(join(root, "src", "a.ts"), "export const a = 2;\n");
    assert.equal(markStale(readLedger(file), root)[0].status, "stale");
    rmSync(join(root, "src", "a.ts"));
    assert.equal(markStale(readLedger(file), root)[0].status, "missing");
    const violated = refreshLedger([{ model: "m", states: 1, complete: true, violations: [{ invariant: "x", state: 0, trace: [] }] }], root, spec);
    assert.equal(violated[0].status, "missing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("runVerify fails without a ledger and passes after --update", () => {
  const root = mkdtempSync(join(tmpdir(), "circe-verify-"));
  try {
    mkdirSync(join(root, "src"));
    for (const f of ["emotion", "viewers", "voicechat", "autopilot"]) writeFileSync(join(root, "src", `${f}.ts`), f);
    const ledger = join(root, "verify", "ledger.tsv");
    const quiet = () => undefined;
    assert.equal(runVerify([], root, ledger, quiet), 1);
    assert.equal(runVerify(["--update"], root, ledger, quiet), 0);
    assert.equal(runVerify([], root, ledger, quiet), 0);
    writeFileSync(join(root, "src", "voicechat.ts"), "changed");
    assert.equal(runVerify([], root, ledger, quiet), 1);
    assert.equal(readLedger(ledger).find((e) => e.invariant === "voicechat-min-gap")?.status, "stale");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("real VoiceChat respects the min gap under mocked time", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const bus = new EventBus();
  const starts: number[] = [];
  const chat = new VoiceChat(bus, async () => { starts.push(Date.now()); }, { minGapMs: 5000 });
  chat.start();
  chat.onTurn("Master", "one");
  chat.onTurn("Master", "two");
  chat.onTurn("Master", "three");
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(500);
    await Promise.resolve();
    await Promise.resolve();
  }
  chat.stop();
  assert.equal(starts.length, 3);
  assert.equal(voiceGapRespected(starts, 5000), true);
});

test("autopilot yields while busy and answers direct questions immediately", async () => {
  const bus = new EventBus();
  const fired: string[] = [];
  bus.on((e) => {
    if (e.type === "autopilot-fire") fired.push(String(e.reason));
  });
  let busy = true;
  const prompts: string[] = [];
  const pilot = new Autopilot(bus, async (prompt) => { prompts.push(prompt); }, {
    batch: 10,
    idleMs: 60_000,
    minGapMs: 0,
    isBusy: () => busy,
  });
  pilot.start();
  assert.equal(isDirectQuestion("hey @Circe, what game is this?"), true);
  assert.equal(isDirectQuestion("circe is cute"), false);
  assert.equal(isDirectQuestion("anyone know the boss name?"), false);
  pilot.note("alice", "Circe, what potion is that?");
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(fired, []); // held while a direct reply is in flight
  busy = false;
  await new Promise((r) => setTimeout(r, 400));
  pilot.stop();
  assert.deepEqual(fired, ["direct-question"]);
  assert.match(prompts[0], /Answer alice's question to you first/);
});

test("runtime answers each spoken voice turn exactly once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-inv-"));
  const runtime = new CirceRuntime({ port: 0, logFile: join(dir, "events.jsonl"), voiceChat: { minGapMs: 0 } });
  try {
    runtime.voiceChat?.start();
    const replies: unknown[] = [];
    runtime.bus.on((e) => {
      if (e.type === "voice-chat-reply") replies.push(e);
    });
    runtime.bus.emit("voice-turn", { speaker: "Master", text: "hello circe" });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(replies.length, 1);
    assert.ok(runtime.invariants);
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
