import { test } from "node:test";
import assert from "node:assert/strict";
import { EnvelopeFollower, driveEnvelope, readWavPcm, rmsEnvelope } from "../envelope.js";

const RATE = 16_000;
const FMT = { sampleRate: RATE, channels: 1 };

/** Synthetic PCM: a sine at `amp` (0..1) for `ms`, then silence for `silentMs`. */
function tone(ms: number, amp: number, silentMs = 0): Int16Array {
  const n = Math.round((RATE * ms) / 1000);
  const s = Math.round((RATE * silentMs) / 1000);
  const out = new Int16Array(n + s);
  for (let i = 0; i < n; i++) out[i] = Math.round(Math.sin((2 * Math.PI * 220 * i) / RATE) * amp * 32767);
  return out;
}

function wav(samples: Int16Array, rate = RATE, channels = 1, bits = 16): Buffer {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) => data.writeInt16LE(v, i * 2));
  const h = Buffer.alloc(44);
  h.write("RIFF", 0, "ascii");
  h.writeUInt32LE(36 + data.length, 4);
  h.write("WAVE", 8, "ascii");
  h.write("fmt ", 12, "ascii");
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * 2, 28);
  h.writeUInt16LE(channels * 2, 32);
  h.writeUInt16LE(bits, 34);
  h.write("data", 36, "ascii");
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

test("rmsEnvelope gives one value per 20ms: sine RMS ≈ amp/√2, silence 0", () => {
  const frames = rmsEnvelope(tone(100, 0.5, 60), FMT, 20);
  assert.equal(frames.length, 8);
  for (const f of frames.slice(0, 5)) assert.ok(Math.abs(f - 0.5 / Math.SQRT2) < 0.01, `frame ${f}`);
  for (const f of frames.slice(5)) assert.equal(f, 0);
  const stereo = rmsEnvelope(new Int16Array(RATE * 0.04 * 2).fill(16384), { sampleRate: RATE, channels: 2 }, 20);
  assert.equal(stereo.length, 2);
  assert.ok(Math.abs(stereo[0] - 0.5) < 1e-6);
});

test("readWavPcm parses 16-bit PCM and rejects other formats", () => {
  const pcm = readWavPcm(wav(tone(40, 0.3)));
  assert.ok(pcm);
  assert.deepEqual(pcm!.format, FMT);
  assert.equal(pcm!.samples.length, 640);
  assert.equal(readWavPcm(wav(tone(10, 0.3), RATE, 1, 8)), null);
  assert.equal(readWavPcm(Buffer.from("nope")), null);
  assert.equal(readWavPcm("/definitely/missing.wav"), null);
});

test("follower waits out the 40ms buffer + latency, then attacks fast and releases slower", () => {
  let t = 0;
  const f = new EnvelopeFollower({ now: () => t, latencyMs: 20, gain: 4, floor: 0.02 });
  f.push(rmsEnvelope(tone(200, 0.5), FMT));
  f.end();
  f.start(0);
  for (t = 0; t < 60; t += 20) assert.equal(f.sample(), 0, `silent at ${t}ms`);
  t = 60; // 40ms buffer + 20ms latency: frame 0 becomes audible
  const rise1 = f.sample();
  t = 80;
  const rise2 = f.sample();
  assert.ok(rise1 > 0.4 && rise2 > rise1 && rise2 > 0.7, `attack ${rise1} ${rise2}`);
  for (t = 100; t < 240; t += 20) f.sample();
  const open = f.sample((t = 240));
  assert.ok(open > 0.95);
  // audio ends at 200ms + 60ms offset: release with the 70ms constant
  t = 280;
  const fall1 = f.sample();
  t = 300;
  const fall2 = f.sample();
  assert.ok(fall1 < open && fall2 < fall1 && fall2 > 0.2, `release ${fall1} ${fall2}`);
  for (t = 320; t <= 800; t += 20) f.sample();
  assert.equal(f.done, true);
});

test("underrun holds the last value up to 220ms, then relaxes; late PCM resumes", () => {
  let t = 0;
  const f = new EnvelopeFollower({ now: () => t, bufferMs: 0 });
  f.pushPcm(tone(30, 0.5), FMT); // 1 whole frame + carry of 10ms
  assert.equal(f.length, 1);
  f.pushPcm(tone(10, 0.5), FMT); // carry completes frame 2
  assert.equal(f.length, 2);
  f.start(0);
  for (t = 0; t < 40; t += 10) f.sample();
  const before = f.sample((t = 40)); // frames run out at 40ms
  assert.ok(before > 0.5);
  for (t = 50; t <= 250; t += 10) assert.ok(f.sample() >= before - 0.01, `held at ${t}`);
  for (t = 270; t <= 600; t += 10) f.sample();
  assert.ok(f.sample((t = 600)) < 0.05, "relaxed after the hold");
  assert.equal(f.done, false, "not done until end()");
  f.end();
  assert.equal(f.done, true);
});

test("driveEnvelope emits values and closes the mouth on stop", async () => {
  const f = new EnvelopeFollower({ bufferMs: 0 });
  f.push(rmsEnvelope(tone(60, 0.5), FMT));
  f.end();
  f.start();
  const values: number[] = [];
  const drive = driveEnvelope(f, (v) => values.push(v), 5);
  await new Promise((r) => setTimeout(r, 40));
  drive.stop();
  drive.stop();
  assert.ok(values.some((v) => v > 0.3));
  assert.equal(values[values.length - 1], 0);
  assert.equal(values.filter((v, i) => i > 0 && v === 0 && values[i - 1] === 0 && i === values.length - 1).length <= 1, true);
});
