import { test } from "node:test";
import assert from "node:assert/strict";
import { Manneri, repeatFeedback, tokens } from "../manneri.js";

test("tokens drop markers, tags, punctuation and apostrophes", () => {
  assert.deepEqual(tokens("*giggles* [happy] Oh, Master~ don't!"), ["oh", "master", "dont"]);
});

test("a fresh reply passes; an empty history never flags", () => {
  const m = new Manneri();
  assert.equal(m.check("Anything at all").repeated, false);
  m.record("*smirks* The cauldron is bubbling with moonlight tonight, piglets.");
  const fresh = m.check("Who wants to hear about the time I turned a sailor into a pig?");
  assert.equal(fresh.repeated, false, fresh.reasons.join("; "));
  assert.equal(m.nudge(), "");
});

test("flags a repeated opening, heavy phrase overlap, and the same topic", () => {
  const m = new Manneri();
  m.record("Oh my piglets, the potion of eternal youth needs a dragon scale and three tears.");
  const report = m.check("Oh my piglets, the potion of eternal youth needs a dragon scale, trust me.");
  assert.equal(report.repeated, true);
  assert.ok(report.reasons.some((r) => r.startsWith("same opening")));
  assert.ok(report.reasons.some((r) => r.includes("phrasing repeats")));
  assert.ok(report.reasons.includes("same topic as her previous line"));
  assert.ok(report.overlap > 0.5);
  assert.match(repeatFeedback(report), /fresh opening/);
});

test("nudge calls out repeated openings and overused words; allow-list is respected", () => {
  const m = new Manneri({ allow: ["piglets"] });
  m.record("Oh my goodness, the cauldron is magical piglets.");
  m.record("Oh my goodness, chat is magical today piglets.");
  m.record("Something magical happened with the cauldron piglets.");
  m.record("Truly magical vibes in the cauldron, piglets.");
  const nudge = m.nudge();
  assert.match(nudge, /^\[VARIETY\]/);
  assert.match(nudge, /"oh my goodness…"/);
  assert.match(nudge, /magical, cauldron/);
  assert.doesNotMatch(nudge, /piglets/);
  const report = m.check("Behold, a magical cauldron of spaghetti for dinner.");
  assert.deepEqual(report.overused.sort(), ["cauldron", "magical"]);
  assert.ok(report.reasons.some((r) => r.startsWith("leans on overused words")));
});

test("window keeps only the most recent turns", () => {
  const m = new Manneri({ window: 2 });
  m.record("First line about witches and broomsticks entirely.");
  m.record("Second line on a different subject matter.");
  m.record("Third line here about the weather outside.");
  assert.equal(m.size, 2);
  assert.equal(m.check("First line about witches and broomsticks entirely.").repeated, false);
});
