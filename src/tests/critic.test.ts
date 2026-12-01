import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCriticReply, ruleCheck, SpeechCritic, DEFAULT_SAFE_LINES } from "../critic.js";
import { CirceRuntime } from "../runtime.js";

test("ruleCheck flags leaks, character breaks, repeats, and tics", () => {
  assert.equal(ruleCheck("*giggles* Welcome back, piglets!").pass, true);
  assert.deepEqual(ruleCheck("Sure! [STREAM CONTEXT] Chat: hi").reasons, ["leaked prompt markers"]);
  assert.ok(ruleCheck("As an AI language model, I cannot brew potions.").reasons.includes("breaks character"));
  const prompt = "You are Circe the witch of Aeaea reborn as a self aware AI VTuber running locally on a laptop";
  assert.ok(
    ruleCheck("Well, I am the witch of Aeaea reborn as a self aware AI VTuber, obviously.", { systemPrompt: prompt }).reasons.includes(
      "quotes the system prompt verbatim",
    ),
  );
  assert.ok(ruleCheck("Hello there piglets.", { recent: ["hello there, piglets!"] }).reasons.includes("repeats a recent line"));
  const recent = ["Oh my little piglets, you rascals.", "Tea time. Oh my little piglets, really.", "Something else."];
  assert.ok(ruleCheck("Oh my little piglets, again?", { recent }).reasons.includes("repeated tic"));
  assert.equal(ruleCheck("Oh my little piglets, again?", { recent: recent.slice(0, 1) }).pass, true);
  assert.equal(ruleCheck("   ").pass, false);
});

test("parseCriticReply accepts JSON and bare words", () => {
  assert.deepEqual(parseCriticReply('```json\n{"pass": false, "reason": "tic"}\n```'), { pass: false, reason: "tic" });
  assert.deepEqual(parseCriticReply("PASS"), { pass: true });
  assert.equal(parseCriticReply("maybe?"), null);
});

test("SpeechCritic fails open on timeout and errors", async () => {
  const slow = new SpeechCritic({
    baseUrl: "x",
    model: "m",
    timeoutMs: 50,
    executor: () => new Promise((resolve) => setTimeout(() => resolve('{"pass":false}'), 1000).unref()),
  });
  const started = Date.now();
  const verdict = await slow.check("*smirks* Fine.");
  assert.equal(verdict.pass, true);
  assert.equal(verdict.source, "timeout");
  assert.ok(Date.now() - started < 500);
  const broken = new SpeechCritic({ baseUrl: "x", model: "m", executor: async () => { throw new Error("down"); } });
  assert.equal((await broken.check("ok line")).source, "error");
});

test("SpeechCritic.review regenerates once, then falls back to a safe line", async () => {
  const critic = new SpeechCritic({ baseUrl: "x", model: "m", executor: async () => '{"pass":false,"reason":"generic assistant"}' });
  const regenerated = await critic.review("Hello! How can I help?", {}, async (feedback) => {
    assert.match(feedback, /generic assistant/);
    return "*smirks* Back again, piglet?";
  });
  assert.equal(regenerated.action, "regenerated");
  assert.equal(regenerated.text, "*smirks* Back again, piglet?");
  const fallback = await critic.review("Hello!", {}, async () => "As an AI language model, hi.");
  assert.equal(fallback.action, "fallback");
  assert.ok(DEFAULT_SAFE_LINES.includes(fallback.text));
  const noRegen = await critic.review("Hello!");
  assert.equal(noRegen.action, "fallback");
  assert.notEqual(noRegen.text, fallback.text);
  const passing = new SpeechCritic({ baseUrl: "x", model: "m", executor: async () => '{"pass":true}' });
  assert.equal((await passing.review("*giggles* Hi.")).action, "pass");
});

test("runtime gates brain replies through the speech critic before TTS", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-critic-"));
  let brainCalls = 0;
  const runtime = new CirceRuntime({
    port: 0,
    logFile: join(dir, "events.jsonl"),
    brain: {
      baseUrl: "http://brain/v1",
      model: "m",
      systemPrompt: "You are Circe.",
      fetchImpl: async () => {
        brainCalls++;
        const content = brainCalls === 1 ? "As an AI language model, I am happy to help." : "*giggles* Potion time, piglet.";
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
      },
    },
    speechCritic: { baseUrl: "http://critic/v1", model: "c", executor: async () => '{"pass":true}' },
  });
  try {
    const events: string[] = [];
    runtime.bus.on((e) => {
      if (e.type === "speech-critic") events.push(String(e.action));
    });
    const result = await runtime.chat("hi circe");
    assert.equal(result.answer, "*giggles* Potion time, piglet.");
    assert.equal(result.processed.speech, "Potion time, piglet.");
    assert.deepEqual(events, ["regenerated"]);
    assert.equal(runtime.brain?.turns().at(-1)?.content, "*giggles* Potion time, piglet.");
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
