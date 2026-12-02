// Mirror of ../../src/expression.ts (parseReply / classifyMarker), trimmed for the phone.
// Cue vocabulary + classifyMarker live in ./render (import-free, unit-tested); re-exported here.
import { classifyMarker, renderReply } from "./render";
import type { Cue } from "./render";
export { classifyMarker };
export type { Cue };

/** Split a reply into TTS-safe speech and *marker* cues (see renderReply for the card view). */
export function parseReply(reply: string): { speech: string; cues: Cue[] } {
  const r = renderReply(reply);
  return { speech: r.speech, cues: r.cues };
}

/** Drop <think>…</think> blocks some local models (qwen3) emit. */
export function stripThink(text: string): string {
  return text.replace(/<think>[\s\S]*?(<\/think>|$)/g, "").trimStart();
}
