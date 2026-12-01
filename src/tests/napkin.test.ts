import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addCorrection, cleanCorrection, napkinPrompt, readNapkinEntries, NAPKIN_HEADER } from "../napkin.js";
import { CirceRuntime } from "../runtime.js";

test("addCorrection creates, dedupes, and keeps one bounded line per entry", () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-napkin-"));
  try {
    const file = join(dir, "data", "napkin.md");
    const now = new Date("2026-12-01T12:00:00Z");
    assert.deepEqual(addCorrection(file, "Master's cat is named\nMochi, not Mocha.", now), {
      date: "2026-12-01",
      text: "Master's cat is named Mochi, not Mocha.",
    });
    assert.equal(addCorrection(file, "master's CAT is named mochi, not mocha.", now), null);
    assert.equal(addCorrection(file, "   ", now), null);
    addCorrection(file, "Don't call the game Elden Rings.", now);
    assert.ok(readFileSync(file, "utf8").startsWith(NAPKIN_HEADER));
    assert.equal(readNapkinEntries(file).length, 2);
    assert.equal(cleanCorrection("x".repeat(400)).length, 300);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("napkinPrompt keeps the newest entries within the size bound", () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-napkin-"));
  try {
    const file = join(dir, "napkin.md");
    assert.equal(napkinPrompt(file), "");
    for (let i = 0; i < 10; i++) addCorrection(file, `correction number ${i}`);
    const prompt = napkinPrompt(file, 80);
    assert.match(prompt, /^\[NAPKIN\]/);
    assert.match(prompt, /correction number 9/);
    assert.doesNotMatch(prompt, /correction number 0/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runtime reads the napkin into the prompt and accepts POST /napkin and the tool", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-napkin-"));
  const file = join(dir, "napkin.md");
  addCorrection(file, "Mochi is a cat.");
  const systems: string[] = [];
  let round = 0;
  const runtime = new CirceRuntime({
    port: 0,
    logFile: join(dir, "events.jsonl"),
    napkin: { file },
    tools: true,
    brain: {
      baseUrl: "http://brain/v1",
      model: "m",
      systemPrompt: "You are Circe.",
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(String(init?.body)) as { messages: { content: string }[] };
        systems.push(body.messages[0].content);
        round++;
        const content = round === 2 ? '{"tool":"napkin_add","args":{"text":"Boss is Malenia."}}' : "*giggles* Noted.";
        return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
      },
    },
  });
  await runtime.start();
  try {
    await runtime.chat("hi");
    assert.match(systems[0], /\[NAPKIN\][\s\S]*Mochi is a cat\./);
    const res = await fetch(`http://127.0.0.1:${runtime.stream.port}/napkin`, {
      method: "POST",
      body: JSON.stringify({ text: "Master hates spoilers." }),
    });
    assert.equal(res.status, 200);
    await runtime.chat("who is the boss?", { tools: true });
    assert.match(systems.at(-1)!, /Master hates spoilers\./);
    assert.deepEqual(
      readNapkinEntries(file).map((e) => e.text),
      ["Mochi is a cat.", "Master hates spoilers.", "Boss is Malenia."],
    );
    const got = (await (await fetch(`http://127.0.0.1:${runtime.stream.port}/napkin`)).json()) as { prompt: string };
    assert.match(got.prompt, /Boss is Malenia/);
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
