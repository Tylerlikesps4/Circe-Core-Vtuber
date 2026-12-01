import { readFileSync } from "node:fs";

/**
 * Playback-driven lipsync (idea credit: varsian/ghost, which drives the mouth
 * from the loudness of the audio actually playing; written fresh). Instead of
 * guessing mouth timing from word counts, compute an RMS volume envelope every
 * 20 ms from the PCM handed to playback, then play it back against a monotonic
 * clock:
 *
 * - a 40 ms jitter buffer before the first frame (plus an optional output-
 *   latency offset so the mouth lines up with what the speakers emit),
 * - attack ~30 ms / release ~70 ms one-pole smoothing so the mouth snaps open
 *   but closes softly,
 * - on underrun (audio arriving slower than it plays) the last value is held
 *   for up to 220 ms before the mouth relaxes, so streamed TTS does not flap.
 *
 * Pure logic + a tiny ticker; feeding VTube Studio is the runtime's job.
 */
export interface PcmFormat {
  sampleRate: number;
  channels: number;
}

export interface WavPcm {
  format: PcmFormat;
  samples: Int16Array;
}

/** Read 16-bit PCM samples from a RIFF/WAVE buffer or file; null when unsupported. */
export function readWavPcm(input: string | Buffer): WavPcm | null {
  let data: Buffer;
  try {
    data = typeof input === "string" ? readFileSync(input) : input;
  } catch {
    return null;
  }
  if (data.length < 44 || data.toString("ascii", 0, 4) !== "RIFF" || data.toString("ascii", 8, 12) !== "WAVE") return null;
  let offset = 12;
  let format: PcmFormat | null = null;
  let bits = 0;
  let audioFormat = 0;
  while (offset + 8 <= data.length) {
    const id = data.toString("ascii", offset, offset + 4);
    const size = data.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt " && body + 16 <= data.length) {
      audioFormat = data.readUInt16LE(body);
      format = { channels: data.readUInt16LE(body + 2), sampleRate: data.readUInt32LE(body + 4) };
      bits = data.readUInt16LE(body + 14);
    } else if (id === "data") {
      // PCM (1) or WAVE_FORMAT_EXTENSIBLE (0xfffe) at 16 bits only.
      if (!format || bits !== 16 || (audioFormat !== 1 && audioFormat !== 0xfffe)) return null;
      const end = Math.min(data.length, body + size);
      const count = Math.floor((end - body) / 2);
      const samples = new Int16Array(count);
      for (let i = 0; i < count; i++) samples[i] = data.readInt16LE(body + i * 2);
      return { format, samples };
    }
    offset = body + size + (size % 2);
  }
  return null;
}

/**
 * RMS per `frameMs` window (all channels mixed), normalized to 0..1 of full
 * scale. A trailing partial frame is included when it holds at least half a
 * frame of audio.
 */
export function rmsEnvelope(samples: Int16Array, format: PcmFormat, frameMs = 20): number[] {
  const channels = Math.max(1, format.channels);
  const perFrame = Math.max(1, Math.round((format.sampleRate * frameMs) / 1000)) * channels;
  const frames: number[] = [];
  for (let start = 0; start < samples.length; start += perFrame) {
    const end = Math.min(samples.length, start + perFrame);
    if (end - start < perFrame / 2 && frames.length > 0) break;
    let sum = 0;
    for (let i = start; i < end; i++) {
      const v = samples[i] / 32768;
      sum += v * v;
    }
    frames.push(Math.sqrt(sum / Math.max(1, end - start)));
  }
  return frames;
}

export interface EnvelopeOptions {
  frameMs?: number;
  /** Jitter buffer before the first frame plays (default 40). */
  bufferMs?: number;
  /** Rise time constant (default 30). */
  attackMs?: number;
  /** Fall time constant (default 70). */
  releaseMs?: number;
  /** Hold the last value this long on underrun (default 220). */
  holdMs?: number;
  /** Extra delay to match the audio device's output latency (default 0). */
  latencyMs?: number;
  /** RMS below this reads as silence (default 0.02). */
  floor?: number;
  /** RMS → mouth gain after the floor (default 4). */
  gain?: number;
  /** Monotonic clock in ms (default performance.now). */
  now?: () => number;
}

/** Turns a stream of RMS frames into a smoothed, clock-aligned mouth value. */
export class EnvelopeFollower {
  private readonly frames: number[] = [];
  private readonly o: Required<Omit<EnvelopeOptions, "now">>;
  private readonly now: () => number;
  private startAt: number | null = null;
  private lastAt: number | null = null;
  private value = 0;
  private held = 0;
  private ended = false;
  private carry: Int16Array = new Int16Array(0);

  constructor(options: EnvelopeOptions = {}) {
    this.o = {
      frameMs: options.frameMs ?? 20,
      bufferMs: options.bufferMs ?? 40,
      attackMs: options.attackMs ?? 30,
      releaseMs: options.releaseMs ?? 70,
      holdMs: options.holdMs ?? 220,
      latencyMs: options.latencyMs ?? 0,
      floor: options.floor ?? 0.02,
      gain: options.gain ?? 4,
    };
    this.now = options.now ?? (() => performance.now());
  }

  /** Anchor frame 0 to `at` (default now): the moment its audio was handed to playback. */
  start(at = this.now()): void {
    this.startAt = at;
    this.lastAt = null;
  }

  /** Append ready-made RMS frames (one per frameMs). */
  push(frames: number[]): void {
    for (const f of frames) this.frames.push(Number.isFinite(f) ? Math.max(0, f) : 0);
  }

  /** Append raw 16-bit PCM as it is sent to playback; partial frames carry over. */
  pushPcm(chunk: Int16Array, format: PcmFormat): void {
    const merged = new Int16Array(this.carry.length + chunk.length);
    merged.set(this.carry);
    merged.set(chunk, this.carry.length);
    const perFrame = Math.max(1, Math.round((format.sampleRate * this.o.frameMs) / 1000)) * Math.max(1, format.channels);
    const whole = Math.floor(merged.length / perFrame) * perFrame;
    if (whole > 0) this.push(rmsEnvelope(merged.subarray(0, whole), format, this.o.frameMs));
    this.carry = merged.slice(whole);
  }

  /** No more audio is coming: after the last frame the mouth relaxes instead of holding. */
  end(): void {
    this.ended = true;
  }

  /** Frames received so far. */
  get length(): number {
    return this.frames.length;
  }

  /** True once all audio has played out and the mouth has settled shut. */
  get done(): boolean {
    if (!this.ended || this.startAt === null) return false;
    const t = this.playhead(this.now());
    return t >= this.frames.length * this.o.frameMs && this.value < 0.01;
  }

  /** Smoothed mouth value (0..1) at `at` (default now). Call it on every tick. */
  sample(at = this.now()): number {
    if (this.startAt === null) return 0;
    const target = this.targetAt(this.playhead(at));
    const dt = this.lastAt === null ? this.o.frameMs : Math.max(0, at - this.lastAt);
    this.lastAt = at;
    const tau = target > this.value ? this.o.attackMs : this.o.releaseMs;
    const k = tau <= 0 ? 1 : 1 - Math.exp(-dt / tau);
    this.value += (target - this.value) * k;
    if (this.value < 1e-4) this.value = 0;
    return Math.min(1, Math.max(0, this.value));
  }

  private playhead(at: number): number {
    return at - (this.startAt ?? at) - this.o.bufferMs - this.o.latencyMs;
  }

  private targetAt(t: number): number {
    if (t < 0) return 0;
    const idx = Math.floor(t / this.o.frameMs);
    if (idx < this.frames.length) {
      this.held = this.map(this.frames[idx]);
      return this.held;
    }
    if (this.ended) return 0;
    const starvedMs = t - this.frames.length * this.o.frameMs;
    return starvedMs <= this.o.holdMs ? this.held : 0;
  }

  private map(rms: number): number {
    return Math.min(1, Math.max(0, (rms - this.o.floor) * this.o.gain));
  }
}

/**
 * Tick a follower every `intervalMs` (default 20) and hand each value to
 * `emit` until the follower is done or `stop()` is called; the mouth is
 * closed (emit 0) on the way out.
 */
export function driveEnvelope(
  follower: EnvelopeFollower,
  emit: (value: number) => void,
  intervalMs = 20,
): { stop: () => void } {
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    const v = follower.sample();
    emit(v);
    if (follower.done) stop();
  }, Math.max(5, intervalMs));
  timer.unref?.();
  const stop = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    emit(0);
  };
  return { stop };
}
