export { CirceBrain } from "./brain.js";
export type {
  AskToolsOptions,
  BrainOptions,
  BrainTurn,
  LlmContentPart,
  LlmMessage,
  ReflectInfo,
  ReplyOptions,
  StreamReplyOptions,
} from "./brain.js";
export { DEFAULT_PERSONA, DEFAULT_PERSONA_ID, EvilNeuro, getPersona, listPersonaIds, resolvePersona } from "./persona.js";
export type { Persona } from "./persona.js";

export { builtinTools, parseToolCall, ToolRegistry } from "./tools.js";
export type { CirceTool, ToolCallRequest, ToolContext, ToolOutcome } from "./tools.js";

export { StreamingSpeech } from "./streamspeak.js";
export type { StreamSpeechOptions } from "./streamspeak.js";

export { frameCommand, VisionSampler } from "./vision.js";
export type { LlmImagePart, VisionFrame, VisionOptions } from "./vision.js";

export { buildWav, detectSpeech, parseWav, rms } from "./vad.js";
export type { ParsedWav, VadOptions, VadResult } from "./vad.js";

export { transcribe } from "./stt.js";
export type { SttBackend, SttOptions, SttResult } from "./stt.js";

export { captureCommand, VoiceLoop } from "./voice.js";
export type { VoiceOptions, VoiceTurn } from "./voice.js";

export { VoiceChat } from "./voicechat.js";
export type { VoiceChatLine, VoiceChatOptions, VoiceChatStatus } from "./voicechat.js";

export { DEFAULT_ACTIONS, Gamer, defaultPolicy, gameplayPrompt, parsePlan } from "./gamer.js";
export type {
  GamerAction,
  GamerBrain,
  GamerObservation,
  GamerOptions,
  GamerPlan,
  GamerPolicy,
  GamerScene,
} from "./gamer.js";

export { clampLine, runDuet } from "./duet.js";
export type { DuetBrain, DuetLine, DuetOptions, DuetResult, DuetSpeakers } from "./duet.js";

export {
  GoalTracker,
  fallbackPlan,
  goalChatVolume,
  goalDistinctChatters,
  normalizeStep,
  parseBulletSteps,
  planGoal,
} from "./goals.js";
export type {
  ActiveGoalStatus,
  Goal,
  GoalChange,
  GoalContext,
  GoalStatus,
  GoalStep,
  StepAdvanceResult,
  StepChange,
  TurnRecordResult,
} from "./goals.js";

export { EmotionTracker } from "./emotion.js";
export type { EmotionState, EmotionOptions } from "./emotion.js";

export { Autopilot, promptFor } from "./autopilot.js";
export type { AutopilotHandler, AutopilotMessage, AutopilotOptions } from "./autopilot.js";

export { EpisodicMemory } from "./memory.js";
export type { GraphMemoryResult, MemoryFact, MemoryOptions } from "./memory.js";

export { fallbackRecap, parseBulletFacts, sessionRecap, RECAP_TAG } from "./recap.js";
export type { RecapResult, SessionDigest } from "./recap.js";

export { TagGraph } from "./graph.js";
export type { TagGraphStats, TagNeighbor } from "./graph.js";

export { EventBus } from "./bus.js";
export type { CirceEvent } from "./bus.js";

export { classifyMarker, parseReply } from "./expression.js";
export type { AnimationCue, CueKind, ParseOptions, ParsedReply } from "./expression.js";

export { speak } from "./tts.js";
export type { TtsBackend, TtsOptions, TtsResult } from "./tts.js";

export { playAudioFile, playbackCommand } from "./playback.js";

export { buildTimeline, estimateSpeechMs, msPerWord, wavDurationMs } from "./lipsync.js";
export type { LipTimeline, WordSegment } from "./lipsync.js";

export { TwitchChat, parsePrivmsg } from "./twitch.js";
export type { TwitchMessage, TwitchOptions, TwitchSocket } from "./twitch.js";

export { BlueskyChat, parseJetstream, postMatches } from "./bluesky.js";
export type { BlueskyMessage, BlueskyOptions, BlueskySocket } from "./bluesky.js";

export { YoutubeChat } from "./youtube.js";
export type { YoutubeChatMessage, YoutubeOptions } from "./youtube.js";

export { ManaPool } from "./manametry.js";
export type {
  ContextSample,
  CpuSample,
  GpuSample,
  ManaPoolOptions,
  ManaSnapshot,
  MemorySample,
} from "./manametry.js";

export { StreamContextFeed } from "./stream.js";
export type {
  AskOptions,
  ChatMessage,
  GameState,
  StreamContext,
  StreamFeedOptions,
} from "./stream.js";

export { VtubeStudioDriver } from "./vtube.js";
export type {
  VtubeSocket,
  VtubeState,
  VtubeStudioOptions,
  VtubeTarget,
  VtubeTargetKind,
} from "./vtube.js";

export { computeTier, normalizeUser, ViewerRegistry } from "./viewers.js";
export type { ViewerProfile, ViewerRegistryOptions, ViewerTier } from "./viewers.js";

export { CirceRuntime } from "./runtime.js";
export type { ChatReply, CirceRuntimeOptions, ProcessedReply } from "./runtime.js";


// Harness & Aether upgrades (see docs/CREDITS.md)
export {
  composeSystemPrompt,
  configSystemPrompt,
  initPersonaConfig,
  loadPersonaConfig,
  PERSONA_COMPONENTS,
  readComponent,
  rollbackComponent,
  writeComponentVersion,
} from "./persona.js";
export type { ComponentManifest, PersonaComponent } from "./persona.js";
export { applySettingsEnv } from "./settings.js";
export { extractMoments, parseCandidates, parseVerdict, runTune } from "./tune.js";
export type { ChatMoment, JudgeVerdict, TuneAdoption, TuneLlm, TuneOptions, TuneReport } from "./tune.js";
export { appendLesson, lessonPromptLines, readLessons } from "./lessons.js";
export type { Lesson } from "./lessons.js";
export { ruleCheck, SpeechCritic } from "./critic.js";
export type { CriticReview, CriticVerdict, SpeechCriticOptions } from "./critic.js";
export { checkAll, explore, InvariantMonitor, markStale, readLedger, refreshLedger } from "./invariants.js";
export type { LedgerEntry, Model, Violation } from "./invariants.js";
export { evidenceFacts, evidenceRecap } from "./recap.js";
export type { EvidenceFact, EvidenceRecapResult } from "./recap.js";
export { DecisionLog, decisionFor } from "./decisions.js";
export type { Decision } from "./decisions.js";
export { Shield } from "./shield.js";
export type { ShieldOptions, ShieldResult } from "./shield.js";
export { LatencyTracker, percentile } from "./latency.js";
export type { LatencyOptions, LatencySample, LatencySnapshot } from "./latency.js";
export { RateBuffer, speakWithFallback, withStall } from "./fallback.js";
export type { FallbackOptions, RateBufferOptions } from "./fallback.js";
export { addCorrection, napkinPrompt, readNapkinEntries } from "./napkin.js";
export { Humanizer, DEFAULT_RULES as HUMANIZER_RULES } from "./humanizer.js";
export type { HumanizerOptions, HumanizerRule } from "./humanizer.js";
export { ObsBridge, obsAuth } from "./obs.js";
export type { ObsOptions, ObsSocket, ObsState } from "./obs.js";
export { parseChatLog, runDryRun } from "./dryrun.js";
export type { DryRunLine, DryRunReport } from "./dryrun.js";

// Tier 1 voice flow (see docs/CREDITS.md)
export { DEFAULT_POLICY, DEFAULT_PRIORITY, SpeechArbiter, spokenPrefix } from "./arbiter.js";
export type { ArbiterOptions, ArbiterState, FloorOutcome, FloorPolicy, FloorRequest, InterruptInfo, SpeechSource } from "./arbiter.js";
export { InputBatcher, bargeInNote, batchText } from "./batcher.js";
export type { Batch, BatchInput, BatchSource, BatcherOptions } from "./batcher.js";
export { makeSpeakable, splitShownSpoken, stripThoughts } from "./speakable.js";
export type { SpeakableOptions, SpeakableSplit, SpeakableState } from "./speakable.js";
export { EnvelopeFollower, driveEnvelope, readWavPcm, rmsEnvelope } from "./envelope.js";
export type { EnvelopeOptions, PcmFormat, WavPcm } from "./envelope.js";
export { Manneri, repeatFeedback } from "./manneri.js";
export type { ManneriOptions, RepeatReport } from "./manneri.js";
export type { LipsyncEnvelopeOptions } from "./runtime.js";
