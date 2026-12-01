import { test } from "node:test";
import assert from "node:assert/strict";
import { Batch, BatcherTimers, InputBatcher, bargeInNote, batchText } from "../batcher.js";

class FakeTimers implements BatcherTimers {
  t = 0;
  private seq = 0;
  private pending = new Map<number, { at: number; fn: () => void }>();
  now = () => this.t;
  setTimeout = (fn: () => void, ms: number) => {
    const id = ++this.seq;
    this.pending.set(id, { at: this.t + ms, fn });
    return id;
  };
  clearTimeout = (handle: unknown) => {
    this.pending.delete(handle as number);
  };
  advance(ms: number): void {
    const end = this.t + ms;
    for (;;) {
      let next: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.pending) if (entry[1].at <= end && (!next || entry[1].at < next[1].at)) next = entry;
      if (!next) break;
      this.pending.delete(next[0]);
      this.t = next[1].at;
      next[1].fn();
    }
    this.t = end;
  }
}

function setup(options = {}) {
  const timers = new FakeTimers();
  const batches: Batch[] = [];
  const b = new InputBatcher((batch) => batches.push(batch), { timers, ...options });
  return { timers, batches, b };
}

test("voice batch closes after a 300ms quiet gap; fragments become one turn", () => {
  const { timers, batches, b } = setup();
  b.push("voice", "Master", "hey circe");
  timers.advance(200);
  b.push("voice", "Master", "what are you brewing");
  timers.advance(299);
  assert.equal(batches.length, 0);
  timers.advance(1);
  assert.equal(batches.length, 1);
  assert.equal(batches[0].closedBy, "gap");
  assert.deepEqual(batchText(batches[0]), { user: "Master", text: "hey circe what are you brewing" });
  assert.equal(b.pending(), 0);
});

test("chat uses its own longer gap and a separate bucket from voice", () => {
  const { timers, batches, b } = setup({ chatGapMs: 1500 });
  b.push("chat", "ann", "lol");
  b.push("voice", "Master", "hi");
  timers.advance(300);
  assert.deepEqual(batches.map((x) => x.source), ["voice"]);
  b.push("chat", "bob", "first");
  timers.advance(1499);
  assert.equal(batches.length, 1);
  timers.advance(1);
  assert.equal(batches[1].source, "chat");
  assert.deepEqual(batchText(batches[1]), { user: "ann, bob", text: "ann: lol\nbob: first" });
});

test("hard max wait closes a batch that never goes quiet", () => {
  const { timers, batches, b } = setup({ chatGapMs: 1500, maxWaitMs: 4000 });
  for (let i = 0; i < 10; i++) {
    b.push("chat", `u${i}`, `msg ${i}`);
    timers.advance(1000);
  }
  assert.equal(batches[0].closedBy, "max-wait");
  assert.equal(batches[0].closedAt - batches[0].openedAt, 4000);
  assert.equal(batches[0].items.length, 4);
});

test("max items, flush, stop, and empty input", () => {
  const { timers, batches, b } = setup({ maxItems: 2 });
  b.push("chat", "a", "   ");
  b.push("chat", "a", "1");
  b.push("chat", "b", "2");
  assert.equal(batches[0].closedBy, "max-items");
  b.push("voice", "m", "x");
  b.flush();
  assert.equal(batches[1].closedBy, "flush");
  b.push("voice", "m", "y");
  b.stop();
  b.push("voice", "m", "z");
  timers.advance(10_000);
  assert.equal(batches.length, 2);
});

test("barge-in note carries the spoken prefix", () => {
  const note = bargeInNote("Oh? A donation", "Oh? A donation? Let me brew something.");
  assert.match(note, /^\[INTERRUPTED\]/);
  assert.match(note, /"Oh\? A donation…"/);
  assert.match(bargeInNote("", "Hello"), /before saying anything/);
});
