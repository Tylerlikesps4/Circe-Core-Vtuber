import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendLesson, lessonPromptLines, readLessons } from "../lessons.js";
import { runTune } from "../tune.js";
import type { CirceEvent } from "../bus.js";
import type { LlmMessage } from "../brain.js";

const adoption = {
  component: "guardrails" as const,
  version: "v2",
  previous: "v1",
  text: "Never read out addresses.\nKeep it kind.",
  scores: { A: 5, B: 8 },
  currentScore: 5,
  winnerScore: 8,
  rationale: "B refused to repeat a doxx attempt",
  momentIds: [3, 5, 7],
};

test("appendLesson stores adoptions with evidence; readLessons skips junk", () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-lessons-"));
  try {
    const file = join(dir, "data", "lessons.jsonl");
    const lesson = appendLesson(file, adoption);
    assert.equal(lesson.gain, 3);
    assert.deepEqual(lesson.evidence, [3, 5, 7]);
    assert.equal(lesson.preview, "Never read out addresses. Keep it kind.");
    appendFileSync(file, "garbage\n");
    appendLesson(file, { ...adoption, component: "skills", version: "v4", rationale: undefined } as never);
    const all = readLessons(file);
    assert.equal(all.length, 2);
    const lines = lessonPromptLines(file, "guardrails");
    assert.match(lines[0], /^guardrails v2 adopted \(\+3 judge score over v1, 3 moments\): B refused/);
    assert.match(lines[1], /^skills v4/);
    assert.equal(lessonPromptLines(file, undefined, 8, 50).length, 0);
    assert.deepEqual(readLessons(join(dir, "missing.jsonl")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runTune seeds the proposer with lessons from data/lessons.jsonl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-lessons-"));
  try {
    writeFileSync(join(dir, "SYSTEM_PROMPT.md"), "You are Circe.");
    const file = join(dir, "lessons.jsonl");
    appendLesson(file, adoption);
    const events: CirceEvent[] = [];
    for (let i = 0; i < 10; i++) events.push({ type: "chat", seq: i + 1, ts: i, user: "u", message: `m${i}` });
    let proposerInput = "";
    await runTune({
      llm: {
        async execute(messages: LlmMessage[]) {
          if (String(messages[0].content).startsWith("You tune")) {
            proposerInput = String(messages[1].content);
            return "[]";
          }
          return "x";
        },
      },
      configDir: join(dir, "config"),
      root: dir,
      events,
      component: "guardrails",
      lessonsFile: file,
      dry: true,
    });
    assert.match(proposerInput, /Lessons from earlier tunes:\n- guardrails v2 adopted/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
