import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CirceRuntime, CirceRuntimeOptions } from "../runtime.js";
import type { VtubeSocket } from "../vtube.js";

async function withRuntime(options: CirceRuntimeOptions, fn: (rt: CirceRuntime) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "circe-t1-"));
  const runtime = new CirceRuntime({ port: 0, logFile: join(dir, "events.jsonl"), ...options });
  try {
    await fn(runtime);
  } finally {
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Brain whose replies come from `lines` in order; records every system prompt. */
function scriptedBrain(lines: string[], systems: string[] = []) {
  let i = 0;
  return {
    baseUrl: "http://brain/v1",
    model: "m",
    systemPrompt: "You are Circe.",
    fetchImpl: async (_url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { role: string; content: string }[] };
      systems.push(body.messages?.find((m) => m.role === "system")?.content ?? "");
      const content = lines[Math.min(i++, lines.length - 1)];
      return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
    },
  };
}

test("tier1 flags default off: tags stay in speech, no display, no arbiter/batcher/manneri", async () => {
  await withRuntime({}, async (rt) => {
    const out = await rt.processReply("[happy] *giggles* 50% off, Master~");
    assert.equal(out.speech, "[happy] 50% off, Master~");
    assert.equal(out.display, undefined);
    assert.equal(rt.arbiter, null);
    assert.equal(rt.batcher, null);
    assert.equal(rt.manneri, null);
  });
});

test("speakable: captions keep stage directions, TTS gets clean text, [tags] reach the emotion tracker", async () => {
  await withRuntime({ speakable: true }, async (rt) => {
    const captions: unknown[] = [];
    const expressions: string[] = [];
    rt.bus.on((e) => {
      if (e.type === "caption") captions.push(e.display);
      if (e.type === "expression") expressions.push(String(e.marker));
    });
    const out = await rt.processReply("[happy] *giggles* That's 50% off (wink) <think>sell it</think> Master~");
    assert.equal(out.speech, "That's 50 percent off Master");
    assert.equal(out.display, "[happy] *giggles* That's 50% off (wink) (sell it) Master~");
    assert.deepEqual(captions, [out.display]);
    assert.deepEqual(expressions.sort(), ["giggles", "happy"]);
    assert.ok(out.cues.some((c) => c.marker === "happy"));
  });
});

test("arbiter: autopilot lines drop while the floor is held, chat lines queue behind it", async () => {
  await withRuntime({ arbiter: true }, async (rt) => {
    let release!: () => void;
    const held = rt.arbiter!.speak({ source: "duet", text: "holding" }, () => new Promise<void>((r) => (release = r)));
    await sleep(1);
    const dropped = await rt.processReply("ambient remark", "autopilot");
    assert.equal(dropped.dropped, true);
    let chatDone = false;
    const chat = rt.processReply("answer to chat", "chat").then((r) => {
      chatDone = true;
      return r;
    });
    await sleep(5);
    assert.equal(chatDone, false);
    assert.deepEqual(rt.arbiter!.state().queued, [{ source: "chat", priority: 2 }]);
    release();
    await held;
    const spoken = await chat;
    assert.equal(spoken.speech, "answer to chat");
    assert.equal(spoken.dropped, undefined);
    assert.equal(rt.arbiter!.state().dropped, 1);
    assert.ok(rt.decisions.list(10).some((d) => d.actor === "arbiter"));
  });
});

test("barge-in: a voice turn cuts the line and the next brain turn hears how far she got", async () => {
  let t = 0;
  const systems: string[] = [];
  await withRuntime(
    { bargeIn: true, arbiter: { now: () => t }, brain: scriptedBrain(["*pouts* Fine, fine."], systems) },
    async (rt) => {
      const events: Record<string, unknown>[] = [];
      rt.bus.on((e) => {
        if (e.type === "barge-in") events.push(e);
      });
      const line = rt.arbiter!.speak({ source: "chat", text: "one two three four five six" }, (signal) => {
        rt.arbiter!.markPlaying();
        return new Promise<string>((resolve) => signal.addEventListener("abort", () => resolve("cut"), { once: true }));
      });
      await sleep(1);
      t = 60_000 / 155 * 2 + 10;
      rt.bus.emit("voice-turn", { speaker: "Master", text: "wait wait" });
      const outcome = await line;
      assert.equal(outcome.interrupted, true);
      assert.equal(events.length, 1);
      assert.equal(events[0].spoken, "one two");
      await rt.chat("what was that?");
      assert.match(systems[0], /\[INTERRUPTED\][\s\S]*"one two…"/);
      await rt.chat("again");
      assert.doesNotMatch(systems[1], /\[INTERRUPTED\]/);
    },
  );
});

test("batching: voice fragments inside the quiet gap become one voice-chat turn", async () => {
  await withRuntime({ batch: { voiceGapMs: 30 }, voiceChat: { minGapMs: 0 } }, async (rt) => {
    const replies: string[] = [];
    const batches: unknown[] = [];
    rt.bus.on((e) => {
      if (e.type === "voice-chat-reply") replies.push(String(e.text));
      if (e.type === "batch") batches.push(e.count);
    });
    rt.voiceChat!.start();
    rt.bus.emit("voice-turn", { speaker: "Master", text: "hey circe" });
    await sleep(10);
    rt.bus.emit("voice-turn", { speaker: "Master", text: "what's brewing" });
    await sleep(120);
    assert.deepEqual(batches, [2]);
    assert.deepEqual(replies, ["hey circe what's brewing"]);
  });
});

test("anti-repeat: a draft that repeats her last line is regenerated once; the prompt gets a nudge", async () => {
  const systems: string[] = [];
  const same = "Oh my piglets, the potion of eternal youth needs a dragon scale tonight.";
  await withRuntime(
    { antiRepeat: { openingRepeat: 2 }, brain: scriptedBrain([same, same, "*smirks* New topic: who stole my broom?", same], systems) },
    async (rt) => {
      const events: Record<string, unknown>[] = [];
      rt.bus.on((e) => {
        if (e.type === "anti-repeat") events.push(e);
      });
      const first = await rt.chat("potion?");
      assert.equal(first.answer, same);
      const second = await rt.chat("potion again?");
      assert.equal(second.answer, "*smirks* New topic: who stole my broom?");
      assert.equal(events.length, 1);
      assert.equal(events[0].action, "regenerated");
      assert.match(systems[2], /\[VARIETY CHECK FAILED\]/);
    },
  );
});

test("lipsync envelope drives the VTS mouth parameter from the played WAV and closes it after", async () => {
  const dir = mkdtempSync(join(tmpdir(), "circe-env-"));
  const file = join(dir, "line.wav");
  const rate = 16_000;
  const n = rate / 10; // 100 ms tone
  const data = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 200 * i) / rate) * 16000), i * 2);
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVEfmt ", 8, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(data.length, 40);
  writeFileSync(file, Buffer.concat([h, data]));
  const socket: VtubeSocket = { addEventListener() {}, send() {}, close() {} };
  try {
    await withRuntime(
      { lipsyncEnvelope: { param: "MouthOpen", intervalMs: 5 }, vtube: { wsFactory: () => socket } },
      async (rt) => {
        const calls: [string, number][] = [];
        rt.vtube!.setParameter = (id: string, value: number) => void calls.push([id, value]);
        (rt as unknown as { startEnvelope(f: string): void }).startEnvelope(file);
        await sleep(700);
        assert.ok(calls.length > 5);
        assert.ok(calls.every(([id]) => id === "MouthOpen"));
        assert.ok(calls.some(([, v]) => v > 0.5), "mouth opened");
        assert.equal(calls[calls.length - 1][1], 0, "mouth closed at the end");
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("streaming: speakable splits per sentence (think spans sentences) and an autopilot turn is cut after a drop", async () => {
  const sse = (text: string) =>
    new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, {
      headers: { "content-type": "text/event-stream" },
    });
  await withRuntime(
    {
      speakable: true,
      arbiter: true,
      stream: true,
      brain: {
        baseUrl: "http://brain/v1",
        model: "m",
        systemPrompt: "You are Circe.",
        fetchImpl: async () => sse("[smug] Hello chat! <think>They are lurking. Poke them.</think> It's 2^3 o'clock. Bye~"),
      },
    },
    async (rt) => {
      const speech: string[] = [];
      const expressions: string[] = [];
      rt.bus.on((e) => {
        if (e.type === "speech") speech.push(String(e.text));
        if (e.type === "expression") expressions.push(String(e.marker));
      });
      await rt.chat("hi");
      assert.deepEqual(speech, ["Hello chat!", "It's 2 cubed o'clock.", "Bye"]);
      assert.deepEqual(expressions, ["smug"]);

      // Floor held by someone else: the autopilot's streamed turn drops its first sentence and skips the rest.
      speech.length = 0;
      let release!: () => void;
      const held = rt.arbiter!.speak({ source: "chat" }, () => new Promise<void>((r) => (release = r)));
      await new Promise((r) => setTimeout(r, 1));
      await rt.chat("ambient", { source: "autopilot" });
      assert.deepEqual(speech, []);
      assert.equal(rt.arbiter!.state().dropped, 1);
      release();
      await held;
    },
  );
});
