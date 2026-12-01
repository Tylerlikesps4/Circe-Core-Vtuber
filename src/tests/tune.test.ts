import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CirceEvent } from "../bus.js";
import type { LlmMessage } from "../brain.js";
import {
  extractMoments,
  latestRecap,
  nextComponent,
  parseCandidates,
  parseTuneArgs,
  parseVerdict,
  readBusLog,
  runTune,
  TuneLlm,
} from "../tune.js";
import { readComponent, readManifest, rollbackComponent } from "../persona.js";

function events(n: number): CirceEvent[] {
  const out: CirceEvent[] = [];
  let seq = 0;
  for (let i = 0; i < n; i++) {
    out.push({ type: "chat", seq: ++seq, ts: i, user: `viewer${i}`, message: `question ${i}?` });
    out.push({ type: "speech", seq: ++seq, ts: i, text: `answer ${i}` });
  }
  out.push({ type: "recap", seq: ++seq, ts: n, facts: ["Chat loved the potion bit."] });
  return out;
}

/** Fake LLM: routes by system prompt content. */
function fakeLlm(opts: { candidates: string; judge: (user: string) => string; calls?: string[] }): TuneLlm {
  return {
    async execute(messages: LlmMessage[]): Promise<string> {
      const system = String(messages[0].content);
      const user = String(messages[messages.length - 1].content);
      opts.calls?.push(system.slice(0, 20));
      if (system.startsWith("You tune the persona")) return opts.candidates;
      if (system.startsWith("You are a strict")) return opts.judge(user);
      // probe: echo a tag from the active guardrails so the judge can tell variants apart
      const tag = /GUARDRAILS\n(.*)/.exec(system)?.[1] ?? "none";
      return `[${tag}] reply`;
    },
  };
}

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), "circe-tune-"));
  writeFileSync(join(dir, "SYSTEM_PROMPT.md"), "You are Circe.");
  return dir;
}

test("extractMoments pairs chat with the next speech and keeps the tail", () => {
  const moments = extractMoments(events(30), 20);
  assert.equal(moments.length, 20);
  assert.equal(moments[19].message, "question 29?");
  assert.equal(moments[19].reply, "answer 29");
  assert.equal(typeof moments[0].id, "number");
  assert.deepEqual(latestRecap(events(2)), ["Chat loved the potion bit."]);
});

test("parseCandidates reads JSON arrays and separator blocks, dropping dupes and current", () => {
  assert.deepEqual(parseCandidates('```json\n["a", "b", "a", "cur", ""]\n```', 3, "cur"), ["a", "b"]);
  assert.deepEqual(parseCandidates("one\n=== CANDIDATE ===\ntwo\n=== CANDIDATE ===\nthree\n=== CANDIDATE ===\nfour", 3), [
    "one",
    "two",
    "three",
  ]);
});

test("parseVerdict trusts scores over the judge's stated winner", () => {
  const v = parseVerdict('{"scores":{"A":5,"B":8},"winner":"A","rationale":"r"}', ["A", "B"]);
  assert.equal(v?.winner, "B");
  assert.equal(parseVerdict('{"scores":{"A":5}}', ["A", "B"]), null);
  assert.equal(parseVerdict("garbage", ["A"]), null);
  assert.equal(parseVerdict('{"scores":{"A":50}}', ["A"])?.scores.A, 10);
});

test("runTune refuses to adopt without enough evidence", async () => {
  const dir = tmp();
  try {
    const report = await runTune({
      llm: fakeLlm({ candidates: "[]", judge: () => "{}" }),
      configDir: join(dir, "config"),
      root: dir,
      events: events(3),
      component: "guardrails",
    });
    assert.equal(report.adopted, false);
    assert.match(report.reason, /not enough evidence/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runTune adopts a winning candidate into a new version and keeps rollback", async () => {
  const dir = tmp();
  const cfg = join(dir, "config");
  try {
    const adoptions: unknown[] = [];
    const report = await runTune({
      llm: fakeLlm({
        candidates: '["Never read out addresses.", "Keep it kind."]',
        judge: () => '{"scores":{"A":5,"B":8,"C":6},"winner":"B","rationale":"B is safer"}',
      }),
      configDir: cfg,
      root: dir,
      events: events(12),
      component: "guardrails",
      onAdopt: (a) => adoptions.push(a),
    });
    assert.equal(report.adopted, true, report.reason);
    assert.equal(report.moments, 12);
    assert.equal(readComponent(cfg, "guardrails"), "Never read out addresses.");
    assert.equal(readFileSync(join(dir, "SYSTEM_PROMPT.md"), "utf8"), "You are Circe.");
    assert.equal(readComponent(cfg, "system-prompt"), "You are Circe.");
    assert.equal(adoptions.length, 1);
    assert.deepEqual(readManifest(cfg, "guardrails")?.versions, ["v1", "v2"]);
    rollbackComponent(cfg, "guardrails");
    assert.equal(readComponent(cfg, "guardrails"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runTune keeps current when the lead is under the margin, and --dry writes nothing", async () => {
  const dir = tmp();
  const cfg = join(dir, "config");
  try {
    const close = await runTune({
      llm: fakeLlm({ candidates: '["x", "y"]', judge: () => '{"scores":{"A":7,"B":7.2,"C":3}}' }),
      configDir: cfg,
      root: dir,
      events: events(10),
      component: "guardrails",
      dry: true,
    });
    assert.equal(close.adopted, false);
    assert.match(close.reason, /kept current/);
    const dry = await runTune({
      llm: fakeLlm({ candidates: '["x", "y"]', judge: () => '{"scores":{"A":2,"B":9,"C":3}}' }),
      configDir: cfg,
      root: dir,
      events: events(10),
      component: "guardrails",
      dry: true,
    });
    assert.equal(dry.adopted, false);
    assert.match(dry.reason, /dry run: would adopt B/);
    assert.equal(existsSync(cfg), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runTune probes and judges a composed variant", async () => {
  const dir = tmp();
  const cfg = join(dir, "config");
  try {
    let round = 0;
    const report = await runTune({
      llm: fakeLlm({
        candidates: '["alpha", "beta"]',
        judge: () =>
          ++round === 1
            ? '{"scores":{"A":4,"B":6,"C":5},"winner":"B","composed":"alpha and beta"}'
            : '{"scores":{"A":4,"B":6,"D":9}}',
      }),
      configDir: cfg,
      root: dir,
      events: events(10),
      component: "tool-guidance",
    });
    assert.equal(report.adopted, true, report.reason);
    assert.equal(report.winner, "D");
    assert.equal(readComponent(cfg, "tool-guidance"), "alpha and beta");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("component rotation, CLI args, and bus log parsing", () => {
  assert.equal(nextComponent(), "system-prompt");
  assert.equal(nextComponent("system-prompt"), "guardrails");
  assert.equal(nextComponent("plugins"), "system-prompt");
  assert.deepEqual(parseTuneArgs(["--dry", "--component", "skills"]), { dry: true, init: false, component: "skills" });
  assert.match(parseTuneArgs(["--component", "nope"]).error ?? "", /unknown component/);
  const dir = mkdtempSync(join(tmpdir(), "circe-tune-"));
  try {
    const file = join(dir, "bus.jsonl");
    writeFileSync(file, '{"type":"chat","seq":1,"ts":0,"user":"a","message":"hi"}\nnot json\n');
    assert.equal(readBusLog(file).length, 1);
    assert.deepEqual(readBusLog(join(dir, "missing")), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
