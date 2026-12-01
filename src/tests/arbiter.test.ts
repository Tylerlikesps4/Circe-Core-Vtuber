import { test } from "node:test";
import assert from "node:assert/strict";
import { SpeechArbiter, spokenPrefix } from "../arbiter.js";

/** A line that plays until `release()` is called or it is aborted. */
function line() {
  let release!: () => void;
  const done = new Promise<void>((resolve) => (release = resolve));
  const task = (signal: AbortSignal) =>
    new Promise<string>((resolve) => {
      signal.addEventListener("abort", () => resolve("cut"), { once: true });
      void done.then(() => resolve("done"));
    });
  return { task, release };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("only one line holds the floor; queued lines play in priority then FIFO order", async () => {
  const arb = new SpeechArbiter();
  const order: string[] = [];
  const a = line();
  const p1 = arb.speak({ source: "chat", text: "first" }, async (s) => {
    order.push("first");
    return a.task(s);
  });
  await flush();
  assert.equal(arb.busy, true);
  const p2 = arb.speak({ source: "duet", text: "duet" }, async () => void order.push("duet"));
  const p3 = arb.speak({ source: "voice", text: "voice" }, async () => void order.push("voice"));
  assert.deepEqual(
    arb.state().queued.map((q) => q.source),
    ["voice", "duet"],
  );
  a.release();
  const results = await Promise.all([p1, p2, p3]);
  assert.deepEqual(order, ["first", "voice", "duet"]);
  assert.equal(results[0].result, "done");
  assert.ok(results.every((r) => r.granted));
  assert.equal(arb.busy, false);
  assert.equal(arb.state().granted, 3);
});

test("drop_if_busy skips while busy and plays when the floor is free", async () => {
  const arb = new SpeechArbiter();
  const free = await arb.speak({ source: "autopilot" }, async () => "spoke");
  assert.deepEqual([free.granted, free.result], [true, "spoke"]);
  const a = line();
  const p1 = arb.speak({ source: "chat" }, a.task);
  await flush();
  const dropped = await arb.speak({ source: "autopilot" }, async () => "never");
  assert.deepEqual([dropped.granted, dropped.reason], [false, "busy"]);
  assert.equal(arb.state().dropped, 1);
  a.release();
  await p1;
});

test("interrupt cuts an equal/lower priority line and speaks next; a lower one just queues", async () => {
  let t = 0;
  const arb = new SpeechArbiter({ now: () => t });
  const events: string[] = [];
  const arb2 = new SpeechArbiter({ now: () => t, onChange: (e) => events.push(e) });
  const a = line();
  const p1 = arb2.speak({ source: "chat", text: "one two three four five six" }, a.task);
  await flush();
  arb2.markPlaying();
  t = 800;
  const p2 = arb2.speak({ source: "voice", policy: "interrupt" }, async () => "barge");
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.interrupted, true);
  assert.equal(r1.reason, "interrupted");
  assert.equal(r1.result, "cut");
  assert.equal(r2.result, "barge");
  assert.equal(arb2.lastInterruption()?.playedMs, 800);
  assert.ok(events.includes("interrupted"));

  // lower priority interrupt request does not cut a voice line
  const b = line();
  const p3 = arb.speak({ source: "voice" }, b.task);
  await flush();
  const p4 = arb.speak({ source: "autopilot", policy: "interrupt" }, async () => "later");
  await flush();
  assert.equal(arb.state().interrupted, 0);
  b.release();
  const [r3, r4] = await Promise.all([p3, p4]);
  assert.equal(r3.result, "done");
  assert.equal(r4.result, "later");
});

test("manual interrupt reports played time (0 before audio starts) and clear() cancels waiters", async () => {
  let t = 100;
  const arb = new SpeechArbiter({ now: () => t });
  assert.equal(arb.interrupt(), null);
  const a = line();
  const p1 = arb.speak({ source: "chat", text: "hello there" }, a.task);
  await flush();
  const waiting = arb.speak({ source: "duet" }, async () => "never");
  assert.equal(arb.clear(), 1);
  assert.deepEqual(await waiting, { granted: false, reason: "cleared", waitedMs: 0 });
  t = 500;
  const info = arb.interrupt("test");
  assert.deepEqual(info, { source: "chat", text: "hello there", playedMs: 0, by: "test" });
  assert.equal((await p1).interrupted, true);
});

test("a new request cannot slip in while the floor is being handed to a queued line", async () => {
  const order: string[] = [];
  const probes: Promise<{ granted: boolean }>[] = [];
  const arb: SpeechArbiter = new SpeechArbiter({
    onChange: (event) => {
      // Fires inside release, the exact window between holder and next waiter.
      if (event === "released" && probes.length === 0) probes.push(arb.speak({ source: "autopilot" }, async () => void order.push("autopilot")));
    },
  });
  const a = line();
  const p1 = arb.speak({ source: "chat" }, a.task);
  await flush();
  const p2 = arb.speak({ source: "chat" }, async () => void order.push("queued"));
  a.release();
  await Promise.all([p1, p2]);
  assert.equal(probes.length, 1);
  assert.equal((await probes[0]).granted, false);
  assert.deepEqual(order, ["queued"]);
});

test("spokenPrefix approximates words heard from played ms", () => {
  assert.equal(spokenPrefix("one two three four", 0), "");
  assert.equal(spokenPrefix("one two three four", 60_000 / 155 * 2 + 1), "one two");
  assert.equal(spokenPrefix("one two", 999_999), "one two");
});
