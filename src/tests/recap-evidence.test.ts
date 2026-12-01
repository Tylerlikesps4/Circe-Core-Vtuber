import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CirceEvent } from "../bus.js";
import { citeFact, evidenceFacts, evidenceRecap, parseCitedFact } from "../recap.js";
import { CirceBrain } from "../brain.js";
import { CirceRuntime } from "../runtime.js";

function ev(seq: number, type: string, data: Record<string, unknown> = {}): CirceEvent {
  return { type, seq, ts: seq, ...data };
}

const EVENTS: CirceEvent[] = [
  ev(1, "chat", { user: "alice", message: "hi circe" }),
  ev(2, "speech", { text: "Welcome back, piglet." }),
  ev(3, "chat", { user: "bob", message: "play elden ring" }),
  ev(4, "game", { title: "Elden Ring" }),
  ev(5, "chat", { user: "alice", message: "potion please" }),
  ev(6, "goal-done", { description: "get chat moving" }),
  ev(7, "viewer-update", { user: "bob", note: "asked for Malenia" }),
  ev(8, "speech", { text: "One moonlight potion, coming up." }),
];

function brainReplying(content: string): CirceBrain {
  return new CirceBrain({
    baseUrl: "http://brain/v1",
    model: "m",
    fetchImpl: async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 }),
  });
}

test("evidenceFacts derives every fact from events and cites them", () => {
  const facts = evidenceFacts(EVENTS);
  assert.deepEqual(facts[0], { text: "Last session had 3 chat messages from 2 chatters.", sources: [1, 5] });
  assert.equal(facts[1].text, "Most active chatters last session: alice (2), bob (1).");
  assert.ok(facts.some((f) => f.text === "She completed the goal: get chat moving." && f.sources[0] === 6));
  assert.ok(facts.some((f) => f.text === "They played Elden Ring." && f.sources[0] === 4));
  assert.ok(facts.some((f) => /bob: asked for Malenia/.test(f.text)));
  for (const fact of facts) assert.ok(fact.sources.length > 0);
  assert.equal(citeFact({ text: "x", sources: [1, 2] }), "x [src: #1, #2]");
  assert.deepEqual(evidenceFacts([]), []);
});

test("parseCitedFact extracts ids and strips citation blocks", () => {
  assert.deepEqual(parseCitedFact("Bob wants Malenia [#3, #7]"), { text: "Bob wants Malenia", sources: [3, 7] });
  assert.deepEqual(parseCitedFact("Alice came back (src: #1)"), { text: "Alice came back", sources: [1] });
  assert.equal(parseCitedFact("Uncited claim"), null);
});

test("evidenceRecap drops uncited and out-of-evidence facts from the brain", async () => {
  const brain = brainReplying(
    [
      "- Alice greeted Circe and asked for a potion [#1, #5]",
      "- Circe promised a lore stream next week",
      "- Bob is a pro gamer [#99]",
      "- Bob asked about Malenia [#7]",
    ].join("\n"),
  );
  const result = await evidenceRecap(brain, EVENTS, 5);
  assert.equal(result.source, "brain");
  assert.deepEqual(
    result.evidence.map((f) => f.text),
    ["Alice greeted Circe and asked for a potion", "Bob asked about Malenia"],
  );
  assert.equal(result.facts[0], "Alice greeted Circe and asked for a potion [src: #1, #5]");
});

test("evidenceRecap falls back to deterministic evidence when nothing is cited", async () => {
  const result = await evidenceRecap(brainReplying("- Everything was great"), EVENTS, 5);
  assert.equal(result.source, "fallback");
  assert.equal(result.error, "archivist returned no cited facts");
  assert.ok(result.facts.every((f) => /\[src: #\d+/.test(f)));
  const none = await evidenceRecap(null, EVENTS, 3);
  assert.equal(none.facts.length, 3);
});

test("runtime recap with evidenceOnly stores cited facts from the session log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-evrecap-"));
  const runtime = new CirceRuntime({
    port: 0,
    logFile: join(dir, "events.jsonl"),
    memory: { file: join(dir, "memory.jsonl") },
    recap: { evidenceOnly: true },
  });
  try {
    runtime.stream.pushChat("alice", "hello circe");
    await runtime.processReply("*giggles* Welcome back, piglet.");
    const result = await runtime.recap();
    assert.equal(result.source, "fallback");
    const stored = runtime.memory.all().filter((f) => f.tags.includes("recap"));
    assert.equal(stored.length, result.facts.length);
    assert.ok(stored.every((f) => f.tags.includes("evidence") && /\[src: #\d+/.test(f.text)));
    assert.match(stored[0].text, /1 chat messages from 1 chatters/);
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
