// Unit tests for src/render.ts (chat card + TTS segmentation). Needs Node >= 22.18:
//   npm run test:render
// Inputs are reconstructed from the v0.3.1 bug screenshot (nvidia/nemotron-3.5-lightning:free).
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  renderReply,
  stripControl,
  cleanAction,
  joinActions,
  looksLikeAction,
  parseRemember,
  spokenText,
  displayLine,
  SegmentFeed,
  MIN_SEGMENT,
} from "../src/render.ts";

// Well-formed reply, as the persona asks for (*action* speech), with the control-token echo.
const WELL =
  "*nods* That's my Anu — *nods* So! Now that that's settled *smugs* in my spell lattice... " +
  "*tilts head* Or are you just testing if I *gestures vaguely* remembered? *pouts playfully* " +
  "Because I *giggles* actually did. Honest. ✨\n/REMEMBERED.";
// Same reply with no spaces around the asterisks and a dropped opening one: the shape that made
// v0.3.1 pair asterisks the wrong way round (speech became chips, actions glued into the header).
const MISALIGNED =
  "nods*That's my Anu —*nods*So! Now that that's*smugs*settled*in my spell lattice...*tilts head*" +
  "Or are you just testing if I*gestures vaguely*remembered?*pouts playfully*Because I*giggles*actually did. Honest. ✨";
const SPEECH =
  "That's my Anu — So! Now that that's settled in my spell lattice... Or are you just testing if I remembered? " +
  "Because I actually did. Honest. ✨";

/** Split text into stream chunks the way OpenRouter deltas arrive (some whitespace-only, some mid-word). */
function chunk(text, seed = 7) {
  const out = [];
  let i = 0;
  let r = seed;
  while (i < text.length) {
    r = (r * 1103515245 + 12345) % 2147483648;
    const n = 1 + (r % 6);
    out.push(text.slice(i, i + n));
    i += n;
  }
  return out;
}

const sentenceEnd = /[.!?…]["'”’)\]]*$|✨$/;

/* ---------- bug 1: actions ---------- */

test("actions: distinct actions joined with ', ', no gluing, repeats deduped", () => {
  for (const raw of [WELL, MISALIGNED]) {
    const r = renderReply(raw);
    assert.equal(r.actionLine, "nods, smugs, tilts head, gestures vaguely, pouts playfully, giggles", raw.slice(0, 20));
    assert.doesNotMatch(r.speech, /nodsnods|smugstilts|\*/);
    assert.doesNotMatch(r.actionLine, /nodsnods/);
  }
});

test("actions: cleanAction dedupes glued and repeated words", () => {
  assert.equal(cleanAction("nodsnods"), "nods");
  assert.equal(cleanAction("nods nods"), "nods");
  assert.equal(cleanAction("  tilts   head \n"), "tilts head");
  assert.equal(joinActions(["nods", "nods", "smugs", "Nods"]), "nods, smugs, Nods");
  assert.equal(joinActions(["nods", "smugs", "nods"]), "nods, smugs, nods");
});

test("actions: adjacent *a**b* and actions across lines keep word boundaries in speech", () => {
  const r = renderReply("*nods**nods* Hi there, Anu!\n*giggles*\nI missed you so much, you know.");
  assert.equal(r.actionLine, "nods, giggles");
  assert.equal(r.speech, "Hi there, Anu! I missed you so much, you know.");
  const g = renderReply("Wait*gasps*what did you just say to me?");
  assert.equal(g.speech, "Wait what did you just say to me?");
  assert.equal(g.actionLine, "gasps");
});

test("actions: italic speech between asterisks stays speech; markdown bold is not an action", () => {
  const r = renderReply("*smiles softly* *I really did miss you, Anu.* That's the truth, **really**.");
  assert.equal(r.actionLine, "smiles softly");
  assert.equal(r.speech, "I really did miss you, Anu. That's the truth, really.");
});

test("actions: looksLikeAction", () => {
  for (const a of ["nods", "tilts head with a mischievous smile", "gestures vaguely", "smiles at you"]) assert.ok(looksLikeAction(a), a);
  for (const s of ["That's my Anu —", "Because I", "remembered?", "in my spell lattice...", "Or are you just testing if I"])
    assert.ok(!looksLikeAction(s), s);
  for (const s of ["settled", "actually did. Honest.", "did", "Thanks"]) assert.ok(!looksLikeAction(s, true), s);
});

test("actions: a stray unclosed asterisk at the end", () => {
  assert.equal(renderReply("You're impossible, you know that? *sighs").actionLine, "sighs");
  assert.equal(renderReply("You're impossible, you know that? *sighs").speech, "You're impossible, you know that?");
  assert.equal(renderReply("*nods* Fine, fine. *But I'm keeping score.").speech, "Fine, fine. But I'm keeping score.");
});

/* ---------- bug 2: segmentation ---------- */

test("segments: the screenshot reply is whole sentences, never mid-sentence chips", () => {
  for (const raw of [WELL, MISALIGNED]) {
    const r = renderReply(raw);
    assert.equal(r.speech, SPEECH);
    assert.deepEqual(
      r.segments.map((s) => s.text),
      [
        "That's my Anu — So! Now that that's settled in my spell lattice...",
        "Or are you just testing if I remembered? Because I actually did. Honest. ✨",
      ],
    );
    for (const s of r.segments) {
      assert.match(s.text, sentenceEnd, s.text);
      assert.ok(s.text.length >= MIN_SEGMENT, s.text);
    }
    assert.equal(r.segments.map((s) => s.text).join(" "), r.speech);
  }
});

test("segments: emotion follows the action in/before its sentence", () => {
  const r = renderReply(WELL);
  assert.deepEqual(r.segments.map((s) => s.emotion), ["warm", "attentive"]);
  const t = renderReply("*giggles* That is the silliest thing I have heard all week. *sighs* Fine, I suppose I will help you with it.");
  assert.deepEqual(t.segments.map((s) => s.emotion), ["playful", "deadpan"]);
  assert.equal(renderReply("No cues in this sentence at all, just words.").segments[0].emotion, "neutral");
});

test("segments: no breaks at em dashes, line breaks or ellipses mid-sentence", () => {
  const r = renderReply("Well — if you insist\non knowing — the answer is\nthat I already knew it all along.");
  assert.equal(r.segments.length, 1);
  assert.equal(r.segments[0].text, "Well — if you insist on knowing — the answer is that I already knew it all along.");
  const e = renderReply("I was thinking... maybe we could try again tomorrow? It would be fun, honestly.");
  assert.deepEqual(e.segments.map((s) => s.text), ["I was thinking... maybe we could try again tomorrow?", "It would be fun, honestly."]);
});

test("segments: explicit [emotion] tags break and colour their sentence", () => {
  const r = renderReply("[happy] You came back to see me after all this time! [sad] But you're leaving again so soon, aren't you?");
  assert.deepEqual(r.segments, [
    { emotion: "happy", text: "You came back to see me after all this time!" },
    { emotion: "sad", text: "But you're leaving again so soon, aren't you?" },
  ]);
  assert.doesNotMatch(r.speech, /\[/);
});

test("segments: fragments under the minimum merge into a neighbour", () => {
  const r = renderReply("Hi! Oh. You again? Well, I suppose I can make some time for you today.");
  assert.deepEqual(r.segments.map((s) => s.text), ["Hi! Oh. You again? Well, I suppose I can make some time for you today."]);
  const solo = renderReply("Okay.");
  assert.deepEqual(solo.segments.map((s) => s.text), ["Okay."]);
});

/* ---------- bug 3: control tokens ---------- */

test("control: /REMEMBERED. and slash-command echoes never reach display or TTS", () => {
  assert.equal(stripControl("Got it.\n/REMEMBERED.\nAnything else?"), "Got it.\nAnything else?");
  assert.equal(stripControl("/remember Anu likes jasmine tea\nNoted!"), "Noted!");
  assert.equal(renderReply("Done /REMEMBERED. Happy now?").speech, "Done Happy now?");
  assert.equal(renderReply("[REMEMBERED] Of course I'll remember that.").speech, "Of course I'll remember that.");
  assert.equal(stripControl("Half the time it's 50/50, and/or worse."), "Half the time it's 50/50, and/or worse.");
  for (const fn of [spokenText, (t) => renderReply(t).segments.map((s) => s.text).join(" "), displayLine]) {
    const out = fn(WELL);
    assert.doesNotMatch(out, /REMEMBERED|\/[A-Za-z]/);
  }
  assert.equal(spokenText("/REMEMBERED."), "");
});

test("control: /remember command parsing (memory save path)", () => {
  assert.equal(parseRemember("/remember Anu likes jasmine tea"), "Anu likes jasmine tea");
  assert.equal(parseRemember("/Remember: birthday is Nov 17"), "birthday is Nov 17");
  assert.equal(parseRemember("/remember"), "");
  assert.equal(parseRemember("remember when we met?"), null);
  assert.equal(parseRemember("/rememberance"), null);
});

/* ---------- streaming ---------- */

function streamThrough(raw, seed) {
  const got = [];
  const feed = new SegmentFeed((text, emotion) => got.push({ text, emotion }));
  let acc = "";
  const drafts = [];
  for (const c of chunk(raw, seed)) {
    acc += c;
    feed.update(acc);
    drafts.push(renderReply(acc, { partial: true }));
  }
  feed.flush(acc);
  return { got, drafts, acc };
}

test("stream: chunked replies speak whole sentences once, in order, nothing dropped", () => {
  for (const raw of [WELL, MISALIGNED]) {
    for (const seed of [1, 7, 42, 99, 1234]) {
      const { got, acc } = streamThrough(raw, seed);
      assert.equal(acc, raw); // inter-chunk whitespace preserved
      const spoken = got.map((g) => g.text).join(" ");
      assert.equal(spoken, SPEECH, `seed ${seed}`);
      for (const g of got.slice(0, -1)) {
        assert.match(g.text, sentenceEnd, `seed ${seed}: ${g.text}`);
        assert.ok(g.text.length >= MIN_SEGMENT, `seed ${seed}: ${g.text}`);
      }
      for (const g of got) assert.doesNotMatch(g.text, /\*|REMEMBERED|nodsnods/);
    }
  }
});

test("stream: the live draft never shows glued actions, raw asterisks or a half-typed /REMEMBERED", () => {
  const { drafts } = streamThrough(WELL, 3);
  for (const d of drafts) {
    assert.doesNotMatch(d.speech, /\*|nodsnods|\/R/);
    assert.doesNotMatch(d.actionLine, /nodsnods|smugstilts/);
  }
  assert.equal(drafts[drafts.length - 1].speech, SPEECH);
});

test("stream: emotion tag + action reach the TTS segment", () => {
  const raw = "*giggles* Oh, you're absolutely hopeless, Anu. [sad] But I'd miss you terribly if you ever stopped visiting me.";
  const { got } = streamThrough(raw, 5);
  assert.deepEqual(got, [
    { text: "Oh, you're absolutely hopeless, Anu.", emotion: "playful" },
    { text: "But I'd miss you terribly if you ever stopped visiting me.", emotion: "sad" },
  ]);
});
