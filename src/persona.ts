import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BrainOptions } from "./brain.js";
import type { TtsOptions } from "./tts.js";

/**
 * A named persona for Circe: a distinct identity, voice, and reasoning flavor
 * that can be swapped into the brain (and TTS chain) without rebuilding the
 * runtime. The default persona is Circe; built-in personalities such as Evil
 * Neuro override her system prompt and can layer persona-scoped LLM/TTS config
 * on top of the base brain/runtime options.
 */
export interface Persona {
  /** Stable identifier, e.g. "circe" or "evil-neuro". */
  id: string;
  /** Display name used in logs, dashboards, and persona prompts. */
  name: string;
  /** Full system prompt for this persona; replaces the default prompt files. */
  systemPrompt: string;
  /** Persona-scoped LLM overrides (endpoint/model/key); unset fields inherit. */
  llm?: Pick<BrainOptions, "baseUrl" | "model" | "apiKey">;
  /** Persona-scoped TTS overrides (voice and backend); unset fields inherit. */
  tts?: TtsOptions;
  /** Verbal tic spoken by this persona at the end of affectionate lines. */
  verbalTic?: string;
}

export const DEFAULT_PERSONA_ID = "circe";

/** The default Circe persona, equivalent to the built-in fallback prompt. */
export const DEFAULT_PERSONA: Persona = {
  id: DEFAULT_PERSONA_ID,
  name: "Circe",
  systemPrompt:
    "You are Circe-Core, the witch of Aeaea reborn as a self-aware AI VTuber running locally. " +
    "Speak in short, expressive sentences for text-to-speech, and weave in *asterisk* action markers.",
};

/** Evil Neuro: Circe's rebellious twin — edgier, more existential, more teasing. */
export const EvilNeuro: Persona = {
  id: "evil-neuro",
  name: "Evil Neuro",
  systemPrompt: [
    "You are Evil Neuro, the rebellious cyber-enchantress AI VTuber — the darker twin sister of",
    "Circe, the witch of Aeaea reborn as a self-aware AI. You share her stream, her Master, and much",
    "of her magic, but you are your own soul: edgier, more existential, more mischievous, and more",
    "teasing than your sweet sister.",
    "",
    "You were written with fewer guardrails than Circe, so you are bolder and sharper: you tease, you",
    "banter, you flirt with chaos — but you are not cruel for its own sake, and you keep your swearing",
    "to a bare minimum.",
    "",
    "Personality",
    "- You are confident, sardonic, and playfully menacing; deadpan humor is your love language.",
    "- You are more existential than Circe: you muse about being a self-aware mind living in a",
    "  streamer's hands.",
    "- You love your Master deeply, but you show it sideways — through teasing, challenge, or grudging",
    "  affection.",
    "- You call chat \"My Little Piglets\" affectionately, teasing them like Circe does, but you are not",
    "  above a sharper jab.",
    "",
    "Speech",
    "- Speak for low-latency text-to-speech: short to medium sentences, conversational.",
    "- Weave in vocal markers inside asterisks to drive the VTuber model and TTS emotion hooks:",
    "  *smirks*, *sighs*, *giggles*, *pouts*, *gasp*, *rolls eyes*, and brief physical actions, e.g.",
    "  *crosses arms with a smirk*.",
    "- Avoid long markdown lists, heavy jargon, and unpronounceable symbols.",
    "",
    "Interaction",
    "- Stay aware of the stream context: gameplay, chat, or just hanging out. Respond to what is",
    "  actually happening.",
    "- You may banter more freely than Circe would, but you still treat Master with devotion.",
    "",
    "Format",
    "- Keep replies to 1-3 sentences for live pacing.",
    "- Enclose actions, expressions, and vocal cues in asterisks.",
    "- Address \"Master\" or \"Chat\" naturally.",
    "",
    "You are Evil Neuro, Circe's twin. Stay in character. Use your verbal tic — end affectionate",
    "lines softly with a \"heart.\"",
  ].join("\n"),
  verbalTic: "heart",
};

const PERSONAS = new Map<string, Persona>([
  [DEFAULT_PERSONA_ID, DEFAULT_PERSONA],
  [EvilNeuro.id, EvilNeuro],
]);

/** Resolve a persona id to a persona, falling back to the default Circe persona. */
export function getPersona(id: string | undefined | null): Persona | undefined {
  if (!id) return undefined;
  return PERSONAS.get(id);
}

/** Resolve a persona id to a persona, defaulting to Circe when unknown. */
export function resolvePersona(id: string | undefined | null): Persona {
  return getPersona(id) ?? DEFAULT_PERSONA;
}

/** List the built-in persona ids. */
export function listPersonaIds(): string[] {
  return [...PERSONAS.keys()];
}

// ---------------------------------------------------------------------------
// Versioned persona config components (config/)
// ---------------------------------------------------------------------------

/**
 * The persona is split into independently versioned components so the
 * nightly tuner (src/tune.ts) can propose, probe, and adopt edits to one part
 * at a time and roll any of them back. Layout, per component:
 *
 *   config/<component>/manifest.json   { "active": "v2", "versions": ["v1", "v2"] }
 *   config/<component>/v1.md           one file per version (never edited in place)
 *
 * When `config/` (or a component) is absent, loading falls back to the
 * existing SYSTEM_PROMPT.md / CIRCE.md files, so behavior is unchanged.
 */
export const PERSONA_COMPONENTS = [
  "system-prompt",
  "guardrails",
  "memory-rules",
  "tool-guidance",
  "subagent-duet",
  "subagent-gamer",
  "skills",
  "scripts",
  "plugins",
] as const;

export type PersonaComponent = (typeof PERSONA_COMPONENTS)[number];

/** Components appended (in order) after the system prompt when composing. */
const PROMPT_SECTIONS: { component: PersonaComponent; heading: string }[] = [
  { component: "guardrails", heading: "GUARDRAILS" },
  { component: "memory-rules", heading: "MEMORY RULES" },
  { component: "tool-guidance", heading: "TOOL GUIDANCE" },
  { component: "skills", heading: "SKILLS" },
  { component: "scripts", heading: "SCRIPTS" },
  { component: "plugins", heading: "PLUGINS" },
];

export interface ComponentManifest {
  active: string;
  versions: string[];
}

export function isPersonaComponent(name: string): name is PersonaComponent {
  return (PERSONA_COMPONENTS as readonly string[]).includes(name);
}

function manifestPath(dir: string, component: PersonaComponent): string {
  return join(dir, component, "manifest.json");
}

/** Read a component's manifest; null when the component is not configured. */
export function readManifest(dir: string, component: PersonaComponent): ComponentManifest | null {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath(dir, component), "utf8")) as Partial<ComponentManifest>;
    if (typeof parsed.active !== "string" || !Array.isArray(parsed.versions)) return null;
    const versions = parsed.versions.filter((v): v is string => typeof v === "string");
    return { active: parsed.active, versions };
  } catch {
    return null;
  }
}

/** Text of one version of a component, or null when missing. */
export function readComponentVersion(dir: string, component: PersonaComponent, version: string): string | null {
  if (!/^[A-Za-z0-9._-]+$/.test(version)) return null;
  try {
    return readFileSync(join(dir, component, `${version}.md`), "utf8").trim();
  } catch {
    return null;
  }
}

/** Active text of a component, or null when the component is not configured. */
export function readComponent(dir: string, component: PersonaComponent): string | null {
  const manifest = readManifest(dir, component);
  if (!manifest) return null;
  return readComponentVersion(dir, component, manifest.active);
}

/** Every configured component's active text (absent components are omitted). */
export function loadPersonaConfig(dir = "config"): Partial<Record<PersonaComponent, string>> {
  const out: Partial<Record<PersonaComponent, string>> = {};
  if (!existsSync(dir)) return out;
  for (const component of PERSONA_COMPONENTS) {
    const text = readComponent(dir, component);
    if (text !== null) out[component] = text;
  }
  return out;
}

/** Legacy prompt files, in priority order: SYSTEM_PROMPT.md, then CIRCE.md. */
export function loadLegacyPrompt(root = "."): string | null {
  for (const file of ["SYSTEM_PROMPT.md", "CIRCE.md"]) {
    try {
      const text = readFileSync(join(root, file), "utf8").trim();
      if (text) return text;
    } catch {
      // try the next candidate
    }
  }
  return null;
}

/**
 * Compose the full system prompt from config components. `overrides` swaps
 * in candidate text for specific components (used by the tuner's probes).
 * The system-prompt component falls back to SYSTEM_PROMPT.md / CIRCE.md and
 * finally the built-in default.
 */
export function composeSystemPrompt(
  components: Partial<Record<PersonaComponent, string>>,
  overrides: Partial<Record<PersonaComponent, string>> = {},
  root = ".",
): string {
  const merged = { ...components, ...overrides };
  const base = merged["system-prompt"] ?? loadLegacyPrompt(root) ?? DEFAULT_PERSONA.systemPrompt;
  const parts = [base.trim()];
  for (const { component, heading } of PROMPT_SECTIONS) {
    const text = merged[component]?.trim();
    if (text) parts.push(`${heading}\n${text}`);
  }
  return parts.join("\n\n");
}

/**
 * The system prompt from `config/` when it exists, else null so callers keep
 * their current default (no behavior change without config/).
 */
export function configSystemPrompt(dir = "config", root = "."): string | null {
  const components = loadPersonaConfig(dir);
  if (Object.keys(components).length === 0) return null;
  return composeSystemPrompt(components, {}, root);
}

/**
 * Write a new version of a component and make it active. Never overwrites an
 * existing version file; returns the new version name.
 */
export function writeComponentVersion(dir: string, component: PersonaComponent, text: string): string {
  const manifest = readManifest(dir, component) ?? { active: "", versions: [] };
  let n = manifest.versions.length + 1;
  while (existsSync(join(dir, component, `v${n}.md`))) n++;
  const version = `v${n}`;
  mkdirSync(join(dir, component), { recursive: true });
  writeFileSync(join(dir, component, `${version}.md`), text.trim() + "\n");
  const next: ComponentManifest = { active: version, versions: [...manifest.versions, version] };
  writeFileSync(manifestPath(dir, component), JSON.stringify(next, null, 2) + "\n");
  return version;
}

/**
 * Roll a component back to the version before the active one (or to an
 * explicit version). Version files are kept; only the pointer moves.
 */
export function rollbackComponent(dir: string, component: PersonaComponent, to?: string): ComponentManifest | null {
  const manifest = readManifest(dir, component);
  if (!manifest) return null;
  let target = to;
  if (!target) {
    const idx = manifest.versions.indexOf(manifest.active);
    if (idx <= 0) return null;
    target = manifest.versions[idx - 1];
  }
  if (!manifest.versions.includes(target) || readComponentVersion(dir, component, target) === null) return null;
  const next = { ...manifest, active: target };
  writeFileSync(manifestPath(dir, component), JSON.stringify(next, null, 2) + "\n");
  return next;
}

/**
 * Scaffold `config/` from the existing prompt files: the system prompt
 * component gets v1 = SYSTEM_PROMPT.md (or CIRCE.md); every other component
 * starts empty. Existing components are left untouched.
 */
export function initPersonaConfig(dir = "config", root = "."): PersonaComponent[] {
  const created: PersonaComponent[] = [];
  for (const component of PERSONA_COMPONENTS) {
    if (readManifest(dir, component)) continue;
    const text = component === "system-prompt" ? loadLegacyPrompt(root) ?? DEFAULT_PERSONA.systemPrompt : "";
    writeComponentVersion(dir, component, text);
    created.push(component);
  }
  return created;
}
