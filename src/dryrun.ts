import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { CirceRuntime } from "./runtime.js";
import type { CirceRuntimeOptions } from "./runtime.js";
import type { CirceEvent } from "./bus.js";
import { percentile } from "./latency.js";

/**
 * Dry-run mode (idea credit: Aether's rehearsal runs): replay a saved chat log
 * through the whole pipeline — shield → brain → speech critic → humanizer →
 * (no-op) TTS — with every live output off: no HTTP server, no VTube Studio,
 * no OBS, no chat adapters, TTS backend "none", logs in a temp dir. Prints
 * per-line latency and what the shield and critic did.
 *
 *   npm run dryrun -- logs/chat.jsonl            # uses CIRCE_LLM_* if set, else a stub brain
 *   npm run dryrun -- chat.jsonl --stub          # force the offline stub brain
 *
 * Each JSONL line: {"user":"alice","message":"hi"} (bus `chat` events and
 * {"user","text"} lines are accepted too).
 */
export interface DryRunLine {
  user: string;
  message: string;
}

export interface DryRunResult {
  index: number;
  user: string;
  message: string;
  blocked: boolean;
  shield: string[];
  reply?: string;
  error?: string;
  critic?: string;
  humanizer: string[];
  totalMs?: number;
  brainMs?: number;
}

export interface DryRunReport {
  results: DryRunResult[];
  replied: number;
  blocked: number;
  errors: number;
  p50: number;
  p95: number;
  critic: Record<string, number>;
}

/** Parse a chat log; malformed lines are skipped. */
export function parseChatLog(text: string): DryRunLine[] {
  const out: DryRunLine[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (obj.type !== undefined && obj.type !== "chat") continue;
      const user = typeof obj.user === "string" ? obj.user : "anon";
      const message = typeof obj.message === "string" ? obj.message : typeof obj.text === "string" ? obj.text : "";
      if (message.trim()) out.push({ user, message });
    } catch {
      // skip
    }
  }
  return out;
}

/** Offline brain double: answers in character without any network. */
export function stubFetch(): typeof fetch {
  let n = 0;
  return async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { messages?: { role: string; content: unknown }[] };
    const last = body.messages?.[body.messages.length - 1];
    const text = typeof last?.content === "string" ? last.content : "";
    const system = typeof body.messages?.[0]?.content === "string" ? (body.messages[0].content as string) : "";
    n++;
    const content = /check ONE line/.test(system)
      ? '{"pass": true}'
      : `*tilts head* (stub #${n}) You said "${text.slice(0, 60)}", piglet~`;
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
}

/** Replay `lines` through a fully offline runtime built from `options`. */
export async function runDryRun(
  lines: DryRunLine[],
  options: CirceRuntimeOptions,
  log: (line: string) => void = () => undefined,
): Promise<DryRunReport> {
  const dir = mkdtempSync(join(tmpdir(), "circe-dryrun-"));
  const runtime = new CirceRuntime({
    ...options,
    // every live output off, whatever the caller passed
    port: 0,
    logFile: join(dir, "events.jsonl"),
    tts: { backend: "none" },
    vtube: undefined,
    obs: undefined,
    twitch: undefined,
    youtube: undefined,
    bluesky: undefined,
    autopilot: undefined,
    vision: undefined,
    voice: undefined,
    voiceChat: undefined,
    gamer: undefined,
    memory: {},
    recap: undefined,
    ...(options.napkin ? { napkin: options.napkin } : {}),
  });
  const results: DryRunResult[] = [];
  let current: DryRunResult | null = null;
  const off = runtime.bus.on((event: CirceEvent) => {
    if (!current) return;
    if (event.type === "shield" && Array.isArray(event.flags)) current.shield.push(...(event.flags as string[]));
    else if (event.type === "speech-critic") current.critic = String(event.action);
    else if (event.type === "humanizer" && Array.isArray(event.fired)) current.humanizer.push(...(event.fired as string[]));
    else if (event.type === "latency") {
      current.totalMs = Number(event.totalMs);
      current.brainMs = Number(event.brainToFirstSentenceMs);
    }
  });
  try {
    for (let i = 0; i < lines.length; i++) {
      const { user, message } = lines[i];
      current = { index: i + 1, user, message, blocked: false, shield: [], humanizer: [] };
      const screened = runtime.screen("dryrun", user, message);
      if (screened === null) {
        current.blocked = true;
      } else {
        runtime.stream.pushChat(user, screened);
        try {
          const reply = await runtime.chat(`${user}: ${screened}`, {}, user);
          current.reply = reply.processed.speech;
        } catch (err) {
          current.error = (err as Error).message;
        }
      }
      results.push(current);
      log(formatResult(current));
    }
  } finally {
    current = null;
    off();
    await runtime.stop();
    rmSync(dir, { recursive: true, force: true });
  }
  const times = results.map((r) => r.totalMs).filter((t): t is number => typeof t === "number");
  const critic: Record<string, number> = {};
  for (const r of results) if (r.critic) critic[r.critic] = (critic[r.critic] ?? 0) + 1;
  return {
    results,
    replied: results.filter((r) => r.reply !== undefined).length,
    blocked: results.filter((r) => r.blocked).length,
    errors: results.filter((r) => r.error).length,
    p50: percentile(times, 50),
    p95: percentile(times, 95),
    critic,
  };
}

export function formatResult(r: DryRunResult): string {
  const head = `[${r.index}] ${r.user}: ${r.message.slice(0, 70)}`;
  const shield = r.shield.length ? ` | shield: ${[...new Set(r.shield)].join(",")}` : "";
  if (r.blocked) return `${head}\n     BLOCKED${shield}`;
  if (r.error) return `${head}\n     ERROR ${r.error}${shield}`;
  const timing = r.totalMs !== undefined ? ` | ${r.totalMs}ms (brain ${r.brainMs ?? "?"}ms)` : "";
  const critic = r.critic ? ` | critic: ${r.critic}` : "";
  const human = r.humanizer.length ? ` | humanizer: ${r.humanizer.join(",")}` : "";
  return `${head}\n  -> ${r.reply ?? ""}${timing}${shield}${critic}${human}`;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const file = args.find((a) => !a.startsWith("--"));
  if (!file) {
    console.error("usage: npm run dryrun -- <chatlog.jsonl> [--stub] [--no-shield]");
    process.exitCode = 2;
    return;
  }
  const { applySettingsEnv } = await import("./settings.js");
  applySettingsEnv();
  const lines = parseChatLog(readFileSync(file, "utf8"));
  const env = process.env;
  const live = !args.includes("--stub") && env.CIRCE_LLM_URL && env.CIRCE_LLM_MODEL;
  const brain = live
    ? { baseUrl: env.CIRCE_LLM_URL!, model: env.CIRCE_LLM_MODEL!, apiKey: env.CIRCE_LLM_KEY }
    : { baseUrl: "http://stub/v1", model: "stub", systemPrompt: "You are Circe.", fetchImpl: stubFetch() };
  const critic = env.CIRCE_SPEECH_CRITIC_MODEL
    ? live
      ? { baseUrl: env.CIRCE_SPEECH_CRITIC_URL ?? env.CIRCE_LLM_URL!, model: env.CIRCE_SPEECH_CRITIC_MODEL, apiKey: env.CIRCE_SPEECH_CRITIC_KEY ?? env.CIRCE_LLM_KEY }
      : { baseUrl: "http://stub/v1", model: "stub", fetchImpl: stubFetch() }
    : undefined;
  console.log(`dry run: ${lines.length} lines from ${file} (${live ? `brain ${env.CIRCE_LLM_MODEL}` : "stub brain"}, no live outputs)\n`);
  const report = await runDryRun(
    lines,
    {
      brain,
      ...(critic ? { speechCritic: critic } : {}),
      shield: args.includes("--no-shield") ? undefined : true,
      ...(env.CIRCE_HUMANIZER === "1" ? { humanizer: true } : {}),
      ...(env.CIRCE_FALLBACK === "1" ? { fallback: {} } : {}),
    },
    (line) => console.log(line),
  );
  console.log(
    `\n${report.replied} replied, ${report.blocked} blocked by shield, ${report.errors} errors | latency p50 ${report.p50}ms p95 ${report.p95}ms` +
      (Object.keys(report.critic).length ? ` | critic ${JSON.stringify(report.critic)}` : ""),
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
