import { CirceRuntime } from "./runtime.js";
import { applySettingsEnv } from "./settings.js";
import { goalChatVolume, goalDistinctChatters } from "./goals.js";
import { DEFAULT_PERSONA, configSystemPrompt } from "./persona.js";

// circe.settings.json (optional) fills unset CIRCE_* env vars before anything reads them.
applySettingsEnv();

const vtubeToken = process.env.CIRCE_VTS_TOKEN;
const twitchChannels = (process.env.CIRCE_TWITCH_CHANNELS ?? "")
  .split(",")
  .map((c) => c.trim())
  .filter(Boolean);
const blueskyHandles = (process.env.CIRCE_BLUESKY_HANDLES ?? "")
  .split(",")
  .map((h) => h.trim())
  .filter(Boolean);
const youtubeKey = process.env.CIRCE_YOUTUBE_KEY;
const youtubeLiveChatId = process.env.CIRCE_YOUTUBE_LIVE_CHAT_ID;
const llmUrl = process.env.CIRCE_LLM_URL;
const llmModel = process.env.CIRCE_LLM_MODEL;
const llmKey = process.env.CIRCE_LLM_KEY;
const criticUrl = process.env.CIRCE_CRITIC_URL ?? llmUrl;
const criticModel = process.env.CIRCE_CRITIC_MODEL ?? llmModel;
const criticKey = process.env.CIRCE_CRITIC_KEY ?? llmKey;
const speechCriticModel = process.env.CIRCE_SPEECH_CRITIC_MODEL;
const speechCriticUrl = process.env.CIRCE_SPEECH_CRITIC_URL ?? llmUrl;
const visionInput = process.env.CIRCE_VISION_INPUT;
const voiceInput = process.env.CIRCE_VOICE_INPUT;
const sttUrl = process.env.CIRCE_STT_URL;
const voiceChatMinGapMs = Math.max(0, Number(process.env.CIRCE_VOICECHAT_MIN_GAP_MS) || 12_000);
const personaId = process.env.CIRCE_PERSONA;
// Versioned persona components (config/); null keeps the current default prompt.
const personaConfigDir = process.env.CIRCE_CONFIG_DIR ?? "config";
const configPrompt = configSystemPrompt(personaConfigDir);

/** A non-negative ms value from the environment, or undefined when unset/invalid. */
function envMs(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

const runtime = new CirceRuntime({
  port: Number(process.env.CIRCE_PORT) || 8788,
  host: process.env.CIRCE_HOST || undefined,
  logFile: "logs/circe-events.jsonl",
  ...(process.env.CIRCE_TTS
    ? {
        tts: {
          backend: process.env.CIRCE_TTS as "none" | "espeak" | "edge-tts" | "piper" | "http",
          ...(process.env.CIRCE_TTS_VOICE ? { voice: process.env.CIRCE_TTS_VOICE } : {}),
          ...(process.env.CIRCE_TTS_URL ? { httpUrl: process.env.CIRCE_TTS_URL } : {}),
          play: process.env.CIRCE_TTS_PLAY !== "0",
        },
      }
    : {}),
  persona: personaId ?? undefined,
  vtube: vtubeToken
    ? {
        authToken: vtubeToken,
        ...(process.env.CIRCE_VTS_IDLE_HOTKEY ? { idle: { kind: "hotkey" as const, name: process.env.CIRCE_VTS_IDLE_HOTKEY } } : {}),
      }
    : undefined,
  twitch: twitchChannels.length > 0 ? { channels: twitchChannels } : undefined,
  youtube:
    youtubeKey && youtubeLiveChatId
      ? { apiKey: youtubeKey, liveChatId: youtubeLiveChatId }
      : undefined,
  bluesky: blueskyHandles.length > 0 ? { handles: blueskyHandles } : undefined,
  brain:
    llmUrl && llmModel
      ? {
          baseUrl: llmUrl,
          model: llmModel,
          apiKey: llmKey,
          historyFile: "logs/brain-history.jsonl",
          ...(configPrompt ? { systemPrompt: configPrompt } : {}),
          ...(process.env.CIRCE_REFLECT === "1" ? { reflect: true } : {}),
        }
      : undefined,
  critic:
    criticUrl && criticModel
      ? { baseUrl: criticUrl, model: criticModel, apiKey: criticKey }
      : undefined,
  speechCritic:
    speechCriticModel && speechCriticUrl
      ? {
          baseUrl: speechCriticUrl,
          model: speechCriticModel,
          apiKey: process.env.CIRCE_SPEECH_CRITIC_KEY ?? llmKey,
          ...(process.env.CIRCE_SPEECH_CRITIC_TIMEOUT_MS
            ? { timeoutMs: Number(process.env.CIRCE_SPEECH_CRITIC_TIMEOUT_MS) || 1500 }
            : {}),
        }
      : undefined,
  shield:
    process.env.CIRCE_SHIELD === "1"
      ? {
          blockInjection: process.env.CIRCE_SHIELD_BLOCK_INJECTION === "1",
          ...(process.env.CIRCE_SHIELD_SLURS_FILE ? { slursFile: process.env.CIRCE_SHIELD_SLURS_FILE } : {}),
        }
      : undefined,
  latency: {
    autoShrink: process.env.CIRCE_LATENCY_AUTOSHRINK === "1",
    ...(process.env.CIRCE_LATENCY_BUDGET_MS
      ? { budgetMs: Math.max(250, Number(process.env.CIRCE_LATENCY_BUDGET_MS) || 4000) }
      : {}),
  },
  fallback:
    process.env.CIRCE_FALLBACK === "1"
      ? {
          ...(process.env.CIRCE_FALLBACK_STALL_MS ? { stallMs: Number(process.env.CIRCE_FALLBACK_STALL_MS) || 0 } : {}),
          ...(process.env.CIRCE_TTS_BACKUP
            ? {
                ttsBackups: process.env.CIRCE_TTS_BACKUP.split(",")
                  .map((b) => b.trim())
                  .filter(Boolean)
                  .map((backend) => ({
                    backend: backend as "none" | "espeak" | "edge-tts" | "piper" | "http",
                    play: process.env.CIRCE_TTS_PLAY !== "0",
                  })),
              }
            : {}),
        }
      : undefined,
  chatRate:
    process.env.CIRCE_CHAT_RATE
      ? { perSecond: Math.max(0.1, Number(process.env.CIRCE_CHAT_RATE) || 2) }
      : undefined,
  napkin:
    process.env.CIRCE_NAPKIN === "1"
      ? {
          file: process.env.CIRCE_NAPKIN_FILE ?? "data/napkin.md",
          ...(process.env.CIRCE_NAPKIN_MAX_CHARS ? { maxChars: Number(process.env.CIRCE_NAPKIN_MAX_CHARS) || 1200 } : {}),
        }
      : undefined,
  humanizer:
    process.env.CIRCE_HUMANIZER === "1"
      ? {
          ...(process.env.CIRCE_HUMANIZER_RULES ? { rulesFile: process.env.CIRCE_HUMANIZER_RULES } : {}),
          ...(process.env.CIRCE_HUMANIZER_TICS
            ? { tics: process.env.CIRCE_HUMANIZER_TICS.split(",").map((t) => t.trim()).filter(Boolean) }
            : {}),
        }
      : undefined,
  obs:
    process.env.CIRCE_OBS === "1"
      ? {
          ...(process.env.CIRCE_OBS_HOST ? { host: process.env.CIRCE_OBS_HOST } : {}),
          ...(process.env.CIRCE_OBS_PORT ? { port: Number(process.env.CIRCE_OBS_PORT) || 4455 } : {}),
          ...(process.env.CIRCE_OBS_PASSWORD ? { password: process.env.CIRCE_OBS_PASSWORD } : {}),
          ...(process.env.CIRCE_OBS_BRB_SCENE ? { brbScene: process.env.CIRCE_OBS_BRB_SCENE } : {}),
          ...(process.env.CIRCE_OBS_EMERGENCY_SCENE ? { emergencyScene: process.env.CIRCE_OBS_EMERGENCY_SCENE } : {}),
          ...(process.env.CIRCE_OBS_DEFAULT_SCENE ? { defaultScene: process.env.CIRCE_OBS_DEFAULT_SCENE } : {}),
          cueScenes: Object.fromEntries(
            (process.env.CIRCE_OBS_CUE_SCENES ?? "")
              .split(",")
              .map((pair) => pair.split("=").map((part) => part.trim()))
              .filter((pair): pair is [string, string] => pair.length === 2 && Boolean(pair[0]) && Boolean(pair[1])),
          ),
        }
      : undefined,
  autopilot: process.env.CIRCE_AUTOPILOT === "1" ? {} : undefined,
  // Tier 1 voice flow (all opt-in; see "Tier 1 voice flow" in the README).
  arbiter: process.env.CIRCE_ARBITER === "1",
  bargeIn: process.env.CIRCE_BARGE_IN === "1",
  batch:
    process.env.CIRCE_BATCH === "1"
      ? {
          ...(envMs("CIRCE_BATCH_VOICE_GAP_MS") !== undefined ? { voiceGapMs: envMs("CIRCE_BATCH_VOICE_GAP_MS") } : {}),
          ...(envMs("CIRCE_BATCH_CHAT_GAP_MS") !== undefined ? { chatGapMs: envMs("CIRCE_BATCH_CHAT_GAP_MS") } : {}),
          ...(envMs("CIRCE_BATCH_MAX_WAIT_MS") !== undefined ? { maxWaitMs: envMs("CIRCE_BATCH_MAX_WAIT_MS") } : {}),
        }
      : undefined,
  speakable: process.env.CIRCE_SPEAKABLE === "1",
  lipsyncEnvelope:
    process.env.CIRCE_LIPSYNC_ENVELOPE === "1"
      ? {
          ...(process.env.CIRCE_LIPSYNC_PARAM ? { param: process.env.CIRCE_LIPSYNC_PARAM } : {}),
          ...(envMs("CIRCE_LIPSYNC_LATENCY_MS") !== undefined ? { latencyMs: envMs("CIRCE_LIPSYNC_LATENCY_MS") } : {}),
        }
      : undefined,
  antiRepeat: process.env.CIRCE_ANTI_REPEAT === "1",
  recap:
    process.env.CIRCE_RECAP === "1" || process.env.CIRCE_RECAP_EVIDENCE === "1"
      ? {
          onStop: process.env.CIRCE_RECAP === "1",
          evidenceOnly: process.env.CIRCE_RECAP_EVIDENCE === "1",
        }
      : undefined,
  memory: { file: "logs/memory.jsonl" },
  tools: process.env.CIRCE_TOOLS === "1",
  stream: process.env.CIRCE_STREAM === "1" && process.env.CIRCE_REFLECT !== "1",
  vision:
    process.env.CIRCE_VISION === "1"
      ? { ...(visionInput ? { input: visionInput } : {}) }
      : undefined,
  voice:
    process.env.CIRCE_VOICE === "1"
      ? {
          ...(voiceInput ? { input: voiceInput } : {}),
          stt: sttUrl
            ? { backend: "http", httpUrl: sttUrl, model: process.env.CIRCE_STT_MODEL }
            : {},
        }
      : undefined,
  voiceChat: process.env.CIRCE_VOICECHAT === "1" ? { minGapMs: voiceChatMinGapMs } : undefined,
  goals:
    process.env.CIRCE_GOALS === "1"
      ? [
          goalChatVolume("chat-moving", 3, 3_600_000),
          goalDistinctChatters("three-chatters", 3, 3_600_000),
        ]
      : undefined,
  gamer:
    process.env.CIRCE_GAMER === "1"
      ? {
          live: process.env.CIRCE_GAMER_LIVE === "1",
          ...(process.env.CIRCE_GAMER_INTERVAL
            ? { intervalMs: Math.max(200, Number(process.env.CIRCE_GAMER_INTERVAL) || 5000) }
            : {}),
        }
      : undefined,
});

await runtime.start();
console.log("Circe-Core runtime: http://127.0.0.1:8788");
console.log(
  "Endpoints: GET /health | GET /context | GET /mana | GET /params | GET /memory | GET /events | POST /chat | POST /game | POST /game/step | POST /metrics | POST /reply | POST /ask | POST /duet | POST /remember | POST /recap",
);
console.log("Memory: episodic store at logs/memory.jsonl");
if (runtime.vtube) {
  console.log("VTube Studio bridge: enabled (waiting for handshake on :8001)");
} else {
  console.log('VTube Studio bridge: disabled (set CIRCE_VTS_TOKEN to enable)');
}
if (runtime.twitch) {
  console.log(`Twitch chat ingest: enabled (channels: ${twitchChannels.join(", ")})`);
} else {
  console.log("Twitch chat ingest: disabled (set CIRCE_TWITCH_CHANNELS to enable)");
}
if (runtime.youtube) {
  console.log(`YouTube chat ingest: enabled (live chat ${youtubeLiveChatId})`);
} else {
  console.log(
    "YouTube chat ingest: disabled (set CIRCE_YOUTUBE_KEY + CIRCE_YOUTUBE_LIVE_CHAT_ID to enable)",
  );
}
if (runtime.bluesky) {
  console.log(`Bluesky ingest: enabled (handles: ${blueskyHandles.join(", ")})`);
} else {
  console.log("Bluesky ingest: disabled (set CIRCE_BLUESKY_HANDLES to enable)");
}
if (runtime.brain) {
  console.log(`Brain: enabled (${llmUrl}, model ${llmModel})`);
} else {
  console.log("Brain: disabled (set CIRCE_LLM_URL + CIRCE_LLM_MODEL to enable)");
}
if (runtime.persona()) {
  console.log(`Persona: ${runtime.persona()?.name} (${runtime.persona()?.id})`);
} else {
  console.log(`Persona: ${DEFAULT_PERSONA.name} (${DEFAULT_PERSONA.id})`);
}
if (runtime.gamer) {
  console.log(
    `Gamer: enabled (${process.env.CIRCE_GAMER_LIVE === "1" ? "live inputs" : "dry run — narrating only"})`,
  );
}
if (runtime.brain && process.env.CIRCE_REFLECT === "1") {
  console.log("Reflection: enabled (draft → critique → final; set CIRCE_REFLECT=1 to toggle)");
}
if (runtime.critic) {
  console.log(
    `Critic agent: enabled (${criticModel} critiques her drafts; set CIRCE_CRITIC_MODEL to change)`,
  );
}
if (runtime.speechCritic) {
  console.log(`Speech critic: enabled (${speechCriticModel} checks replies before TTS)`);
}
if (runtime.obs) {
  console.log("OBS bridge: enabled (obs-websocket v5; never switches scenes mid-sentence)");
}
if (runtime.shield) {
  console.log("Shield: enabled (inbound injection/doxxing filter, outbound PII redaction, tool-call guard)");
}
if (runtime.tools) {
  console.log("Tools: enabled (brain may query context/mana/memory; set CIRCE_TOOLS=1 to toggle)");
}
if (process.env.CIRCE_STREAM === "1" && process.env.CIRCE_REFLECT === "1") {
  console.log("Streaming: disabled because CIRCE_REFLECT=1 is also set (they are mutually exclusive)");
} else if (process.env.CIRCE_STREAM === "1") {
  console.log("Streaming: enabled (sentences speak as the brain generates them)");
}
if (runtime.vision) {
  console.log(
    `Vision: enabled (grabbing frames from ${process.env.CIRCE_VISION_INPUT ?? "the default camera"} every 15s)`,
  );
}
if (runtime.voice) {
  console.log(
    `Voice: enabled (VAD-gated mic loop; STT via ${sttUrl ?? "disabled backend — set CIRCE_STT_URL"})`,
  );
}
if (runtime.voiceChat) {
  console.log(`Voice chat: enabled (spoken replies to master turns; min gap ${voiceChatMinGapMs}ms)`);
}
if (runtime.goals.status().pending.length > 0 || runtime.goals.active()) {
  console.log(
    `Goals: enabled (${runtime.goals.status().pending.length + (runtime.goals.active() ? 1 : 0)} goals queued; set CIRCE_GOALS=1 to toggle)`,
  );
}
if (runtime.recapOnStop) {
  console.log("Recaps: enabled (session recap written to memory on shutdown)");
}
if (runtime.arbiter) {
  console.log(
    `Speech arbiter: enabled (one line at a time${process.env.CIRCE_BARGE_IN === "1" ? "; barge-in on voice turns" : ""}; GET /arbiter)`,
  );
}
if (runtime.batcher) console.log("Input batching: enabled (voice/chat bursts become one turn)");
if (process.env.CIRCE_SPEAKABLE === "1") console.log("Speakable: enabled (captions keep stage directions; TTS reads clean text)");
if (process.env.CIRCE_LIPSYNC_ENVELOPE === "1") {
  console.log(`Lipsync envelope: enabled (${runtime.vtube ? "drives the VTS mouth from played WAV audio" : "needs CIRCE_VTS_TOKEN to drive the mouth"})`);
}
if (runtime.manneri) console.log("Anti-repeat: enabled ([VARIETY] nudge + one regeneration on repeated drafts)");
if (runtime.autopilot) {
  console.log("Autopilot: enabled (reacts to chat on her own)");
} else if (runtime.brain) {
  console.log("Autopilot: disabled (set CIRCE_AUTOPILOT=1 to enable)");
}

const demo = await runtime.processReply(
  '*giggles* Oh? A donation? Let me brew something special for that, Master~',
);
console.log("\n[demo reply]");
console.log(JSON.stringify(demo, null, 2));
console.log("\n[context prompt]\n" + runtime.contextPrompt());
console.log("\n[mana prompt]\n" + (await runtime.manaPrompt()));

