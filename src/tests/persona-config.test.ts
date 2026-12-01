import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  composeSystemPrompt,
  configSystemPrompt,
  initPersonaConfig,
  loadPersonaConfig,
  PERSONA_COMPONENTS,
  readComponent,
  readManifest,
  rollbackComponent,
  writeComponentVersion,
  DEFAULT_PERSONA,
} from "../persona.js";

function tmp(): string {
  return mkdtempSync(join(tmpdir(), "circe-cfg-"));
}

test("configSystemPrompt is null without config/ so behavior is unchanged", () => {
  const dir = tmp();
  try {
    assert.equal(configSystemPrompt(join(dir, "config"), dir), null);
    assert.deepEqual(loadPersonaConfig(join(dir, "config")), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("initPersonaConfig scaffolds every component from SYSTEM_PROMPT.md", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "SYSTEM_PROMPT.md"), "You are Circe from the file.");
    const cfg = join(dir, "config");
    const created = initPersonaConfig(cfg, dir);
    assert.deepEqual(created, [...PERSONA_COMPONENTS]);
    assert.equal(readComponent(cfg, "system-prompt"), "You are Circe from the file.");
    assert.equal(readComponent(cfg, "guardrails"), "");
    // idempotent
    assert.deepEqual(initPersonaConfig(cfg, dir), []);
    assert.equal(configSystemPrompt(cfg, dir), "You are Circe from the file.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("composeSystemPrompt falls back to legacy files and appends sections", () => {
  const dir = tmp();
  try {
    writeFileSync(join(dir, "CIRCE.md"), "Lore bible.");
    assert.equal(composeSystemPrompt({}, {}, dir), "Lore bible.");
    const composed = composeSystemPrompt({ guardrails: "Never share addresses." }, { "tool-guidance": "Use tools sparingly." }, dir);
    assert.match(composed, /^Lore bible\./);
    assert.match(composed, /GUARDRAILS\nNever share addresses\./);
    assert.match(composed, /TOOL GUIDANCE\nUse tools sparingly\./);
    const empty = mkdtempSync(join(tmpdir(), "circe-cfg-"));
    assert.equal(composeSystemPrompt({}, {}, empty), DEFAULT_PERSONA.systemPrompt);
    rmSync(empty, { recursive: true, force: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("writeComponentVersion versions files and rollbackComponent moves the pointer", () => {
  const dir = tmp();
  try {
    const cfg = join(dir, "config");
    assert.equal(writeComponentVersion(cfg, "guardrails", "one"), "v1");
    assert.equal(writeComponentVersion(cfg, "guardrails", "two"), "v2");
    assert.equal(readComponent(cfg, "guardrails"), "two");
    assert.deepEqual(readManifest(cfg, "guardrails"), { active: "v2", versions: ["v1", "v2"] });
    const rolled = rollbackComponent(cfg, "guardrails");
    assert.equal(rolled?.active, "v1");
    assert.equal(readComponent(cfg, "guardrails"), "one");
    // v2 file is kept for roll-forward
    assert.ok(existsSync(join(cfg, "guardrails", "v2.md")));
    assert.equal(rollbackComponent(cfg, "guardrails"), null);
    assert.equal(rollbackComponent(cfg, "guardrails", "v2")?.active, "v2");
    assert.equal(rollbackComponent(cfg, "guardrails", "v9"), null);
    assert.equal(readFileSync(join(cfg, "guardrails", "v1.md"), "utf8"), "one\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
