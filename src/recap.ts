import type { ChatMessage } from "./stream.js";
import type { CirceBrain, LlmMessage } from "./brain.js";
import type { CirceEvent } from "./bus.js";

/**
 * Session recaps: distill a finished (or ongoing) session into a handful of
 * self-contained facts and fold them into episodic memory, so Circe can
 * remember "last stream" the next time she boots up.
 */

export interface SessionDigest {
  chat: ChatMessage[];
  /** Everything she said this session, oldest first. */
  replies: string[];
  goalsDone: number;
  startedAt: number;
  endedAt: number;
}

export interface RecapResult {
  facts: string[];
  summary: string;
  source: "brain" | "fallback";
  /** Set when the brain pass failed and the deterministic fallback ran instead. */
  error?: string;
}

/** Tag applied to every memory fact written by a recap. */
export const RECAP_TAG = "recap";

function durationMinutes(digest: SessionDigest): number {
  const diff = Number(digest.endedAt) - Number(digest.startedAt);
  if (!Number.isFinite(diff) || diff < 0) return 1;
  return Math.max(1, Math.round(diff / 60_000));
}

function topChatters(chat: ChatMessage[], limit = 3): { name: string; count: number }[] {
  if (!Array.isArray(chat)) return [];
  const counts = new Map<string, number>();
  for (const message of chat) {
    if (!message || typeof message.user !== "string") continue;
    counts.set(message.user, (counts.get(message.user) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, limit);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/**
 * Deterministic, brain-free recap: session stats, top chatters, her last
 * words, and goal completions. Always succeeds.
 */
export function fallbackRecap(digest: SessionDigest): RecapResult {
  const facts: string[] = [];
  const cleanChat = Array.isArray(digest.chat)
    ? digest.chat.filter((m) => m && typeof m.user === "string")
    : [];
  const chatters = topChatters(cleanChat);
  const chatterCount = new Set(cleanChat.map((m) => m.user)).size;

  facts.push(
    `Previous session ran about ${durationMinutes(digest)} minutes with ${cleanChat.length} chat messages from ${chatterCount} chatters.`,
  );
  if (chatters.length > 0) {
    const names = chatters.map((c) => `${c.name} (${c.count})`).join(", ");
    facts.push(`Most active chatters last session: ${names}.`);
  }
  const replies = Array.isArray(digest.replies)
    ? digest.replies.filter((r): r is string => typeof r === "string")
    : [];
  const lastReply = replies[replies.length - 1];
  if (lastReply) {
    facts.push(`Circe spoke ${replies.length} times; her last words were: "${truncate(lastReply, 140)}"`);
  }
  if (digest.goalsDone > 0) {
    facts.push(`She completed ${digest.goalsDone} of her session goals.`);
  }
  return { facts, summary: facts[0] ?? "", source: "fallback" };
}

/** Extract facts from an archivist reply: bullet or numbered lines, deduped. */
export function parseBulletFacts(text: string): string[] {
  const seen = new Set<string>();
  const facts: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw
      .trim()
      .replace(/^[-*•]\s*/, "")
      .replace(/^\d+[.)]\s*/, "")
      .trim();
    if (!line) continue;
    if (line.startsWith("```") || line.endsWith(":")) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    facts.push(line);
  }
  return facts;
}

function buildTranscript(digest: SessionDigest): string {
  const lines: string[] = [
    `Session length: ~${durationMinutes(digest)} minutes. Completed goals: ${digest.goalsDone}.`,
  ];
  const chat = digest.chat.slice(-20);
  if (chat.length > 0) {
    lines.push("Chat:");
    for (const message of chat) lines.push(`- ${message.user}: ${message.message}`);
  }
  const replies = digest.replies.slice(-10);
  if (replies.length > 0) {
    lines.push("Circe said:");
    for (const reply of replies) lines.push(`- ${reply}`);
  }
  if (chat.length === 0 && replies.length === 0) lines.push("(no activity)");
  return lines.join("\n");
}

function archivistPrompt(maxFacts: number): string {
  return (
    "You are the session archivist for Circe-Core, an AI VTuber. Distill the session below " +
    `into at most ${maxFacts} short memories worth recalling next stream. Put each on its own ` +
    'line starting with "- ". Each memory must be self-contained, specific (viewer names, games, ' +
    "events, running jokes, promises Circe made), and written in third person. " +
    "No headers, no commentary, no markdown."
  );
}

/**
 * Distill the session with the brain (falling back to deterministic stats on
 * any failure). Returns facts ready to be stored in episodic memory.
 */
export async function sessionRecap(
  brain: CirceBrain | null,
  digest: SessionDigest,
  maxFacts = 5,
): Promise<RecapResult> {
  if (!brain) return fallbackRecap(digest);
  try {
    const messages: LlmMessage[] = [
      { role: "system", content: archivistPrompt(maxFacts) },
      { role: "user", content: buildTranscript(digest) },
    ];
    const facts = parseBulletFacts(await brain.execute(messages)).slice(0, maxFacts);
    if (facts.length === 0) {
      return { ...fallbackRecap(digest), error: "archivist returned no facts" };
    }
    return { facts, summary: facts[0], source: "brain" };
  } catch (err) {
    return { ...fallbackRecap(digest), error: (err as Error).message };
  }
}

// ---------------------------------------------------------------------------
// Evidence-only recaps
// ---------------------------------------------------------------------------

/** One recap fact and the bus event seqs that prove it. */
export interface EvidenceFact {
  text: string;
  sources: number[];
}

export interface EvidenceRecapResult extends RecapResult {
  evidence: EvidenceFact[];
}

/** Tag added (with RECAP_TAG) to recap facts built only from logged events. */
export const EVIDENCE_TAG = "evidence";

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Render an evidence fact as a memory line: `text [src: #12, #15]`. */
export function citeFact(fact: EvidenceFact): string {
  return `${fact.text} [src: ${fact.sources.map((s) => `#${s}`).join(", ")}]`;
}

/**
 * Deterministic facts built ONLY from bus events, each tagged with the seqs of
 * the events that support it. Nothing here is inferred or paraphrased by a model.
 */
export function evidenceFacts(events: CirceEvent[], maxFacts = 8): EvidenceFact[] {
  const facts: EvidenceFact[] = [];
  const chats = events.filter((e) => e.type === "chat" && str(e.user) && str(e.message));
  if (chats.length > 0) {
    const byUser = new Map<string, number[]>();
    for (const e of chats) {
      const user = String(e.user);
      byUser.set(user, [...(byUser.get(user) ?? []), e.seq]);
    }
    facts.push({
      text: `Last session had ${chats.length} chat messages from ${byUser.size} chatters.`,
      sources: [chats[0].seq, chats[chats.length - 1].seq],
    });
    const top = [...byUser.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).slice(0, 3);
    facts.push({
      text: `Most active chatters last session: ${top.map(([u, s]) => `${u} (${s.length})`).join(", ")}.`,
      sources: top.flatMap(([, seqs]) => seqs.slice(0, 2)),
    });
  }
  for (const e of events) {
    if (e.type === "goal-done" && str(e.description)) {
      facts.push({ text: `She completed the goal: ${str(e.description)}.`, sources: [e.seq] });
    } else if (e.type === "viewer-update" && str(e.note) && str(e.user)) {
      facts.push({ text: `Noted about ${str(e.user)}: ${truncate(String(e.note), 120)}`, sources: [e.seq] });
    } else if (e.type === "game" && (str(e.title) || str(e.game))) {
      const title = str(e.title) ?? str(e.game);
      if (!facts.some((f) => f.text === `They played ${title}.`)) facts.push({ text: `They played ${title}.`, sources: [e.seq] });
    }
  }
  const speeches = events.filter((e) => (e.type === "speech" && !e.streaming) || e.type === "stream-end");
  const last = speeches[speeches.length - 1];
  if (last && str(last.text)) {
    facts.push({
      text: `Circe spoke ${speeches.length} times; her last words were: "${truncate(String(last.text), 140)}"`,
      sources: [last.seq],
    });
  }
  return facts.slice(0, Math.max(1, maxFacts));
}

function evidenceTranscript(events: CirceEvent[]): { text: string; ids: Set<number> } {
  const lines: string[] = [];
  const ids = new Set<number>();
  const keep = events.filter(
    (e) =>
      (e.type === "chat" && str(e.message)) ||
      (e.type === "speech" && !e.streaming && str(e.text)) ||
      (e.type === "stream-end" && str(e.text)) ||
      e.type === "goal-done" ||
      (e.type === "viewer-update" && str(e.note)),
  );
  for (const e of keep.slice(-40)) {
    ids.add(e.seq);
    if (e.type === "chat") lines.push(`[#${e.seq}] ${String(e.user)}: ${truncate(String(e.message), 200)}`);
    else if (e.type === "goal-done") lines.push(`[#${e.seq}] goal completed: ${String(e.description ?? "")}`);
    else if (e.type === "viewer-update") lines.push(`[#${e.seq}] note on ${String(e.user)}: ${String(e.note)}`);
    else lines.push(`[#${e.seq}] Circe: ${truncate(String(e.text), 200)}`);
  }
  return { text: lines.join("\n"), ids };
}

/** Parse `fact text [#12, #15]` style citations; returns null when uncited. */
export function parseCitedFact(line: string): EvidenceFact | null {
  const ids = [...line.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  if (ids.length === 0) return null;
  const text = line
    .replace(/\[(?:src:\s*)?(?:#\d+[,\s]*)+\]/g, "")
    .replace(/\(\s*(?:src:\s*)?(?:#\d+[,\s]*)+\)/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return text ? { text, sources: [...new Set(ids)] } : null;
}

/**
 * Evidence-only recap: builds "last stream" memories only from logged bus
 * events. With a brain, the archivist sees numbered events and must cite them;
 * any fact citing no event, or an event it was not shown, is dropped. Without
 * a brain (or when nothing survives), the deterministic evidence facts are used.
 */
export async function evidenceRecap(
  brain: CirceBrain | null,
  events: CirceEvent[],
  maxFacts = 5,
): Promise<EvidenceRecapResult> {
  const deterministic = (error?: string): EvidenceRecapResult => {
    const evidence = evidenceFacts(events, maxFacts);
    const facts = evidence.map(citeFact);
    return { facts, summary: facts[0] ?? "", source: "fallback", evidence, ...(error ? { error } : {}) };
  };
  if (!brain) return deterministic();
  const { text, ids } = evidenceTranscript(events);
  if (ids.size === 0) return deterministic();
  try {
    const reply = await brain.execute([
      {
        role: "system",
        content:
          archivistPrompt(maxFacts) +
          " Use ONLY the numbered events below — no outside knowledge, no guesses. End every memory " +
          "with the ids of the events that prove it, like [#12, #15]. A memory without ids is discarded.",
      },
      { role: "user", content: text },
    ]);
    const evidence: EvidenceFact[] = [];
    for (const line of parseBulletFacts(reply)) {
      const fact = parseCitedFact(line);
      if (fact && fact.sources.every((id) => ids.has(id))) evidence.push(fact);
      if (evidence.length >= maxFacts) break;
    }
    if (evidence.length === 0) return deterministic("archivist returned no cited facts");
    const facts = evidence.map(citeFact);
    return { facts, summary: facts[0], source: "brain", evidence };
  } catch (err) {
    return deterministic((err as Error).message);
  }
}
