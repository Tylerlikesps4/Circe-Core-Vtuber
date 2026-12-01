import { test } from "node:test";
import assert from "node:assert/strict";
import { makeSpeakable, splitShownSpoken, stripThoughts } from "../speakable.js";

test("display keeps tags, actions, asides and thoughts; spoken drops them", () => {
  const split = splitShownSpoken("[happy] *giggles* Oh? A donation (how sweet) <think>they want a shoutout</think> Thank you, Master~");
  assert.equal(split.spoken, "Oh? A donation Thank you, Master");
  assert.equal(split.display, "[happy] *giggles* Oh? A donation (how sweet) (they want a shoutout) Thank you, Master~");
  assert.deepEqual(split.tags, ["happy"]);
  assert.deepEqual(split.thoughts, ["they want a shoutout"]);
});

test("displayThoughts:false hides inner thoughts from captions; stripAsides:false keeps parentheticals", () => {
  const split = splitShownSpoken("Hi <thinking>secret</thinking> there (you too).", { displayThoughts: false, stripAsides: false });
  assert.equal(split.display, "Hi there (you too).");
  assert.equal(split.spoken, "Hi there (you too).");
});

test("think state carries across streamed sentences", () => {
  const state = { inThink: false };
  assert.equal(splitShownSpoken("Okay. <think>Chat is spamming.", {}, state).spoken, "Okay.");
  assert.equal(state.inThink, true);
  const mid = splitShownSpoken("Should I ban them?", {}, state);
  assert.equal(mid.spoken, "");
  assert.deepEqual(mid.thoughts, ["Should I ban them?"]);
  assert.equal(splitShownSpoken("No.</think> Welcome back!", {}, state).spoken, "Welcome back!");
  assert.equal(state.inThink, false);
  assert.deepEqual(stripThoughts("a <inner>b</inner> c").thoughts, ["b"]);
});

test("markdown links keep their text and are not read as tags", () => {
  const split = splitShownSpoken("Read [my grimoire](https://example.com/g) [smug]");
  assert.equal(split.spoken, "Read my grimoire");
  assert.deepEqual(split.tags, ["smug"]);
});

test("makeSpeakable reads symbols, money, math, links and emoji aloud", () => {
  assert.equal(makeSpeakable("That's 50% off & only $5!"), "That's 50 percent off and only 5 dollars!");
  assert.equal(makeSpeakable("$1 or $2.50 or $3k"), "1 dollar or 2.50 dollars or 3 thousand dollars");
  assert.equal(makeSpeakable("It's 20°C, ~5 min"), "It's 20 degrees Celsius, about 5 min");
  assert.equal(makeSpeakable("2^3 and 4^2 and 2^10"), "2 cubed and 4 squared and 2 to the power of 10");
  assert.equal(makeSpeakable("2+2=4"), "2 plus 2 equals 4");
  assert.equal(makeSpeakable("see https://twitch.tv/circe?x=1 now"), "see a link now");
  assert.equal(makeSpeakable("love you 💜✨ chat 👍🏽!"), "love you chat!");
  assert.equal(makeSpeakable("We're #1, 18+ only, Master~"), "We're number 1, 18 plus only, Master");
  assert.equal(makeSpeakable("plain words stay plain."), "plain words stay plain.");
});
