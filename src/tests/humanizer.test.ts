import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Humanizer } from "../humanizer.js";
import { CirceRuntime } from "../runtime.js";

test("strips assistant-speak and swaps stock AI words, keeping case", () => {
  const h = new Humanizer();
  assert.deepEqual(h.apply("As an AI language model, I must delve into this rich tapestry of chat."), {
    text: "I must dig into this mix of chat.",
    fired: ["as-an-ai-lm", "delve", "tapestry"],
  });
  assert.equal(h.apply("Great question! It is important to note that we leverage magic.").text, "We use magic.");
  assert.equal(h.apply("Furthermore, I utilized delving skills. She delved deep.").text, "Also, I used digging skills. She dug deep.");
  assert.equal(h.apply("*giggles* Certainly! the the potion is ready").text, "*giggles* The potion is ready");
  const clean = "*smirks* Brewing a moonlight potion, piglets.";
  assert.deepEqual(h.apply(clean), { text: clean, fired: [] });
});

test("caps tics per line and honors disable / extra rules / rules file", () => {
  const h = new Humanizer({ tics: ["My Little Piglets", "heart"], maxTic: 1 });
  assert.equal(
    h.apply("Hello, My Little Piglets! Love you, heart. Bye, my little piglets, heart.").text,
    "Hello, My Little Piglets! Love you, heart. Bye.",
  );
  const keep = new Humanizer({ disable: ["delve"] });
  assert.equal(keep.apply("Let us delve.").text, "Let us delve.");
  const dir = mkdtempSync(join(tmpdir(), "circe-hum-"));
  try {
    const file = join(dir, "rules.json");
    writeFileSync(file, JSON.stringify({ rules: [{ id: "hype", pattern: "\\bgame-changer\\b", replace: "big deal" }, { id: "bad", pattern: "(" }] }));
    const custom = new Humanizer({ rulesFile: file });
    assert.equal(custom.apply("This potion is a game-changer.").text, "This potion is a big deal.");
    assert.equal(new Humanizer({ rulesFile: join(dir, "missing.json") }).apply("delve").text, "Dig");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime humanizes speech before TTS and caps the persona tic", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-hum-"));
  const runtime = new CirceRuntime({ port: 0, logFile: join(dir, "events.jsonl"), humanizer: true, persona: "evil-neuro" });
  try {
    const fired: unknown[] = [];
    runtime.bus.on((e) => {
      if (e.type === "humanizer") fired.push(e.fired);
    });
    const out = await runtime.processReply("*smirks* Let us delve in, heart. Truly, heart.");
    assert.equal(out.speech, "Let us dig in, heart. Truly.");
    assert.equal(fired.length, 1);
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
