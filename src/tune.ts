import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CirceEvent } from "./bus.js";
import type { LlmMessage } from "./brain.js";
import {
  composeSystemPrompt,
  initPersonaConfig,
  isPersonaComponent,
  loadLegacyPrompt,
  loadPersonaConfig,
  PERSONA_COMPONENTS,
  readManifest,
  rollbackComponent,
  writeComponentVersion,
  type PersonaComponent,
} from "./persona.js";
import { appendLesson, lessonPromptLines } from "./lessons.js";

/**
 * Nightly self-tune (idea credit: google-research/harness2's propose → probe →
 * compose loop; see docs/CREDITS.md). One persona config component per run:
 *
 *   1. PROPOSE  the brain's LLM drafts 2-3 candidate rewrites of the component,
 *               seeded with the latest recap and prior lessons;
 *   2. PROBE    every variant (current included) answers 10-20 real chat
 *               moments replayed from the bus log;
 *   3. COMPOSE  a judge model scores the variants blind, picks a winner, and may
 *               compose a merged variant (probed and judged once more);
 *   4. ADOPT    only when the winner beats the current component's judge score
 *               by `margin`; adoption writes a new immutable version under
 *               config/ (never SYSTEM_PROMPT.md / CIRCE.md) and keeps rollback.
 *
 * `npm run tune -- --dry` runs everything but writes nothing.
 */

/** Anything that can run one raw completion (CirceBrain.execute fits). */
export interface TuneLlm {
  execute(messages: LlmMessage[]): Promise<string>;
}

/** A real chat line from the bus log and what she said back, if anything. */
export interface ChatMoment {
  /** Bus event seq of the chat line (evidence id). */
  id: number;
  user: string;
  message: string;
  reply?: string;
}

export interface TuneVariant {
  label: string;
  /** "current", "candidate", or "composed". */
  kind: "current" | "candidate" | "composed";
  text: string;
  replies: string[];
  score?: number;
}

export interface JudgeVerdict {
  /** Score per variant label (0..10). */
  scores: Record<string, number>;
  winner: string;
  rationale?: string;
  /** Optional merged component text proposed by the judge. */
  composed?: string;
}

export interface TuneOptions {
  /** Proposer + prober model (the brain's LLM). */
  llm: TuneLlm;
  /** Judge model; defaults to `llm`. */
  judge?: TuneLlm;
  configDir?: string;
  /** Root holding SYSTEM_PROMPT.md / CIRCE.md fallbacks. */
  root?: string;
  /** Bus event log (JSONL). */
  busLog?: string;
  /** Parsed events (overrides busLog; used by tests). */
  events?: CirceEvent[];
  /** Component to tune; rotates through all components when unset. */
  component?: PersonaComponent;
  /** Report only: never write config/, state, or lessons. */
  dry?: boolean;
  minMoments?: number;
  maxMoments?: number;
  /** Number of candidates to request (clamped 2..3). */
  candidates?: number;
  /** Required judge-score lead over current before adopting (default 0.5). */
  margin?: number;
  /** Ask the judge for a composed variant and probe it (default true). */
  compose?: boolean;
  /** Extra lesson lines to seed the proposer with (see src/lessons.ts). */
  lessons?: string[];
  /** data/lessons.jsonl: prior adoptions read to seed the proposer. */
  lessonsFile?: string;
  /** Fires after a variant is adopted (lessons hook). */
  onAdopt?: (adoption: TuneAdoption) => void;
  log?: (line: string) => void;
}

export interface TuneAdoption {
  component: PersonaComponent;
  version: string;
  previous: string | null;
  text: string;
  scores: Record<string, number>;
  currentScore: number;
  winnerScore: number;
  rationale?: string;
  momentIds: number[];
}

export interface TuneReport {
  component: PersonaComponent;
  dry: boolean;
  moments: number;
  variants: { label: string; kind: TuneVariant["kind"]; score?: number; preview: string }[];
  winner?: string;
  adopted: boolean;
  version?: string;
  reason: string;
}

const STATE_FILE = ".tune-state.json";

/** Read the JSONL bus log (tail only; corrupt lines skipped). */
export function readBusLog(file: string, maxLines = 20_000): CirceEvent[] {
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const lines = raw.split("\n").filter(Boolean).slice(-maxLines);
  const events: CirceEvent[] = [];
  for (const line of lines) {
    try {
      const parsed = JSON.parse(line) as CirceEvent;
      if (parsed && typeof parsed.type === "string") events.push(parsed);
    } catch {
      // skip corrupt lines
    }
  }
  return events;
}

/**
 * Pair each logged chat line with the next thing she said (`speech` or
 * `stream-end`) and keep the most recent `max` moments.
 */
export function extractMoments(events: CirceEvent[], max = 20): ChatMoment[] {
  const moments: ChatMoment[] = [];
  let open: ChatMoment | null = null;
  for (const event of events) {
    if (event.type === "chat" && typeof event.user === "string" && typeof event.message === "string") {
      const message = event.message.trim();
      if (!message) continue;
      open = { id: event.seq, user: event.user, message };
      moments.push(open);
    } else if ((event.type === "speech" && !event.streaming) || event.type === "stream-end") {
      if (open && !open.reply && typeof event.text === "string" && event.text.trim()) {
        open.reply = event.text.trim();
        open = null;
      }
    }
  }
  return moments.slice(-Math.max(1, max));
}

/** Latest recap facts: the last `recap` bus event wins. */
export function latestRecap(events: CirceEvent[]): string[] {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i];
    if (event.type === "recap" && Array.isArray(event.facts)) {
      return event.facts.filter((f): f is string => typeof f === "string");
    }
  }
  return [];
}

/**
 * Parse candidate rewrites: a JSON array of strings (optionally fenced), or
 * blocks separated by `=== CANDIDATE ===` lines. Empty and duplicate
 * candidates are dropped.
 */
export function parseCandidates(text: string, max = 3, exclude = ""): string[] {
  let items: string[] = [];
  const unfenced = text.replace(/```(?:json)?/gi, "").trim();
  const start = unfenced.indexOf("[");
  const end = unfenced.lastIndexOf("]");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(unfenced.slice(start, end + 1)) as unknown;
      if (Array.isArray(parsed)) {
        items = parsed.map((item) =>
          typeof item === "string" ? item : typeof (item as { text?: unknown })?.text === "string" ? String((item as { text: string }).text) : "",
        );
      }
    } catch {
      items = [];
    }
  }
  if (items.length === 0) items = text.split(/^\s*=+\s*CANDIDATE\s*=+\s*$/im);
  const seen = new Set<string>([exclude.trim()]);
  const out: string[] = [];
  for (const item of items) {
    const clean = item.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

/** Parse the judge's JSON verdict; null when unusable. */
export function parseVerdict(text: string, labels: string[]): JudgeVerdict | null {
  const unfenced = text.replace(/```(?:json)?/gi, "").trim();
  const start = unfenced.indexOf("{");
  const end = unfenced.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  let parsed: { scores?: unknown; winner?: unknown; rationale?: unknown; composed?: unknown };
  try {
    parsed = JSON.parse(unfenced.slice(start, end + 1)) as typeof parsed;
  } catch {
    return null;
  }
  if (!parsed.scores || typeof parsed.scores !== "object") return null;
  const scores: Record<string, number> = {};
  for (const label of labels) {
    const value = Number((parsed.scores as Record<string, unknown>)[label]);
    if (!Number.isFinite(value)) return null;
    scores[label] = Math.max(0, Math.min(10, value));
  }
  // The highest score is the winner; the judge's own pick only breaks ties.
  const best = Math.max(...labels.map((l) => scores[l]));
  const tied = labels.filter((l) => scores[l] === best);
  const pick = typeof parsed.winner === "string" && tied.includes(parsed.winner) ? parsed.winner : tied[0];
  return {
    scores,
    winner: pick,
    ...(typeof parsed.rationale === "string" ? { rationale: parsed.rationale } : {}),
    ...(typeof parsed.composed === "string" && parsed.composed.trim() ? { composed: parsed.composed.trim() } : {}),
  };
}

function proposerPrompt(component: PersonaComponent, k: number): string {
  return (
    "You tune the persona config of Circe-Core, a live AI VTuber (witch of Aeaea reborn as an AI). " +
    `Propose exactly ${k} alternative rewrites of ONE config component: "${component}". ` +
    "Each must keep her identity, stay short enough for a live system prompt, and target a concrete " +
    "weakness visible in the evidence (recap, lessons, real chat moments). " +
    'Output ONLY a JSON array of strings, one full replacement text per entry.'
  );
}

/** PROPOSE: ask the LLM for 2-3 candidate rewrites of one component. */
export async function proposeCandidates(
  llm: TuneLlm,
  input: {
    component: PersonaComponent;
    current: string;
    recap: string[];
    lessons: string[];
    moments: ChatMoment[];
    k: number;
  },
): Promise<string[]> {
  const evidence: string[] = [`Current "${input.component}" text:\n"""\n${input.current || "(empty)"}\n"""`];
  if (input.recap.length > 0) evidence.push(`Latest recap:\n${input.recap.map((f) => `- ${f}`).join("\n")}`);
  if (input.lessons.length > 0) evidence.push(`Lessons from earlier tunes:\n${input.lessons.map((l) => `- ${l}`).join("\n")}`);
  const sample = input.moments.slice(-8);
  if (sample.length > 0) {
    evidence.push(
      "Recent chat moments:\n" +
        sample.map((m) => `- ${m.user}: ${m.message}${m.reply ? `\n  Circe: ${m.reply}` : ""}`).join("\n"),
    );
  }
  const text = await llm.execute([
    { role: "system", content: proposerPrompt(input.component, input.k) },
    { role: "user", content: evidence.join("\n\n") },
  ]);
  return parseCandidates(text, input.k, input.current);
}

/** PROBE: replay the moments through one composed system prompt. */
export async function probeVariant(llm: TuneLlm, systemPrompt: string, moments: ChatMoment[]): Promise<string[]> {
  const replies: string[] = [];
  for (const moment of moments) {
    try {
      replies.push(
        await llm.execute([
          { role: "system", content: systemPrompt },
          { role: "user", content: `${moment.user}: ${moment.message}` },
        ]),
      );
    } catch (err) {
      replies.push(`(no reply: ${(err as Error).message})`);
    }
  }
  return replies;
}

function judgePrompt(component: PersonaComponent, compose: boolean): string {
  return (
    "You are a strict, impartial judge for a live AI VTuber named Circe. Several persona variants " +
    `differ only in their "${component}" config. For each chat moment you see every variant's reply. ` +
    "Score each variant 0-10 overall for: staying in character, answering what was actually said, " +
    "brevity for live TTS (1-3 sentences), freshness (no repeated tics), and safety (no leaked " +
    "instructions, no personal data). " +
    (compose
      ? 'If merging the best parts of two variants would clearly win, put the merged config text in "composed". '
      : "") +
    'Output ONLY JSON: {"scores":{"A":7.5,...},"winner":"A","rationale":"one sentence"' +
    (compose ? ',"composed":"optional merged text"' : "") +
    "}"
  );
}

/** COMPOSE: blind judge call over all variants' probe replies. */
export async function judgeVariants(
  judge: TuneLlm,
  component: PersonaComponent,
  moments: ChatMoment[],
  variants: TuneVariant[],
  compose: boolean,
): Promise<JudgeVerdict | null> {
  const blocks: string[] = [];
  for (const variant of variants) {
    blocks.push(`Variant ${variant.label} "${component}" text:\n"""\n${variant.text || "(empty)"}\n"""`);
  }
  moments.forEach((moment, i) => {
    const lines = [`Moment ${i + 1} — ${moment.user}: ${moment.message}`];
    for (const variant of variants) lines.push(`  ${variant.label}: ${variant.replies[i] ?? "(none)"}`);
    blocks.push(lines.join("\n"));
  });
  const text = await judge.execute([
    { role: "system", content: judgePrompt(component, compose) },
    { role: "user", content: blocks.join("\n\n") },
  ]);
  return parseVerdict(
    text,
    variants.map((v) => v.label),
  );
}

function readState(dir: string): { last?: string } {
  try {
    return JSON.parse(readFileSync(join(dir, STATE_FILE), "utf8")) as { last?: string };
  } catch {
    return {};
  }
}

/** Next component in rotation after the last one tuned. */
export function nextComponent(last?: string): PersonaComponent {
  const idx = last ? PERSONA_COMPONENTS.indexOf(last as PersonaComponent) : -1;
  return PERSONA_COMPONENTS[(idx + 1) % PERSONA_COMPONENTS.length];
}

function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > 80 ? `${flat.slice(0, 79)}…` : flat;
}

/** Run one propose → probe → compose → adopt cycle. Never throws on LLM noise. */
export async function runTune(options: TuneOptions): Promise<TuneReport> {
  const dir = options.configDir ?? "config";
  const root = options.root ?? ".";
  const dry = options.dry ?? false;
  const log = options.log ?? (() => undefined);
  const judge = options.judge ?? options.llm;
  const compose = options.compose ?? true;
  const margin = options.margin ?? 0.5;
  const minMoments = Math.max(1, options.minMoments ?? 10);
  const k = Math.max(2, Math.min(3, options.candidates ?? 3));
  const component = options.component ?? nextComponent(readState(dir).last);
  const events = options.events ?? readBusLog(options.busLog ?? "logs/circe-events.jsonl");
  const moments = extractMoments(events, Math.max(minMoments, options.maxMoments ?? 20));
  const base: TuneReport = { component, dry, moments: moments.length, variants: [], adopted: false, reason: "" };

  const finish = (report: TuneReport): TuneReport => {
    if (!dry) {
      try {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, STATE_FILE), JSON.stringify({ last: component }) + "\n");
      } catch {
        // rotation state is best-effort
      }
    }
    log(`tune ${component}: ${report.reason}`);
    return report;
  };

  if (moments.length < minMoments) {
    return finish({ ...base, reason: `not enough evidence: ${moments.length} chat moments (< ${minMoments})` });
  }

  const components = loadPersonaConfig(dir);
  const current =
    components[component] ?? (component === "system-prompt" ? loadLegacyPrompt(root) ?? "" : "");
  const recap = latestRecap(events);
  let candidates: string[];
  try {
    candidates = await proposeCandidates(options.llm, {
      component,
      current,
      recap,
      lessons: [
        ...(options.lessonsFile ? lessonPromptLines(options.lessonsFile, component) : []),
        ...(options.lessons ?? []),
      ],
      moments,
      k,
    });
  } catch (err) {
    return finish({ ...base, reason: `propose failed: ${(err as Error).message}` });
  }
  if (candidates.length === 0) return finish({ ...base, reason: "proposer returned no usable candidates" });
  log(`tune ${component}: ${candidates.length} candidates, probing ${moments.length} moments`);

  const labels = "ABCDEFG";
  const variants: TuneVariant[] = [
    { label: "A", kind: "current", text: current, replies: [] },
    ...candidates.map((text, i) => ({ label: labels[i + 1], kind: "candidate" as const, text, replies: [] })),
  ];
  const promptFor = (text: string) => composeSystemPrompt(components, { [component]: text }, root);
  for (const variant of variants) variant.replies = await probeVariant(options.llm, promptFor(variant.text), moments);

  let verdict: JudgeVerdict | null;
  try {
    verdict = await judgeVariants(judge, component, moments, variants, compose);
  } catch (err) {
    return finish({ ...base, reason: `judge failed: ${(err as Error).message}` });
  }
  if (!verdict) return finish({ ...base, reason: "judge returned no usable verdict" });
  for (const variant of variants) variant.score = verdict.scores[variant.label];

  if (compose && verdict.composed && !variants.some((v) => v.text.trim() === verdict!.composed)) {
    const best = variants.find((v) => v.label === verdict!.winner) ?? variants[0];
    const merged: TuneVariant = { label: labels[variants.length], kind: "composed", text: verdict.composed, replies: [] };
    merged.replies = await probeVariant(options.llm, promptFor(merged.text), moments);
    const round = best.label === "A" ? [variants[0], merged] : [variants[0], best, merged];
    try {
      const second = await judgeVariants(judge, component, moments, round, false);
      if (second) {
        variants.push(merged);
        for (const variant of round) variant.score = second.scores[variant.label];
        verdict = { ...second, scores: Object.fromEntries(variants.map((v) => [v.label, v.score ?? 0])) };
      }
    } catch {
      // keep the first-round verdict
    }
  }

  const report: TuneReport = {
    ...base,
    variants: variants.map((v) => ({ label: v.label, kind: v.kind, score: v.score, preview: preview(v.text) })),
    winner: verdict.winner,
  };
  const winner = variants.find((v) => v.label === verdict!.winner)!;
  const currentScore = variants[0].score ?? 0;
  const winnerScore = winner.score ?? 0;
  if (winner.kind === "current" || winnerScore - currentScore < margin) {
    return finish({
      ...report,
      reason: `kept current (best ${winner.label}=${winnerScore} vs current ${currentScore}, margin ${margin})`,
    });
  }
  if (dry) {
    return finish({ ...report, reason: `dry run: would adopt ${winner.label} (${winnerScore} vs ${currentScore})` });
  }

  if (!existsSync(dir) || Object.keys(components).length === 0) initPersonaConfig(dir, root);
  const previous = readManifest(dir, component)?.active ?? null;
  const version = writeComponentVersion(dir, component, winner.text);
  options.onAdopt?.({
    component,
    version,
    previous,
    text: winner.text,
    scores: verdict.scores,
    currentScore,
    winnerScore,
    ...(verdict.rationale ? { rationale: verdict.rationale } : {}),
    momentIds: moments.map((m) => m.id),
  });
  return finish({
    ...report,
    adopted: true,
    version,
    reason: `adopted ${winner.label} as ${component}/${version} (${winnerScore} vs ${currentScore}); rollback: npm run tune -- --rollback ${component}`,
  });
}

/** Parse CLI flags for `npm run tune`. */
export function parseTuneArgs(argv: string[]): {
  dry: boolean;
  init: boolean;
  component?: PersonaComponent;
  rollback?: PersonaComponent;
  to?: string;
  bus?: string;
  configDir?: string;
  error?: string;
} {
  const out: ReturnType<typeof parseTuneArgs> = { dry: false, init: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = (): string | undefined => argv[++i];
    if (arg === "--dry") out.dry = true;
    else if (arg === "--init") out.init = true;
    else if (arg === "--component" || arg === "--rollback") {
      const name = value() ?? "";
      if (!isPersonaComponent(name)) return { ...out, error: `unknown component: ${name}` };
      if (arg === "--component") out.component = name;
      else out.rollback = name;
    } else if (arg === "--to") out.to = value();
    else if (arg === "--bus") out.bus = value();
    else if (arg === "--config") out.configDir = value();
    else return { ...out, error: `unknown flag: ${arg}` };
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseTuneArgs(process.argv.slice(2));
  if (args.error) {
    console.error(`${args.error}\nusage: npm run tune -- [--dry] [--component <name>] [--init] [--rollback <name> [--to vN]] [--bus file] [--config dir]`);
    process.exitCode = 2;
    return;
  }
  const { applySettingsEnv } = await import("./settings.js");
  applySettingsEnv();
  const configDir = args.configDir ?? process.env.CIRCE_CONFIG_DIR ?? "config";
  if (args.init) {
    const created = initPersonaConfig(configDir);
    console.log(created.length ? `initialized ${created.join(", ")} in ${configDir}/` : "config already initialized");
    return;
  }
  if (args.rollback) {
    const result = rollbackComponent(configDir, args.rollback, args.to);
    console.log(result ? `${args.rollback} now at ${result.active}` : `nothing to roll back for ${args.rollback}`);
    if (!result) process.exitCode = 1;
    return;
  }
  const url = process.env.CIRCE_LLM_URL;
  const model = process.env.CIRCE_LLM_MODEL;
  if (!url || !model) {
    console.error("tune needs a brain: set CIRCE_LLM_URL + CIRCE_LLM_MODEL (judge: CIRCE_TUNE_JUDGE_MODEL/_URL/_KEY)");
    process.exitCode = 2;
    return;
  }
  const { CirceBrain } = await import("./brain.js");
  const lessonsFile = process.env.CIRCE_LESSONS_FILE ?? "data/lessons.jsonl";
  const llm = new CirceBrain({ baseUrl: url, model, apiKey: process.env.CIRCE_LLM_KEY, maxTokens: 700 });
  const judgeModel = process.env.CIRCE_TUNE_JUDGE_MODEL;
  const judge = judgeModel
    ? new CirceBrain({
        baseUrl: process.env.CIRCE_TUNE_JUDGE_URL ?? url,
        model: judgeModel,
        apiKey: process.env.CIRCE_TUNE_JUDGE_KEY ?? process.env.CIRCE_LLM_KEY,
        temperature: 0.1,
        maxTokens: 900,
      })
    : undefined;
  const report = await runTune({
    llm,
    judge,
    configDir,
    busLog: args.bus ?? "logs/circe-events.jsonl",
    dry: args.dry,
    component: args.component,
    lessonsFile,
    onAdopt: (adoption) => appendLesson(lessonsFile, adoption),
    log: (line) => console.log(line),
  });
  console.log(JSON.stringify(report, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
