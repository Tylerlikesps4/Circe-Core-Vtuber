import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applySettingsEnv } from "../settings.js";

test("applySettingsEnv fills unset CIRCE_* vars and never overrides env", () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-set-"));
  try {
    const file = join(dir, "s.json");
    writeFileSync(
      file,
      JSON.stringify({ circeEnv: { CIRCE_SHIELD: true, CIRCE_PORT: 9000, CIRCE_TTS: "piper", PATH: "/evil", CIRCE_OBJ: {}, CIRCE_EMPTY: "" } }),
    );
    const env: NodeJS.ProcessEnv = { CIRCE_TTS: "espeak" };
    const applied = applySettingsEnv(file, env);
    assert.deepEqual(applied.sort(), ["CIRCE_PORT", "CIRCE_SHIELD"]);
    assert.equal(env.CIRCE_SHIELD, "1");
    assert.equal(env.CIRCE_PORT, "9000");
    assert.equal(env.CIRCE_TTS, "espeak");
    assert.equal(env.PATH, undefined);
    assert.equal(env.CIRCE_EMPTY, undefined);
    assert.deepEqual(applySettingsEnv(join(dir, "missing.json"), env), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
