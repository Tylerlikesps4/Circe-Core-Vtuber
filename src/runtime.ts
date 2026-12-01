import { EventBus, readEventLog } from "./bus.js";
import { parseReply, ParsedReply, AnimationCue, classifyMarker } from "./expression.js";
import { speak, audioContentType, TtsOptions, TtsResult } from "./tts.js";
import { readFileSync } from "node:fs";
import type { TtsAudio } from "./stream.js";
import { StreamContextFeed } from "./stream.js";
import { ManaPool, ManaPoolOptions, ManaSnapshot } from "./manametry.js";
import { VtubeStudioDriver, VtubeStudioOptions } from "./vtube.js";
import { TwitchChat, TwitchOptions } from "./twitch.js";
import { YoutubeChat, YoutubeOptions } from "./youtube.js";
import { BlueskyChat, BlueskyOptions } from "./bluesky.js";
import { CirceBrain, BrainOptions } from "./brain.js";
import { Autopilot, AutopilotOptions } from "./autopilot.js";
import { EpisodicMemory, MemoryOptions } from "./memory.js";
import { builtinTools, ToolRegistry } from "./tools.js";
import type { ToolCallRequest } from "./tools.js";
import { StreamingSpeech } from "./streamspeak.js";
import { VisionSampler, VisionOptions } from "./vision.js";
import { VoiceLoop, VoiceOptions } from "./voice.js";
import { VoiceChat, VoiceChatOptions, VoiceChatStatus } from "./voicechat.js";
import { Gamer, GamerOptions, gameplayPrompt } from "./gamer.js";
import { DuetOptions, DuetResult, runDuet } from "./duet.js";
import { GoalTracker, Goal, GoalStep } from "./goals.js";
import { DEFAULT_PERSONA, EvilNeuro, resolvePersona, type Persona } from "./persona.js";
import { ViewerRegistry, ViewerRegistryOptions } from "./viewers.js";
import { EmotionTracker, EmotionOptions } from "./emotion.js";
import { sessionRecap, SessionDigest, RecapResult, RECAP_TAG, evidenceRecap, EVIDENCE_TAG } from "./recap.js";
import { estimateSpeechMs, wavDurationMs } from "./lipsync.js";
import { SpeechCritic, SpeechCriticOptions, ruleCheck } from "./critic.js";
import { InvariantMonitor } from "./invariants.js";
import { DecisionLog } from "./decisions.js";
import { Shield, ShieldOptions } from "./shield.js";
import { LatencyOptions, LatencyTracker, LatencyTurn } from "./latency.js";
import {
  DEFAULT_FILLER_LINES,
  DEFAULT_STALL_LINES,
  FallbackOptions,
  LinePicker,
  RateBuffer,
  RateBufferOptions,
  speakWithFallback,
  withStall,
} from "./fallback.js";
import { addCorrection, napkinPrompt } from "./napkin.js";
import { Humanizer, HumanizerOptions } from "./humanizer.js";
import { ObsBridge, ObsOptions } from "./obs.js";
import type { ExtraRoute } from "./stream.js";
import { ArbiterOptions, SpeechArbiter, SpeechSource, spokenPrefix } from "./arbiter.js";
import { Batch, BatcherOptions, InputBatcher, bargeInNote, batchText } from "./batcher.js";
import { SpeakableOptions, SpeakableState, splitShownSpoken, stripThoughts } from "./speakable.js";
import { EnvelopeFollower, EnvelopeOptions, driveEnvelope, readWavPcm, rmsEnvelope } from "./envelope.js";
import { Manneri, ManneriOptions, repeatFeedback } from "./manneri.js";

/** Playback-driven lipsync settings (CIRCE_LIPSYNC_ENVELOPE). */
export interface LipsyncEnvelopeOptions extends Omit<EnvelopeOptions, "now"> {
  /** VTube Studio parameter to drive (default "MouthOpen"). */
  param?: string;
  /** Tick period for parameter injection, ms (default 20). */
  intervalMs?: number;
}

export interface CirceRuntimeOptions {
  tts?: TtsOptions;
  port?: number;
  host?: string;
  logFile?: string;
  maxChat?: number;
  /** Configure to bridge animation cues into VTube Studio. */
  vtube?: VtubeStudioOptions;
  /** Twitch chat ingest; messages feed the stream context as chat lines. */
  twitch?: TwitchOptions;
  /** YouTube live chat ingest; messages feed the stream context as chat lines. */
  youtube?: YoutubeOptions;
  /** Bluesky ingest: posts replying to or mentioning the handles become chat lines. */
  bluesky?: BlueskyOptions;
  /** Cyber-sorcery meter options; GPU probing is on by default. */
  mana?: ManaPoolOptions;
  /** Local LLM brain (OpenAI-compatible); enables runtime.chat() and POST /ask. */
  brain?: BrainOptions;
  /**
   * Critic agent (writer + critic multi-agent): a second brain that performs
   * the critique pass whenever reflection runs, so draft and critique can
   * use different models or endpoints.
   */
  critic?: BrainOptions;
  /** Ambient co-host loop: react to chat on her own (requires a brain). */
  autopilot?: AutopilotOptions;
  /** Long-term episodic memory; facts are recalled into every brain prompt. */
  memory?: MemoryOptions;
  /**
   * Tool use: let the brain query context/mana/memory through the strict
   * JSON envelope before answering (requires a brain).
   */
  tools?: boolean;
  /**
   * Stream replies: hand each finished sentence to TTS as the brain's tokens
   * arrive, so speech starts mid-reply (requires a brain). Session-level
   * default for `chat()`; superseded by explicit per-call flags.
   */
  stream?: boolean;
  /**
   * Vision: grab still frames from the stream (OBS virtual camera / webcam
   * via ffmpeg) and attach them to brain turns for vision-capable models.
   */
  vision?: VisionOptions;
  /**
   * Voice input: a VAD-gated mic listen loop (ffmpeg chunk capture) feeding
   * an STT bridge; spoken turns land in the stream context as the `speaker`.
   */
  voice?: VoiceOptions;
  /**
   * Voice chat mode: spoken turns (from the VAD+STT mic loop) trigger spoken
   * replies through the normal reply pipeline, with the gap/queue rules in
   * `VoiceChat`. Requires the VAD mic loop (`voice`) and a brain for useful
   * replies; without a brain the lines still queue but nothing more happens.
   */
  voiceChat?: VoiceChatOptions;
  /**
   * Talker + gamer tandem: a separate gameplay mind that observes the game
   * state, picks inputs, and leaves commentary for Circe to narrate. Dry-run
   * (observe and narrate only) unless `gamer.live` is set.
   */
  gamer?: GamerOptions;
  /**
   * Per-viewer personas: chatter keys (e.g. Twitch logins) mapped to personas
   * that override the session persona for that viewer's turns.
   */
  viewerPersonas?: Record<string, Persona>;
  /**
   * Goals for open-ended pursuit: a queue of declarative goals the brain
   * works toward inside its reactive loop (see `src/goals.ts`).
   */
  goals?: Goal[];
  /**
   * Viewer registry: chatter relationships, affinity, tiers, and notes
   * tracked across turns and sessions (persists to JSONL).
   */
  viewers?: ViewerRegistryOptions;
  /**
   * Emotion state: mood/intensity observed from replies and cues, rendered
   * into the brain prompt as an `[EMOTION]` block.
   */
  emotion?: EmotionOptions;
  /**
   * Persona to run as: a built-in id (e.g. "evil-neuro") or a Persona object.
   * Defaults to the Circe persona when unset.
   */
  persona?: Persona | string;
  /**
   * Session recaps: distill the session into a few facts and store them in
   * episodic memory. `onStop: true` writes a recap automatically on shutdown,
   * so the next stream starts with her remembering the last one.
   */
  recap?: {
    onStop?: boolean;
    maxFacts?: number;
    /**
     * Evidence-only recaps: build "last stream" memories only from logged bus
     * events, each fact tagged with the event seqs that prove it.
     */
    evidenceOnly?: boolean;
  };
  /** Speaking rate used to estimate cue positions on the speech timeline. */
  wpm?: number;
  /**
   * Speech critic: a cheap second model checks every brain reply before TTS
   * (character breaks, repeated tics, prompt leaks) under a hard timeout;
   * failed replies are regenerated once or swapped for a safe line.
   */
  speechCritic?: SpeechCriticOptions;
  /**
   * Runtime invariant assertions (emotion range, affinity range, voice-chat
   * min gap, autopilot yielding to direct replies). They only log
   * `invariant-violation` events; set false to disable. Default on.
   */
  invariants?: boolean;
  /**
   * Shield: sanitize inbound chat/Bluesky/voice turns before the brain
   * (injection phrasing, doxxing, slur hook), replies before TTS, and reject
   * off-schema tool calls. `true` uses defaults.
   */
  shield?: ShieldOptions | boolean;
  /**
   * Latency metrics: chat → brain → first sentence → audio, rolling p50/p95
   * (always measured). `autoShrink` lowers the brain's token budget while p95
   * is over `budgetMs` (default 4000).
   */
  latency?: LatencyOptions;
  /**
   * Fallback ladder: in-character filler when the brain fails (and an optional
   * stall line when it is slow), backup TTS engines then a `text-overlay`
   * caption event when speech fails. (VTS idle-on-reconnect lives in `vtube.idle`.)
   */
  fallback?: FallbackOptions;
  /** Buffer inbound Twitch/YouTube/Bluesky chat through a token bucket. */
  chatRate?: RateBufferOptions;
  /**
   * Napkin: corrections file (data/napkin.md) read into every brain prompt as a
   * bounded `[NAPKIN]` block; add via POST /napkin, the CLI, or the napkin_add tool.
   */
  napkin?: { file?: string; maxChars?: number };
  /**
   * Humanizer: deterministic rewrite before TTS that strips AI-isms ("delve",
   * "as an AI language model") and caps repeated tics. `true` uses defaults
   * (the persona's verbal tic is capped automatically).
   */
  humanizer?: HumanizerOptions | boolean;
  /**
   * OBS WebSocket v5 bridge: scene switching from cues, BRB/emergency scenes;
   * never switches while she is speaking (held until speech ends).
   */
  obs?: ObsOptions;
  /**
   * Speech arbiter: only one voice line plays at a time; autopilot / chat /
   * duet / voice / system lines ask for the floor with a per-source policy
   * (queue | drop_if_busy | interrupt) and priority. `true` uses defaults.
   */
  arbiter?: ArbiterOptions | boolean;
  /**
   * Input batching: voice turns and chat lines collect until a quiet gap
   * (300 ms voice / 1500 ms chat) or a 4 s max wait; one batch = one turn.
   */
  batch?: BatcherOptions | boolean;
  /**
   * Barge-in: a real voice turn while she is speaking cuts the line off via
   * the arbiter (created on demand) and tells the brain how far she got.
   */
  bargeIn?: boolean;
  /**
   * Shown vs spoken text: captions keep [tags], *actions*, (asides) and inner
   * thoughts; TTS gets a cleaned, speakable line. `[tags]` also drive emotion.
   */
  speakable?: SpeakableOptions | boolean;
  /** Drive the VTube Studio mouth from the RMS envelope of the WAV being played. */
  lipsyncEnvelope?: LipsyncEnvelopeOptions | boolean;
  /** Anti-repetition: [VARIETY] prompt nudge + one regeneration when a draft repeats her. */
  antiRepeat?: ManneriOptions | boolean;
}

export interface ProcessedReply {
  speech: string;
  cues: ParsedReply["cues"];
  tts: TtsResult;
  /** Caption text (only when the speakable split is on). */
  display?: string;
  /** The arbiter skipped this line (drop_if_busy while someone else spoke). */
  dropped?: boolean;
  /** The line was cut off mid-way (barge-in / interrupt). */
  interrupted?: boolean;
}

export interface ChatReply {
  answer: string;
  processed: ProcessedReply;
}

/** A two-hander request: who Circe trades lines with, and for how long. */
export interface DuetRequest extends DuetOptions {
  /** Partner persona object or built-in id (defaults to Evil Neuro at the HTTP layer). */
  partner: Persona | string;
  /** Primary speaker for this bit; defaults to the runtime's active persona. */
  primary?: Persona;
}

/**
 * Orchestrates Circe's reply pipeline: parse a reply into spoken text and
 * animation cues, speak it through the TTS bridge, and emit typed events on
 * the bus for the animation and overlay layers. Holds the stream-context
 * feed, the VTube Studio bridge, the chat adapters, the brain, and the
 * cyber-sorcery mana pool.
 */
export class CirceRuntime {
  readonly bus: EventBus;
  readonly stream: StreamContextFeed;
  readonly mana: ManaPool;
  readonly memory: EpisodicMemory;
  readonly brain: CirceBrain | null;
  readonly critic: CirceBrain | null;
  readonly tools: ToolRegistry | null;
  readonly autopilot: Autopilot | null;
  readonly vision: VisionSampler | null;
  readonly voice: VoiceLoop | null;
  readonly voiceChat: VoiceChat | null;
  readonly gamer: Gamer | null;
  readonly goals: GoalTracker;
  readonly viewers: ViewerRegistry;
  readonly vtube: VtubeStudioDriver | null;
  readonly twitch: TwitchChat | null;
  readonly youtube: YoutubeChat | null;
  readonly bluesky: BlueskyChat | null;
  readonly viewerPersonas: Record<string, Persona>;
  private readonly ttsOptions: TtsOptions;
  private readonly wpm: number;
  private readonly streamDefault: boolean;
  readonly recapOnStop: boolean;
  private readonly recapMaxFacts: number;
  private readonly recapEvidenceOnly: boolean;
  private readonly logFile: string;
  private readonly sessionStartedAt: number = Date.now();
  private readonly sessionReplies: string[] = [];
  readonly emotion: EmotionTracker;
  readonly speechCritic: SpeechCritic | null;
  readonly invariants: InvariantMonitor | null;
  /** Why she acted unprompted (autopilot, goals, ...); GET /decisions + dashboard. */
  readonly decisions: DecisionLog;
  readonly shield: Shield | null;
  readonly latency: LatencyTracker;
  readonly chatBuffer: RateBuffer<{ user: string; message: string }> | null;
  private readonly fallback: FallbackOptions | null;
  private readonly fillers: LinePicker;
  private readonly stalls: LinePicker;
  private readonly napkinFile: string | null;
  private readonly napkinMaxChars: number;
  private napkinBlock = "";
  readonly humanizer: Humanizer | null;
  readonly obs: ObsBridge | null;
  /** Speech floor (CIRCE_ARBITER / CIRCE_BARGE_IN); null when off. */
  readonly arbiter: SpeechArbiter | null;
  /** Input batcher (CIRCE_BATCH); null when off. */
  readonly batcher: InputBatcher | null;
  private readonly bargeInEnabled: boolean;
  /** Pending [INTERRUPTED] note for the next brain turn after a barge-in. */
  private bargeNote = "";
  private readonly speakableOptions: SpeakableOptions | null;
  private readonly envelopeOptions: LipsyncEnvelopeOptions | null;
  private stopEnvelope: (() => void) | null = null;
  /** Anti-repetition tracker (CIRCE_ANTI_REPEAT); null when off. */
  readonly manneri: Manneri | null;
  /** Direct replies (POST /ask, voice chat) in flight; the autopilot yields to them. */
  private directDepth = 0;
  /** Extra HTTP routes registered by optional features (shared with the stream feed). */
  private readonly routes: ExtraRoute[] = [];
  private activePersona?: Persona;

  constructor(options: CirceRuntimeOptions = {}) {
    this.logFile = options.logFile ?? "logs/circe-events.jsonl";
    this.bus = new EventBus({ logFile: this.logFile });
    this.decisions = new DecisionLog(this.bus);
    this.bargeInEnabled = options.bargeIn === true;
    this.arbiter =
      options.arbiter || this.bargeInEnabled
        ? new SpeechArbiter({
            ...(typeof options.arbiter === "object" ? options.arbiter : {}),
            onChange: (event, detail) => {
              if (typeof options.arbiter === "object") options.arbiter.onChange?.(event, detail);
              if (event === "dropped" || event === "interrupted" || event === "queued" || event === "cleared") {
                this.bus.emit("arbiter", { event, ...detail });
              }
              if (event === "dropped") {
                this.decisions.record({
                  actor: "arbiter",
                  action: `skipped a ${String(detail.source)} line`,
                  reason: `${String(detail.holder)} already had the floor`,
                });
              }
            },
          })
        : null;
    this.batcher = options.batch
      ? new InputBatcher((batch) => this.onBatch(batch), options.batch === true ? {} : options.batch)
      : null;
    this.speakableOptions = options.speakable ? (options.speakable === true ? {} : options.speakable) : null;
    this.envelopeOptions = options.lipsyncEnvelope
      ? options.lipsyncEnvelope === true
        ? {}
        : options.lipsyncEnvelope
      : null;
    this.manneri = options.antiRepeat
      ? new Manneri(options.antiRepeat === true ? {} : options.antiRepeat)
      : null;
    this.shield = options.shield ? new Shield(options.shield === true ? {} : options.shield) : null;
    this.latency = new LatencyTracker(options.latency ?? {});
    this.fallback = options.fallback ?? null;
    this.fillers = new LinePicker(options.fallback?.fillerLines?.length ? options.fallback.fillerLines : DEFAULT_FILLER_LINES);
    this.stalls = new LinePicker(options.fallback?.stallLines?.length ? options.fallback.stallLines : DEFAULT_STALL_LINES);
    this.napkinFile = options.napkin ? options.napkin.file ?? "data/napkin.md" : null;
    this.napkinMaxChars = options.napkin?.maxChars ?? 1200;
    if (this.napkinFile) this.napkinBlock = napkinPrompt(this.napkinFile, this.napkinMaxChars);
    this.chatBuffer = options.chatRate
      ? new RateBuffer((item) => this.ingest(item.user, item.message), options.chatRate, (dropped) =>
          this.bus.emit("chat-dropped", { dropped }),
        )
      : null;
    this.mana = new ManaPool(options.mana ?? {});
    this.memory = new EpisodicMemory(options.memory ?? {});
    this.streamDefault = options.stream ?? false;
    this.recapOnStop = options.recap?.onStop ?? false;
    this.recapMaxFacts = Math.max(1, options.recap?.maxFacts ?? 5);
    this.recapEvidenceOnly = options.recap?.evidenceOnly ?? false;
    this.goals = new GoalTracker(options.goals ?? []);
    this.viewers = new ViewerRegistry(options.viewers);
    this.emotion = new EmotionTracker(options.emotion ?? {});
    this.viewerPersonas = options.viewerPersonas ?? {};
    const persona: Persona =
      typeof options.persona === "string" ? resolvePersona(options.persona) : options.persona ?? DEFAULT_PERSONA;
    this.activePersona = persona;
    const humanizerOptions: HumanizerOptions | null =
      options.humanizer === true ? {} : options.humanizer ? options.humanizer : null;
    this.humanizer = humanizerOptions
      ? new Humanizer({
          ...humanizerOptions,
          tics: [
            ...(humanizerOptions.tics ?? []),
            ...(this.activePersona?.verbalTic ? [this.activePersona.verbalTic] : []),
          ],
        })
      : null;
    this.vision = options.vision ? new VisionSampler(options.vision, this.bus) : null;
    this.voice = options.voice ? new VoiceLoop(options.voice, this.bus) : null;
    this.voiceChat = options.voiceChat
      ? new VoiceChat(
          this.bus,
          async (line) => {
            await this.direct(() => this.processReply(line.text, "voice"));
          },
          { ...options.voiceChat, ...(this.batcher ? { subscribe: false } : {}) },
        )
      : null;
    this.brain = options.brain
      ? new CirceBrain({
          ...options.brain,
          ...(options.persona ? { persona: this.activePersona } : {}),
          onReflect: (info) => {
            options.brain?.onReflect?.(info);
            this.bus.emit("brain-reflect", {
              ...info,
              ...(this.critic ? { critic: true } : {}),
            });
          },
          ...(this.vision ? { getFrame: () => options.brain?.getFrame?.() ?? this.vision?.framePart() ?? null } : {}),
        })
      : null;
    this.critic = options.critic ? new CirceBrain(options.critic) : null;
    this.speechCritic = options.speechCritic && this.brain ? new SpeechCritic(options.speechCritic) : null;
    this.autopilot =
      options.autopilot && this.brain
        ? new Autopilot(this.bus, (prompt) => this.chat(prompt, { source: "autopilot" }).then(() => undefined), {
            ...options.autopilot,
            isBusy: () =>
              this.directDepth > 0 || (this.arbiter?.busy ?? false) || (options.autopilot?.isBusy?.() ?? false),
          })
        : null;
    this.ttsOptions = { ...this.activePersona?.tts, ...options.tts };
    this.wpm = options.wpm ?? 155;
    this.gamer = options.gamer
      ? new Gamer(
          {
            getState: () => this.stream.context().game,
            ...options.gamer,
            brain: options.gamer.brain ?? this.brain ?? undefined,
          },
          this.bus,
        )
      : null;
    this.stream = new StreamContextFeed(this.bus, {
      port: options.port ?? 8788,
      host: options.host ?? "127.0.0.1",
      maxChat: options.maxChat ?? 50,
      mana: this.mana,
      memory: this.memory,
      vision: this.vision ?? undefined,
      goals: this.goals,
      viewers: this.viewers,
      voiceChat: this.voiceChat ? () => this.voiceChat?.status ?? null : undefined,
      decisions: (limit) => this.decisions.list(limit),
      ...(options.shield ? { onInbound: (user: string, message: string) => this.screen("http", user, message) } : {}),
      routes: this.routes,
      onReply: (text) => this.processReply(text),
      onRecap: () => this.recap({ store: true }),
      onGoalAdvance: (reason) => this.advanceGoalStep(reason),
      onTts: (text, voice) => this.synthesizeForGateway(text, voice),
      ...(this.gamer ? { onGameStep: () => this.gamer?.tick() } : {}),
      ...(this.brain
        ? {
            onAsk: (message: string, opts?: { reflect?: boolean; tools?: boolean }) =>
              this.direct(() => this.chat(message, opts ?? {})),
            onDuet: (
              topic: string,
              opts: { partner?: string; turns?: number; opener?: "primary" | "partner" },
            ) =>
              this.duet(topic, {
                partner: opts.partner ? resolvePersona(opts.partner) : EvilNeuro,
                ...(opts.turns ? { turns: opts.turns } : {}),
                ...(opts.opener ? { opener: opts.opener } : {}),
              }),
          }
        : {}),
    });
    if (this.napkinFile) {
      this.routes.push(
        { method: "GET", path: "/napkin", handle: () => ({ status: 200, body: { ok: true, prompt: this.napkinBlock } }) },
        {
          method: "POST",
          path: "/napkin",
          handle: (body) => {
            const text = typeof body.text === "string" ? body.text : "";
            if (!text.trim()) return { status: 400, body: { ok: false, error: "text required" } };
            return { status: 200, body: { ok: true, added: this.addNapkin(text, "http") } };
          },
        },
      );
    }
    if (this.arbiter) {
      const arbiter = this.arbiter;
      this.routes.push({ method: "GET", path: "/arbiter", handle: () => ({ status: 200, body: { ok: true, ...arbiter.state() } }) });
    }
    this.routes.push({
      method: "GET",
      path: "/latency",
      handle: () => ({
        status: 200,
        body: { ok: true, ...this.latency.snapshot(), maxTokens: this.brain?.maxTokens() ?? null },
      }),
    });
    this.obs = options.obs ? new ObsBridge(this.bus, options.obs) : null;
    if (this.obs) {
      const obs = this.obs;
      const result = (outcome: string) => ({
        status: outcome === "unconfigured" ? 409 : 200,
        body: { ok: outcome !== "unconfigured", outcome, ...obs.status() },
      });
      this.routes.push(
        { method: "GET", path: "/obs", handle: () => ({ status: 200, body: { ok: true, ...obs.status() } }) },
        {
          method: "POST",
          path: "/obs/scene",
          handle: (body) =>
            typeof body.scene === "string" && body.scene.trim()
              ? result(obs.switchScene(body.scene.trim(), "manual"))
              : { status: 400, body: { ok: false, error: "scene required" } },
        },
        { method: "POST", path: "/obs/brb", handle: () => result(obs.brb()) },
        { method: "POST", path: "/obs/emergency", handle: () => result(obs.emergency()) },
        { method: "POST", path: "/obs/back", handle: () => result(obs.back()) },
      );
    }
    this.vtube = options.vtube ? new VtubeStudioDriver(this.bus, options.vtube) : null;
    this.tools =
      options.tools && this.brain
        ? new ToolRegistry(
            builtinTools({
              context: () => this.contextPrompt(),
              mana: () => this.manaPrompt(),
              recall: (query, limit) => this.memory.recall(query, limit),
              recallGraph: (query, limit) => this.memory.graphRecall(query, limit),
              related: (tag, limit) => this.memory.relatedTags(tag, limit),
              remember: (text, tags) => this.memory.remember(text, tags),
              ...(this.napkinFile ? { napkin: (text: string) => this.addNapkin(text, "tool") } : {}),
              goals: {
                status: () => this.goals.status(),
                advance: (reason) => this.advanceGoalStep(reason),
              },
              viewers: {
                profile: (user) => this.viewers.get(user),
                note: (user, note) => {
                  const p = this.viewers.addNote(user, note);
                  this.bus.emit("viewer-update", { user: p.user, profile: p, note });
                  return p;
                },
                affinity: (user, delta, reason) => {
                  const p = this.viewers.adjustAffinity(user, delta, reason);
                  this.bus.emit("viewer-update", { user: p.user, profile: p, delta, reason });
                  return p;
                },
              },
            }),
          )
        : null;
    this.invariants =
      options.invariants === false
        ? null
        : new InvariantMonitor(this.bus, {
            emotion: () => this.emotion.get(),
            ...(this.voiceChat ? { voiceGapMs: this.voiceChat.minGapMs } : {}),
            directBusy: () => this.directDepth > 0,
          });
    this.twitch = options.twitch ? new TwitchChat(this.bus, options.twitch) : null;
    this.youtube = options.youtube ? new YoutubeChat(this.bus, options.youtube) : null;
    this.bluesky = options.bluesky ? new BlueskyChat(this.bus, options.bluesky) : null;
    this.bus.on((event) => {
      if (event.type === "expression" && this.vtube) {
        this.vtube.handleCue(event as unknown as AnimationCue);
      } else if (event.type === "twitch-message" && this.twitch) {
        const user = typeof event.user === "string" ? event.user : "anon";
        const message = this.screen("twitch", user, typeof event.message === "string" ? event.message : "");
        if (message === null) return;
        if (this.chatBuffer) this.chatBuffer.push({ user, message });
        else this.ingest(user, message);
      } else if (event.type === "youtube-message" && this.youtube) {
        const user = typeof event.user === "string" ? event.user : "anon";
        const message = this.screen("youtube", user, typeof event.message === "string" ? event.message : "");
        if (message === null) return;
        if (this.chatBuffer) this.chatBuffer.push({ user, message });
        else this.ingest(user, message);
      } else if (event.type === "bluesky-message" && this.bluesky) {
        const user = typeof event.user === "string" ? event.user : "anon";
        const message = this.screen("bluesky", user, typeof event.message === "string" ? event.message : "");
        if (message === null) return;
        if (this.chatBuffer) this.chatBuffer.push({ user, message });
        else this.ingest(user, message);
      } else if (event.type === "voice-turn") {
        const user = typeof event.speaker === "string" ? event.speaker : "Master";
        const message = this.screen("voice", user, typeof event.text === "string" ? event.text : "") ?? "";
        if (message) {
          this.bargeIn(user);
          this.stream.pushChat(user, message);
          this.autopilot?.note(user, message);
          // VoiceChat subscribes to voice-turn itself; enqueuing here too
          // answered every spoken turn twice. With batching on it does not
          // subscribe and gets one combined turn per batch instead.
          if (this.batcher && this.voiceChat) this.batcher.push("voice", user, message);
        }
      } else if (event.type === "chat") {
        const user = typeof event.user === "string" ? event.user : "anon";
        const message = typeof event.message === "string" ? event.message : "";
        const profile = this.viewers.recordMessage(user, message);
        this.bus.emit("viewer-update", { user: profile.user, profile });
        const change = this.goals.evaluate({
          chat: this.stream.context().chat,
          now: Date.now(),
        });
        if (change.completed) {
          this.bus.emit("goal-done", { id: change.completed.id, description: change.completed.description });
        }
        if (change.stepAdvanced) {
          this.bus.emit("goal-step", {
            id: this.goals.active()?.id,
            index: change.stepAdvanced.index,
            totalSteps: change.stepAdvanced.totalSteps,
            step: change.stepAdvanced.step,
            reason: change.stepAdvanced.reason,
          });
        }
        if (change.activated) {
          this.bus.emit("goal-active", {
            id: change.activated.id,
            description: change.activated.description,
            steps: this.goals.activeSteps(),
          });
        }
      }
    });
  }

  /**
   * Inbound shield gate: the sanitized message, or null when it must be
   * dropped. Pass-through when the shield is off.
   */
  screen(source: string, user: string, message: string): string | null {
    if (!this.shield) return message;
    const result = this.shield.inbound(message);
    if (result.flags.length > 0) {
      this.bus.emit("shield", { direction: "in", source, user, flags: result.flags, blocked: result.blocked });
    }
    return result.blocked ? null : result.text;
  }

  /** Land one inbound chat line: context, autopilot, and viewer registry. */
  private ingest(user: string, message: string): void {
    if (message) this.stream.pushChat(user, message);
    if (this.batcher && this.autopilot && message) this.batcher.push("chat", user, message);
    else this.autopilot?.note(user, message);
    const profile = this.viewers.recordMessage(user, message);
    this.bus.emit("viewer-update", { user: profile.user, profile });
  }

  /** TTS with the fallback ladder (backup engines, then a caption overlay). */
  private async say(text: string, extra: Record<string, unknown> = {}, signal?: AbortSignal): Promise<TtsResult> {
    const hooked = (base: TtsOptions): TtsOptions =>
      this.arbiter || this.envelopeOptions
        ? {
            ...base,
            ...(signal ? { signal } : {}),
            onPlayStart: (file: string) => {
              this.arbiter?.markPlaying();
              this.startEnvelope(file, signal);
            },
          }
        : base;
    try {
      if (!this.fallback) return await speak(text, hooked(this.ttsOptions));
      return await this.sayLadder(text, extra, hooked);
    } finally {
      this.stopEnvelope?.();
    }
  }

  private async sayLadder(
    text: string,
    extra: Record<string, unknown>,
    hooked: (base: TtsOptions) => TtsOptions,
  ): Promise<TtsResult> {
    const fallback = this.fallback!;
    const ladder = await speakWithFallback(text, hooked(this.ttsOptions), (fallback.ttsBackups ?? []).map(hooked));
    if (ladder.rung !== 0) {
      this.bus.emit("fallback", { stage: "tts", rung: ladder.rung, failures: ladder.failures, ...extra });
    }
    if (ladder.overlay) {
      this.bus.emit("text-overlay", { text, reason: "tts failed", ...extra });
      this.decisions.record({
        actor: "fallback",
        action: "showed the line as a caption",
        reason: `every TTS engine failed (${ladder.failures.map((f) => f.backend).join(", ")})`,
      });
    }
    return ladder.result;
  }

  /** Brain failed: speak an in-character filler line instead of going silent. */
  private async speakFiller(error: unknown): Promise<ChatReply> {
    const line = this.fillers.next();
    const message = error instanceof Error ? error.message : String(error);
    this.bus.emit("fallback", { stage: "llm", error: message });
    this.decisions.record({ actor: "fallback", action: "spoke a filler line", reason: `the brain failed: ${message}` });
    const processed = await this.processReply(line, "system");
    return { answer: line, processed };
  }

  /** Add a napkin correction and refresh the cached prompt block. */
  addNapkin(text: string, source = "manual"): { date: string; text: string } | null {
    if (!this.napkinFile) return null;
    const entry = addCorrection(this.napkinFile, text);
    if (entry) {
      this.napkinBlock = napkinPrompt(this.napkinFile, this.napkinMaxChars);
      this.bus.emit("napkin", { text: entry.text, source });
    }
    return entry;
  }

  /** Outbound gate for anything about to be spoken: shield, then humanizer. */
  private screenOut(text: string): string {
    let out = text;
    if (this.shield) {
      const result = this.shield.outbound(out);
      if (result.flags.length > 0) this.bus.emit("shield", { direction: "out", flags: result.flags });
      out = result.text;
    }
    if (this.humanizer && out) {
      const result = this.humanizer.apply(out);
      if (result.fired.length > 0) this.bus.emit("humanizer", { fired: result.fired });
      out = result.text;
    }
    return out;
  }

  /** Run a direct (user-initiated) reply; the autopilot yields while any is in flight. */
  async direct<T>(fn: () => Promise<T>): Promise<T> {
    this.directDepth++;
    try {
      return await fn();
    } finally {
      this.directDepth--;
    }
  }

  private ttsGatewayQueue: Promise<unknown> = Promise.resolve();

  /**
   * POST /tts: synthesize `text` with the configured backend into a file
   * (never played on the host) and return its bytes. Requests are serialized
   * so concurrent calls never clobber the shared output file.
   */
  synthesizeForGateway(text: string, voice?: string): Promise<TtsAudio> {
    const run = async (): Promise<TtsAudio> => {
      const backend = this.ttsOptions.backend ?? "none";
      if (backend === "none" || backend === "http") {
        return { error: `tts backend "${backend}" cannot return audio; set CIRCE_TTS=edge-tts|piper|espeak`, status: 501 };
      }
      const result = await speak(text, {
        ...this.ttsOptions,
        ...(voice ? { voice } : {}),
        fileOnly: true,
        fileBase: "circe-gateway",
        outDir: this.ttsOptions.outDir ?? "media",
      });
      if (!result.ok || !result.file) return { error: result.detail ?? "synthesis failed", status: 502 };
      try {
        return { audio: readFileSync(result.file), contentType: audioContentType(result.file) };
      } catch (err) {
        return { error: (err as Error).message, status: 502 };
      }
    };
    const next = this.ttsGatewayQueue.then(run, run);
    this.ttsGatewayQueue = next.catch(() => undefined);
    return next;
  }

  /**
   * Speak one reply: outbound gate (shield, humanizer), cues, TTS, events.
   * `source` tags the line for the speech arbiter (when on); a dropped line
   * emits nothing and returns `dropped: true`.
   */
  async processReply(reply: string, source: SpeechSource = "chat"): Promise<ProcessedReply> {
    reply = this.screenOut(reply);
    let parsed: ParsedReply;
    let display: string | undefined;
    if (this.speakableOptions) {
      const split = splitShownSpoken(reply, this.speakableOptions);
      // Cues still come from the *markers* (thoughts excluded); [tags] become cues too.
      const cueText = stripThoughts(reply).text.replace(/\[[^\]]*\]/g, " ");
      const cues = parseReply(cueText, { wpm: this.wpm }).cues;
      parsed = { speech: split.spoken, cues: [...this.tagCues(split.tags), ...cues] };
      display = split.display;
    } else {
      parsed = parseReply(reply, { wpm: this.wpm });
    }
    const deliver = async (signal?: AbortSignal): Promise<ProcessedReply> => {
      const estimated = estimateSpeechMs(parsed.speech, this.wpm);
      if (parsed.speech) {
        this.sessionReplies.push(parsed.speech);
        if (this.sessionReplies.length > 100) this.sessionReplies.shift();
        this.manneri?.record(parsed.speech);
      }
      for (const cue of parsed.cues) {
        this.emotion.observe(cue);
        const delay = cue.atMs ?? 0;
        if (delay <= 0) {
          this.bus.emit("expression", { ...cue });
        } else {
          const timer = setTimeout(() => {
            if (!signal?.aborted) this.bus.emit("expression", { ...cue });
          }, delay);
          timer.unref?.();
        }
      }
      if (display !== undefined) this.bus.emit("caption", { display, spoken: parsed.speech, source });
      this.bus.emit("speech", {
        text: parsed.speech,
        estimatedMs: estimated,
        ...(display !== undefined ? { display } : {}),
      });
      this.bus.emit("lip-start", { text: parsed.speech, estimatedMs: estimated });
      const tts = await this.say(parsed.speech, {}, signal);
      const measured = tts.file?.toLowerCase().endsWith(".wav") ? wavDurationMs(tts.file) : null;
      const interrupted = signal?.aborted ?? false;
      this.bus.emit("lip-end", {
        text: parsed.speech,
        durationMs: measured ?? estimated,
        measured: measured !== null,
        ...(interrupted ? { interrupted: true } : {}),
      });
      this.bus.emit("tts", { ...tts });
      return {
        speech: parsed.speech,
        cues: parsed.cues,
        tts,
        ...(display !== undefined ? { display } : {}),
        ...(interrupted ? { interrupted: true } : {}),
      };
    };
    if (!this.arbiter) return deliver();
    const outcome = await this.arbiter.speak({ source, text: parsed.speech }, deliver);
    if (outcome.granted && outcome.result) return outcome.result;
    return {
      speech: parsed.speech,
      cues: [],
      tts: { ok: true, backend: this.ttsOptions.backend ?? "none", text: "", detail: `dropped: floor ${outcome.reason ?? "busy"}` },
      ...(display !== undefined ? { display } : {}),
      dropped: true,
    };
  }

  /** `[happy]`-style tags as animation cues, so the emotion tracker still sees them. */
  private tagCues(tags: string[]): AnimationCue[] {
    return tags.map((tag) => ({ ...classifyMarker(tag.replace(/^emotion:\s*/, "")), atMs: 0 }));
  }

  /** Feed a closed input batch onward as one turn. */
  private onBatch(batch: Batch): void {
    this.bus.emit("batch", { source: batch.source, count: batch.items.length, closedBy: batch.closedBy, waitedMs: batch.closedAt - batch.openedAt });
    if (batch.source === "voice") {
      const turn = batchText(batch);
      this.voiceChat?.onTurn(turn.user, turn.text);
    } else {
      // The autopilot sees the whole burst at once, so it answers it in one turn.
      for (const item of batch.items) this.autopilot?.note(item.user, item.text);
    }
  }

  /** Real voice input while she is speaking: cut the line and remember how far she got. */
  private bargeIn(user: string): void {
    if (!this.bargeInEnabled || !this.arbiter?.busy) return;
    const info = this.arbiter.interrupt("barge-in");
    if (!info) return;
    const spoken = spokenPrefix(info.text, info.playedMs, this.wpm);
    this.bargeNote = bargeInNote(spoken, info.text);
    this.bus.emit("barge-in", { user, source: info.source, playedMs: Math.round(info.playedMs), spoken, text: info.text });
    this.decisions.record({
      actor: "arbiter",
      action: "stopped talking mid-line",
      reason: `${user} spoke over her ${Math.round(info.playedMs)}ms into a ${info.source} line`,
    });
  }

  /** The pending barge-in note for the next brain turn (consumed once). */
  private takeBargeNote(): string {
    const note = this.bargeNote;
    this.bargeNote = "";
    return note;
  }

  /** Start driving the VTS mouth from the RMS envelope of the WAV about to play. */
  private startEnvelope(file: string, signal?: AbortSignal): void {
    if (!this.envelopeOptions || !this.vtube) return;
    this.stopEnvelope?.();
    const pcm = file.toLowerCase().endsWith(".wav") ? readWavPcm(file) : null;
    if (!pcm) {
      this.bus.emit("lipsync-envelope", { skipped: "not a 16-bit PCM wav", file });
      return;
    }
    const { param, intervalMs, ...envelope } = this.envelopeOptions;
    const follower = new EnvelopeFollower(envelope);
    follower.push(rmsEnvelope(pcm.samples, pcm.format, envelope.frameMs ?? 20));
    follower.end();
    follower.start();
    const vtube = this.vtube;
    const drive = driveEnvelope(follower, (v) => vtube.setParameter(param ?? "MouthOpen", v), intervalMs ?? 20);
    const stop = () => {
      drive.stop();
      if (this.stopEnvelope === stop) this.stopEnvelope = null;
    };
    this.stopEnvelope = stop;
    signal?.addEventListener("abort", stop, { once: true });
  }

  /** Anti-repetition gate: one regeneration when the draft repeats her recent lines. */
  private async varietyGate(answer: string, userMessage: string, context: string, persona?: Persona): Promise<string> {
    if (!this.manneri || !this.brain) return answer;
    const report = this.manneri.check(parseReply(answer).speech);
    if (!report.repeated) return answer;
    try {
      const retry = await this.brain.redraft(userMessage, context, repeatFeedback(report), persona);
      const again = this.manneri.check(parseReply(retry).speech);
      this.bus.emit("anti-repeat", { action: "regenerated", reasons: report.reasons, retryRepeated: again.repeated });
      return retry.trim() ? retry : answer;
    } catch (err) {
      this.bus.emit("anti-repeat", { action: "flagged", reasons: report.reasons, error: (err as Error).message });
      return answer;
    }
  }

  /**
   * Think, then speak: send the message to the brain with the live stream
   * context and cyber-sorcery snapshot, and run the answer through the reply
   * pipeline (cues, TTS, events).
   *
   * - `{ reflect: true }` forces the two-pass draft → critique → final pass.
   * - `{ tools: true }` lets the brain query context/mana/memory through the
   *   JSON tool envelope first (requires the runtime tools option).
   * - `{ stream: true }` streams tokens into TTS so speech starts mid-reply.
   *
   * Streaming cannot be combined with an explicit reflect or tools request;
   * otherwise explicit per-call flags win over session defaults.
   */
  async chat(
    userMessage: string,
    opts: { reflect?: boolean; tools?: boolean; stream?: boolean; persona?: Persona; source?: SpeechSource } = {},
    user?: string,
  ): Promise<ChatReply> {
    if (!this.brain) throw new Error("brain not configured");
    if (opts.stream && (opts.reflect || opts.tools)) {
      throw new Error("stream cannot be combined with reflect or tools");
    }
    // Explicit per-call flags win over session defaults; a session stream
    // default yields to an explicit reflect/tools request. The optional
    // caller `user` key selects a per-viewer persona for this turn.
    const wantStream =
      opts.stream === undefined
        ? this.streamDefault && opts.reflect !== true && opts.tools !== true
        : opts.stream;
    const receivedAt = Date.now();
    const viewer = user ? this.viewers.get(user) : null;
    const persona =
      opts.persona ??
      (viewer?.personaId ? resolvePersona(viewer.personaId) : undefined) ??
      (user ? this.viewerPersonas[user] : undefined);
    const source = opts.source ?? "chat";
    if (wantStream) return this.chatStream(userMessage, persona, user, receivedAt, source);
    const turn = this.latency.begin(false, receivedAt);

    const context = [
      this.contextPrompt(),
      await this.manaPrompt(),
      this.emotion.toPrompt(),
      this.napkinBlock,
      this.goalPrompt(),
      user ? this.viewers.renderPrompt(user) : "",
      this.memory.renderGraph(userMessage),
      this.manneri?.nudge() ?? "",
      this.bargeNote ? this.takeBargeNote() : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    let answer: string;
    turn.mark("brain");
    if (opts.tools && !this.tools) throw new Error("tools not enabled");
    const brain = this.brain;
    const think = async (): Promise<string> => {
      if (opts.tools && this.tools) {
        return brain.askWithTools(userMessage, context, {
          tools: this.tools,
          persona,
          ...(this.shield ? { guard: (call: ToolCallRequest) => this.shield!.toolCall(call) } : {}),
          onTool: (call, outcome) => {
            this.bus.emit("tool-call", { tool: call.tool, args: call.args });
            if (outcome.ok) {
              this.bus.emit("tool-result", { tool: call.tool, result: outcome.result });
            } else {
              this.bus.emit("tool-error", { tool: call.tool, error: outcome.error });
            }
          },
        });
      }
      return brain.reply(userMessage, context, {
        reflect: opts.reflect,
        persona,
        ...(this.critic ? { critic: (messages) => this.critic!.execute(messages) } : {}),
      });
    };
    if (this.fallback) {
      try {
        const { value, stalled } = await withStall(think(), this.fallback.stallMs, () =>
          this.processReply(this.stalls.next(), "system"),
        );
        if (stalled) await stalled;
        answer = value;
      } catch (err) {
        return this.speakFiller(err);
      }
    } else {
      answer = await think();
    }
    if (this.speechCritic) answer = await this.gateReply(answer, userMessage, context, persona);
    if (this.manneri) answer = await this.varietyGate(answer, userMessage, context, persona);
    turn.mark("firstSentence");
    const processed = await this.processReply(answer, source);
    turn.mark("audio");
    this.finishTurn(turn);
    const turnResult = this.goals.recordTurn();
    if (turnResult.autoAdvanced) {
      this.bus.emit("goal-step", {
        id: this.goals.active()?.id,
        index: turnResult.index,
        totalSteps: turnResult.totalSteps,
        step: turnResult.step,
        reason: turnResult.reason,
      });
    }
    return { answer, processed };
  }

  /** Close a timed turn: emit `latency`, and apply the token budget when enabled. */
  private finishTurn(turn: LatencyTurn): void {
    const sample = turn.end();
    const snapshot = this.latency.snapshot();
    this.bus.emit("latency", { ...sample, p50: snapshot.total.p50, p95: snapshot.total.p95, budgetMs: snapshot.budgetMs });
    if (!this.brain) return;
    const current = this.brain.maxTokens();
    const next = this.latency.adjust(current, this.brain.baseMaxTokens());
    if (next === null) return;
    this.brain.setMaxTokens(next);
    this.decisions.record({
      actor: "latency",
      action: `${next < current ? "shrank" : "restored"} token budget ${current} → ${next}`,
      reason:
        next < current
          ? `p95 ${snapshot.total.p95}ms is over the ${snapshot.budgetMs}ms budget`
          : `p95 ${snapshot.total.p95}ms is well under the ${snapshot.budgetMs}ms budget`,
    });
  }

  /** Run a finished brain reply past the speech critic (regenerate once, or a safe line). */
  private async gateReply(answer: string, userMessage: string, context: string, persona?: Persona): Promise<string> {
    if (!this.speechCritic || !this.brain) return answer;
    const brain = this.brain;
    const review = await this.speechCritic.review(
      answer,
      { systemPrompt: brain.effectiveSystemPrompt(persona), recent: this.sessionReplies.slice(-5) },
      (feedback) => brain.redraft(userMessage, context, feedback, persona),
    );
    this.bus.emit("speech-critic", {
      action: review.action,
      pass: review.verdict.pass,
      reasons: review.verdict.reasons,
      source: review.verdict.source,
      ms: review.ms,
      ...(review.retry ? { retryPass: review.retry.pass } : {}),
    });
    return review.text;
  }

  /**
   * Streaming reply pipeline: brain tokens flow through an incremental
   * sentence splitter that speaks each finished sentence as it completes,
   * fires animation cues the moment their markers close, and emits
   * `stream-start` / per-sentence `speech` / `stream-end` events.
   */
  async chatStream(
    userMessage: string,
    persona?: Persona,
    user?: string,
    receivedAt = Date.now(),
    source: SpeechSource = "chat",
  ): Promise<ChatReply> {
    if (!this.brain) throw new Error("brain not configured");
    const turn = this.latency.begin(true, receivedAt);
    const context = [
      this.contextPrompt(),
      await this.manaPrompt(),
      this.emotion.toPrompt(),
      this.napkinBlock,
      this.goalPrompt(),
      user ? this.viewers.renderPrompt(user) : "",
      this.memory.renderGraph(userMessage),
      this.manneri?.nudge() ?? "",
      this.bargeNote ? this.takeBargeNote() : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    this.bus.emit("stream-start", {});
    turn.mark("brain");
    const backendName = this.ttsOptions.backend ?? "none";
    const thinkState: SpeakableState = { inThink: false };
    // Once one sentence of this turn is dropped or cut off, the rest is skipped.
    let cut = false;
    const speaker = new StreamingSpeech({
      speak: async (raw) => {
        if (cut) return { ok: true, backend: backendName, text: "", detail: "skipped: turn was cut off" };
        let sentence = this.screenOut(raw);
        let display: string | undefined;
        if (this.speakableOptions && sentence) {
          const split = splitShownSpoken(sentence, this.speakableOptions, thinkState);
          for (const cue of this.tagCues(split.tags)) {
            this.emotion.observe(cue);
            this.bus.emit("expression", { ...cue });
          }
          display = split.display;
          if (display) this.bus.emit("caption", { display, spoken: split.spoken, source, streaming: true });
          sentence = split.spoken;
          if (!sentence) return { ok: true, backend: backendName, text: "", detail: "display only" };
        }
        if (!sentence) {
          return { ok: true, backend: this.ttsOptions.backend ?? "none", text: "", detail: "removed by shield" };
        }
        if (this.speechCritic && this.brain) {
          // Streaming cannot wait for a model round-trip per sentence: rules only.
          const verdict = ruleCheck(sentence, {
            systemPrompt: this.brain.effectiveSystemPrompt(persona),
            recent: this.sessionReplies.slice(-5),
          });
          if (!verdict.pass) {
            this.bus.emit("speech-critic", { action: "skipped", pass: false, reasons: verdict.reasons, source: "rules", streaming: true });
            return { ok: true, backend: this.ttsOptions.backend ?? "none", text: "", detail: "skipped by speech critic" };
          }
        }
        const line = sentence;
        const deliver = async (signal?: AbortSignal): Promise<TtsResult> => {
          turn.mark("firstSentence");
          const estimated = estimateSpeechMs(line, this.wpm);
          this.bus.emit("speech", {
            text: line,
            estimatedMs: estimated,
            streaming: true,
            ...(display !== undefined ? { display } : {}),
          });
          this.bus.emit("lip-start", { text: line, estimatedMs: estimated, streaming: true });
          const tts = await this.say(line, { streaming: true }, signal);
          const measured = tts.file?.toLowerCase().endsWith(".wav") ? wavDurationMs(tts.file) : null;
          this.bus.emit("lip-end", {
            text: line,
            durationMs: measured ?? estimated,
            measured: measured !== null,
            streaming: true,
            ...(signal?.aborted ? { interrupted: true } : {}),
          });
          this.bus.emit("tts", { ...tts, streaming: true });
          turn.mark("audio");
          return tts;
        };
        if (!this.arbiter) return deliver();
        const outcome = await this.arbiter.speak({ source, text: line }, deliver);
        if (!outcome.granted || outcome.interrupted) cut = true;
        return outcome.result ?? { ok: true, backend: backendName, text: "", detail: `dropped: floor ${outcome.reason ?? "busy"}` };
      },
      onCue: (cue) => this.bus.emit("expression", { ...cue }),
    });

    let answer: string;
    try {
      answer = await this.brain.streamReply(userMessage, context, {
        onChunk: (chunk) => speaker.feed(chunk),
        persona,
      });
    } catch (err) {
      if (!this.fallback) throw err;
      await speaker.flush();
      this.bus.emit("stream-end", { text: speaker.speechText(), error: (err as Error).message });
      return this.speakFiller(err);
    }
    await speaker.flush();
    if (speaker.speechText()) this.manneri?.record(speaker.speechText());
    this.finishTurn(turn);
    this.bus.emit("stream-end", { text: answer });
    const turnResult = this.goals.recordTurn();
    if (turnResult.autoAdvanced) {
      this.bus.emit("goal-step", {
        id: this.goals.active()?.id,
        index: turnResult.index,
        totalSteps: turnResult.totalSteps,
        step: turnResult.step,
        reason: turnResult.reason,
      });
    }

    return {
      answer,
      processed: {
        speech: speaker.speechText() || answer,
        cues: speaker.cues(),
        tts:
          speaker.tts() ?? {
            ok: true,
            backend: this.ttsOptions.backend ?? "none",
            text: answer,
            detail: "streamed (no sentences spoken)",
          },
      },
    };
  }

  /** Store an episodic memory fact (also exposed over POST /remember). */
  remember(text: string, tags: string[] = []): ReturnType<EpisodicMemory["remember"]> {
    return this.memory.remember(text, tags);
  }

  /**
   * Explicitly advance the active goal to the next sub-step in its multi-turn plan.
   * Emits a `goal-step` event if advancement succeeded.
   */
  advanceGoalStep(reason?: string): {
    advanced: boolean;
    index: number;
    totalSteps: number;
    step?: GoalStep;
    reason?: string;
  } {
    const adv = this.goals.advanceStep(reason);
    if (adv.advanced) {
      this.bus.emit("goal-step", {
        id: this.goals.active()?.id,
        index: adv.index,
        totalSteps: adv.totalSteps,
        step: adv.step,
        reason: adv.reason,
      });
    }
    return {
      advanced: adv.advanced,
      index: adv.index,
      totalSteps: adv.totalSteps,
      step: adv.step,
      reason: adv.reason,
    };
  }

  /**
   * Render the active goal (if any) as an in-character pursuit block for
   * Circe's prompt; empty when no goal is active.
   */
  goalPrompt(): string {
    return this.goals.prompt();
  }

  /** The persona currently driving the runtime (defaults to the Circe persona). */
  persona(): Persona | undefined {
    return this.activePersona;
  }

  /**
   * Swap the persona mid-flight (e.g. Circe → Evil Neuro); the brain and TTS
   * chain follow so subsequent replies come from the new identity.
   */
  setPersona(persona: Persona): void {
    this.activePersona = persona;
    this.brain?.setPersona(persona);
  }

  /**
   * Render the current stream context as a short block to prepend to Circe's
   * system prompt so she is aware of the live scene.
   */
  contextPrompt(limit = 5): string {
    const ctx = this.stream.context();
    const lines: string[] = ["[STREAM CONTEXT]"];
    const recent = ctx.chat.slice(-limit);
    if (recent.length === 0) {
      lines.push("Chat: (no messages yet)");
    } else {
      lines.push(`Chat (last ${recent.length}):`);
      for (const m of recent) lines.push(`- ${m.user}: ${m.message}`);
    }
    if (ctx.game) {
      const { ts: _ts, ...state } = ctx.game;
      if (Object.keys(state).length > 0) lines.push(`Game: ${JSON.stringify(state)}`);
    }
    const gameplay = this.gamer ? gameplayPrompt(this.gamer) : "";
    if (gameplay) lines.push(gameplay);
    return lines.join("\n");
  }

  /**
   * Render the live cyber-sorcery snapshot (memory pool, spell lattice, mana
   * reserves) as an in-character block for Circe's prompt.
   */
  async manaPrompt(): Promise<string> {
    return this.mana.render(await this.mana.snapshot());
  }

  /**
   * Two-hander mode: Circe and another persona (Evil Neuro by default) trade
   * lines on one topic. Each line is spoken through the normal reply pipeline,
   * and the completions use `brain.execute()` so the talker's rolling history
   * stays clean. Exposed over `POST /duet`.
   */
  async duet(topic: string, options: DuetRequest): Promise<DuetResult> {
    if (!this.brain) throw new Error("duet requires the brain (set brain options)");
    const { partner: partnerInput, primary: primaryInput, ...rest } = options;
    const primary = primaryInput ?? this.activePersona ?? DEFAULT_PERSONA;
    const partner = typeof partnerInput === "string" ? resolvePersona(partnerInput) : partnerInput;
    return runDuet(this.brain, { primary, partner }, topic, {
      ...rest,
      onLine: async (line) => {
        this.bus.emit("duet-turn", { ...line });
        await options.onLine?.(line);
        await this.processReply(line.text, "duet");
      },
    });
  }

  /**
   * Distill the session into a few self-contained facts (brain-assisted when
   * available, deterministic stats otherwise) and, unless `store: false`,
   * fold them into episodic memory tagged "recap" so the next stream recalls
   * them. Also exposed over `POST /recap`.
   */
  async recap(opts: { store?: boolean } = {}): Promise<RecapResult> {
    if (this.recapEvidenceOnly) return this.evidenceRecap(opts);
    const digest: SessionDigest = {
      chat: this.stream.context().chat,
      replies: [...this.sessionReplies],
      goalsDone: this.goals.status().done,
      startedAt: this.sessionStartedAt,
      endedAt: Date.now(),
    };
    const result = await sessionRecap(this.brain, digest, this.recapMaxFacts);
    if (opts.store !== false) {
      for (const fact of result.facts) this.memory.remember(fact, [RECAP_TAG]);
      this.bus.emit("recap", {
        facts: result.facts,
        summary: result.summary,
        source: result.source,
      });
    }
    return result;
  }

  /** Evidence-only recap over this session's logged bus events. */
  private async evidenceRecap(opts: { store?: boolean }): Promise<RecapResult> {
    // The JSONL log holds the whole session; the in-memory history is capped.
    const logged = readEventLog(this.logFile).filter((e) => e.ts >= this.sessionStartedAt);
    const memory = this.bus.snapshot().filter((e) => e.ts >= this.sessionStartedAt);
    const events = logged.length >= memory.length ? logged : memory;
    const result = await evidenceRecap(this.brain, events, this.recapMaxFacts);
    if (opts.store !== false) {
      for (const fact of result.facts) this.memory.remember(fact, [RECAP_TAG, EVIDENCE_TAG]);
      this.bus.emit("recap", {
        facts: result.facts,
        summary: result.summary,
        source: result.source,
        evidence: result.evidence,
      });
    }
    return result;
  }

  async start(): Promise<void> {
    await this.stream.start();
    const change = this.goals.evaluate({ chat: this.stream.context().chat, now: Date.now() });
    if (change.activated) {
      this.bus.emit("goal-active", {
        id: change.activated.id,
        description: change.activated.description,
        steps: this.goals.activeSteps(),
      });
    }
    this.vision?.start();
    this.voice?.start();
    this.voiceChat?.start();
    this.gamer?.start();
    this.vtube?.start();
    this.obs?.start();
    this.twitch?.start();
    this.youtube?.start();
    this.bluesky?.start();
    this.autopilot?.start();
  }

  async stop(): Promise<void> {
    if (this.recapOnStop) {
      try {
        await this.recap({ store: true });
      } catch {
        // a failed recap must never block shutdown
      }
    }
    this.autopilot?.stop();
    this.batcher?.stop();
    this.arbiter?.clear();
    this.stopEnvelope?.();
    this.chatBuffer?.stop();
    this.youtube?.stop();
    this.twitch?.stop();
    this.bluesky?.stop();
    this.vtube?.stop();
    this.obs?.stop();
    this.gamer?.stop();
    this.voice?.stop();
    this.voiceChat?.stop();
    this.vision?.stop();
    await this.stream.stop();
  }

  /** Type-only helper so consumers can reach the snapshot shape via runtime. */
  snapshot(): Promise<ManaSnapshot> {
    return this.mana.snapshot();
  }
}
