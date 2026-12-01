/**
 * Shown vs spoken text (idea credit: Open-LLM-VTuber, which keeps a display
 * text for captions separate from the text sent to TTS; the "make it
 * speakable" pre-pass idea is from moeru-ai/airi). Written fresh for Circe.
 *
 * - `display`: what captions/OBS show (stage directions, [tags] and inner
 *   thoughts kept, unless `displayThoughts: false`).
 * - `spoken`: what TTS reads. Stripped of `[emotion]` tags, `*actions*`,
 *   `(asides)` and `<think>` blocks, then run through `makeSpeakable` so
 *   symbols, money, math, URLs and emoji read naturally.
 *
 * `[tags]` are returned so the runtime can feed them to the emotion tracker
 * as cues (the `*marker*` parser never sees square brackets).
 */
export interface SpeakableState {
  /** Inside an unclosed <think> block (carries across streamed sentences). */
  inThink: boolean;
}

export interface SpeakableOptions {
  /** Keep (aside) parentheticals out of TTS (default true). */
  stripAsides?: boolean;
  /** Keep inner thoughts in the display text (default true). */
  displayThoughts?: boolean;
}

export interface SpeakableSplit {
  display: string;
  spoken: string;
  /** `[happy]`-style tags in order, lowercased, without brackets. */
  tags: string[];
  /** Inner-thought text that was kept out of speech. */
  thoughts: string[];
}

const THINK_OPEN = /<(think|thinking|thought|inner)>/i;
const THINK_CLOSE = /<\/(think|thinking|thought|inner)>/i;
/** Short bracket tags: [happy], [sighs softly], [emotion: smug]. Not [links](..). */
const TAG_RE = /\[([A-Za-z][A-Za-z _:'-]{0,30})\](?!\()/g;
const MD_LINK_RE = /\[([^\]]+)\]\((?:https?:\/\/|www\.)[^)\s]*\)/g;
const ACTION_RE = /\*([^*]+)\*/g;
const ASIDE_RE = /\s*\(([^()]*)\)/g;

function squash(text: string): string {
  return text
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\s+([,.!?…])/g, "$1")
    .replace(/^[\s,]+/, "")
    .trim();
}

/** Split thoughts out of `text`; `state` tracks an open <think> across calls. */
export function stripThoughts(
  text: string,
  state: SpeakableState = { inThink: false },
): { text: string; thoughts: string[] } {
  let rest = text;
  let out = "";
  const thoughts: string[] = [];
  while (rest.length > 0) {
    if (state.inThink) {
      const close = THINK_CLOSE.exec(rest);
      const body = close ? rest.slice(0, close.index) : rest;
      if (body.trim()) thoughts.push(body.trim());
      if (!close) return { text: out, thoughts };
      state.inThink = false;
      rest = rest.slice(close.index + close[0].length);
    } else {
      const open = THINK_OPEN.exec(rest);
      if (!open) {
        out += rest;
        break;
      }
      out += rest.slice(0, open.index);
      state.inThink = true;
      rest = rest.slice(open.index + open[0].length);
    }
  }
  return { text: out, thoughts };
}

/** Split one reply (or one streamed sentence) into display and spoken text. */
export function splitShownSpoken(
  text: string,
  options: SpeakableOptions = {},
  state: SpeakableState = { inThink: false },
): SpeakableSplit {
  if (typeof text !== "string") return { display: "", spoken: "", tags: [], thoughts: [] };
  const { text: noThoughts, thoughts } = stripThoughts(text, state);
  const tags: string[] = [];
  let spoken = noThoughts.replace(MD_LINK_RE, "$1");
  spoken = spoken.replace(TAG_RE, (_m, tag: string) => {
    tags.push(tag.trim().toLowerCase());
    return " ";
  });
  spoken = spoken.replace(ACTION_RE, " ");
  if (options.stripAsides !== false) spoken = spoken.replace(ASIDE_RE, " ");
  spoken = makeSpeakable(squash(spoken));
  let display: string;
  if (options.displayThoughts === false) {
    display = squash(noThoughts);
  } else {
    // Inner thoughts stay visible in captions, shown as (parentheticals).
    display = squash(text.replace(/<\/?(?:think|thinking|thought|inner)>/gi, (m) => (m.startsWith("</") ? ")" : "(")));
  }
  return { display, spoken, tags, thoughts };
}

const EMOJI_RE = /(?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:\uFE0F|\u200D|[\u{1F3FB}-\u{1F3FF}]|\p{Extended_Pictographic})*/gu;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/gi;

function dollars(amount: string, suffix: string): string {
  const unit = suffix ? suffix.toLowerCase() : "";
  const scale = unit === "k" ? " thousand" : unit === "m" ? " million" : unit === "b" ? " billion" : "";
  const plural = amount === "1" && !scale ? "dollar" : "dollars";
  return `${amount}${scale} ${plural}`;
}

/**
 * Make common symbols speakable: URLs → "a link", emoji stripped, `$5` → "5
 * dollars", `50%` → "50 percent", `20°C` → "20 degrees Celsius", `2^3` → "2
 * to the power of 3", `2+2=4` → "2 plus 2 equals 4", `&` → "and", `~5` →
 * "about 5", stray tildes (her sing-song `Master~`) dropped.
 */
export function makeSpeakable(text: string): string {
  let out = text;
  out = out.replace(URL_RE, "a link");
  out = out.replace(EMOJI_RE, "");
  out = out.replace(/\$\s?(\d[\d,]*(?:\.\d+)?)(?:([kKmMbB])\b)?/g, (_m, n: string, s: string | undefined) => dollars(n, s ?? ""));
  out = out.replace(/(\d)\s?%/g, "$1 percent");
  out = out.replace(/(\d)\s?°\s?([CF])\b/g, (_m, n: string, u: string) => `${n} degrees ${u === "C" ? "Celsius" : "Fahrenheit"}`);
  out = out.replace(/(\d)\s?°/g, "$1 degrees");
  out = out.replace(/(\d+(?:\.\d+)?)\s?\^\s?(-?\d+(?:\.\d+)?)/g, (_m, a: string, b: string) =>
    b === "2" ? `${a} squared` : b === "3" ? `${a} cubed` : `${a} to the power of ${b}`,
  );
  out = out.replace(/(\d)\s?\+\s?(?=\d)/g, "$1 plus ");
  out = out.replace(/(\d)\s?[×]\s?(?=\d)/g, "$1 times ");
  out = out.replace(/(\d)\s?÷\s?(?=\d)/g, "$1 divided by ");
  out = out.replace(/\s?(?<![=!<>])=(?!=)\s?/g, " equals ");
  out = out.replace(/\s?&\s?/g, " and ");
  out = out.replace(/(^|\s)~\s?(?=\d)/g, "$1about ");
  out = out.replace(/#(\d+)/g, "number $1");
  out = out.replace(/(\d)\s?\+(?!\d)/g, "$1 plus");
  out = out.replace(/~+/g, "");
  return out.replace(/[ \t]{2,}/g, " ").replace(/\s+([,.!?…])/g, "$1").trim();
}
