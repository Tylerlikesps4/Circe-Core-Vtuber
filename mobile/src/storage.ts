import AsyncStorage from "@react-native-async-storage/async-storage";
import * as SecureStore from "expo-secure-store";
import { STATIC_FREE_FALLBACKS, parseModelList, pickFreeModels } from "./fallback";

export type Mode = "remote" | "standalone";
export interface Settings {
  mode: Mode;
  remoteHost: string; // e.g. 192.168.1.20:8788
  preset: string;
  baseUrl: string;
  model: string;
  tts: boolean;
  userName: string;
  voiceId: string; // phone voice identifier ("" = auto-pick on first launch)
  voiceAuto: boolean; // true until a default has been chosen
  pitch: number;
  rate: number;
  pcVoice: boolean; // speak via the PC runtime's /tts neural voice
  pcVoiceName: string; // optional override, e.g. en-GB-SoniaNeural
  remoteSpeak: boolean; // Remote mode: play the runtime's speech on the phone
  autoFallback: boolean; // Standalone: switch to another model when the current one is busy
  fallbackLists: Record<string, string>; // per preset, one model id per line ("" = auto for OpenRouter)
}
export interface Msg {
  role: "user" | "assistant";
  content: string;
  ts: number;
}

export const PRESETS: Record<string, { baseUrl: string; model: string }> = {
  "PC Ollama (LAN)": { baseUrl: "http://192.168.1.10:11434/v1", model: "qwen3:8b" },
  OpenRouter: { baseUrl: "https://openrouter.ai/api/v1", model: "google/gemma-4-31b-it:free" },
  OpenAI: { baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  Groq: { baseUrl: "https://api.groq.com/openai/v1", model: "llama-3.1-8b-instant" },
};

// Free OpenRouter chat models (ids ending in :free, from /api/v1/models, Nov 2026).
export const MODEL_CHIPS: Record<string, string[]> = {
  OpenRouter: [
    "google/gemma-4-31b-it:free",
    "google/gemma-4-26b-a4b-it:free",
    "nvidia/nemotron-3-ultra-550b-a55b:free",
    "nvidia/nemotron-3.5-lightning:free",
    "inclusionai/ling-3.2-flash:free",
    "baidu/ernie-5.5-flash-preview:free",
  ],
};

export const DEFAULT_SETTINGS: Settings = {
  mode: "standalone",
  remoteHost: "192.168.1.10:8788",
  preset: "PC Ollama (LAN)",
  ...PRESETS["PC Ollama (LAN)"],
  tts: true,
  userName: "Anu",
  voiceId: "",
  voiceAuto: true,
  pitch: 1.05,
  rate: 1.0,
  pcVoice: false,
  pcVoiceName: "",
  remoteSpeak: false,
  autoFallback: true,
  fallbackLists: {},
};

const K = { settings: "circe.settings", history: "circe.history", notes: "circe.notes", freeModels: "circe.freeModels" };

async function getJson<T>(key: string, fallback: T): Promise<T> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? { ...(fallback as object), ...JSON.parse(raw) } : fallback;
  } catch {
    return fallback;
  }
}

export const loadSettings = () => getJson<Settings>(K.settings, DEFAULT_SETTINGS);
export const saveSettings = (s: Settings) => AsyncStorage.setItem(K.settings, JSON.stringify(s));

export async function loadHistory(): Promise<Msg[]> {
  try {
    const raw = await AsyncStorage.getItem(K.history);
    return raw ? (JSON.parse(raw) as Msg[]) : [];
  } catch {
    return [];
  }
}
export const saveHistory = (h: Msg[]) => AsyncStorage.setItem(K.history, JSON.stringify(h.slice(-200)));

export async function loadNotes(): Promise<string[]> {
  try {
    const raw = await AsyncStorage.getItem(K.notes);
    return raw ? (JSON.parse(raw) as string[]) : [];
  } catch {
    return [];
  }
}
export const saveNotes = (n: string[]) => AsyncStorage.setItem(K.notes, JSON.stringify(n.slice(-50)));

// API keys live only in the Android keystore-backed SecureStore, one per preset.
const keyName = (preset: string) => "circe_key_" + preset.replace(/[^A-Za-z0-9]/g, "_");
export const loadApiKey = async (preset: string) => (await SecureStore.getItemAsync(keyName(preset))) ?? "";
export const saveApiKey = (preset: string, v: string) =>
  v ? SecureStore.setItemAsync(keyName(preset), v) : SecureStore.deleteItemAsync(keyName(preset));

/* ---------------- model fallback list ---------------- */

export const isOpenRouter = (baseUrl: string) => /openrouter\.ai/i.test(baseUrl);
const FREE_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Current free OpenRouter chat models (`:free`, >=128K context first), cached 24 h in AsyncStorage.
 * Falls back to a stale cache, then to the built-in static list, when the fetch fails.
 */
export async function getFreeModels(opts: { baseUrl?: string; force?: boolean } = {}): Promise<{ ids: string[]; source: "cache" | "live" | "stale" | "static"; ts?: number }> {
  let cached: { ts: number; ids: string[] } | null = null;
  try {
    const raw = await AsyncStorage.getItem(K.freeModels);
    if (raw) cached = JSON.parse(raw);
  } catch {
    cached = null;
  }
  if (!opts.force && cached?.ids?.length && Date.now() - cached.ts < FREE_TTL_MS) return { ids: cached.ids, source: "cache", ts: cached.ts };
  try {
    const base = (opts.baseUrl && isOpenRouter(opts.baseUrl) ? opts.baseUrl : "https://openrouter.ai/api/v1").replace(/\/+$/, "");
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 8000);
    const res = await fetch(base + "/models", { signal: ctl.signal });
    clearTimeout(t);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const ids = pickFreeModels(await res.json());
    if (!ids.length) throw new Error("no free models");
    const entry = { ts: Date.now(), ids };
    AsyncStorage.setItem(K.freeModels, JSON.stringify(entry)).catch(() => {});
    return { ids, source: "live", ts: entry.ts };
  } catch {
    if (cached?.ids?.length) return { ids: cached.ids, source: "stale", ts: cached.ts };
    return { ids: STATIC_FREE_FALLBACKS, source: "static" };
  }
}

/** Fallback candidates for the current preset: the user's list, else (OpenRouter only) the free list. */
export async function resolveFallbackList(s: Settings): Promise<string[]> {
  if (!s.autoFallback) return [];
  const own = parseModelList(s.fallbackLists?.[s.preset]);
  if (own.length) return own;
  if (isOpenRouter(s.baseUrl)) return (await getFreeModels({ baseUrl: s.baseUrl })).ids;
  return [];
}
