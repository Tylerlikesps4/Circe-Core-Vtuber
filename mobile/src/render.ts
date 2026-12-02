// Turns a raw (possibly still streaming) Circe reply into what the chat card shows and what
// TTS speaks. Pure logic, no imports, so scripts/test-render.mjs can run it under plain Node.
//
//  - control tokens ("/REMEMBERED.", "/remember …" echoes) never reach the screen or the voice
//  - *stage directions* become one action line ("nods, smugs, tilts head") and mood cues;
//    asterisk pairs that obviously wrap speech (odd/misaligned asterisks) are put back as speech
//  - speech is segmented at sentence ends ( . ! ? … + space/end ) or explicit [emotion] tags only;
//    fragments under MIN_SEGMENT chars merge into a neighbour
//
// v0.3.2 fixes: actions were glued together ("nodsnodssmugs…"), replies were chopped into
// mid-sentence chips, and "/REMEMBERED." leaked into the bubble and the voice.

/* ---------------- cues (moved from expression.ts so this file stays import-free) ---------------- */

export interface Cue {
  marker: string;
  kind: "vocal" | "gesture";
  expression: string;
  mood: string;
  intensity: number;
}

type Def = { expression: string; mood: string; intensity: number };
const V: Record<string, Def> = {};
const add = (words: string[], d: Def) => words.forEach((w) => (V[w] = d));
add(["giggle", "giggles"], { expression: "joy", mood: "playful", intensity: 0.8 });
add(["laugh", "laughs"], { expression: "joy", mood: "playful", intensity: 0.9 });
add(["chuckle", "chuckles"], { expression: "joy", mood: "playful", intensity: 0.7 });
add(["pout", "pouts"], { expression: "pout", mood: "playful", intensity: 0.7 });
add(["smug", "smugs"], { expression: "smug", mood: "mischievous", intensity: 0.8 });
add(["smirk", "smirks"], { expression: "smug", mood: "mischievous", intensity: 0.7 });
add(["sigh", "sighs"], { expression: "tired", mood: "deadpan", intensity: 0.5 });
add(["gasp", "gasps"], { expression: "surprised", mood: "surprised", intensity: 0.9 });
add(["hum", "hums"], { expression: "thoughtful", mood: "calm", intensity: 0.4 });
add(["yawn", "yawns"], { expression: "tired", mood: "sleepy", intensity: 0.6 });

function inferMood(marker: string): string {
  const t = marker.toLowerCase();
  if (/(smile|grin|mischiev|tease|wink|smirk|giggl|playful)/.test(t)) return "playful";
  if (/(lean|tilt|step|reach|raise|gesture)/.test(t)) return "attentive";
  if (/(wave|bow|nod|point)/.test(t)) return "warm";
  if (/(sigh|tired|slump|rub|yawn)/.test(t)) return "deadpan";
  if (/(shake|frown|narrow|glare|pout)/.test(t)) return "displeased";
  return "neutral";
}

export function classifyMarker(marker: string): Cue {
  const v = V[marker.toLowerCase()];
  if (v) return { marker, kind: "vocal", ...v };
  return { marker, kind: "gesture", expression: "gesture", mood: inferMood(marker), intensity: 0.6 };
}

/* ---------------- control tokens ---------------- */

/** Lines/tokens like "/REMEMBERED." and echoed slash commands ("/remember she likes tea"). */
export function stripControl(text: string): string {
  return text
    .split("\n")
    .filter((line) => {
      const l = line.trim();
      if (/^\/[A-Z_]+\.?$/.test(l)) return false; // /REMEMBERED.  /DONE
      if (/^\/[A-Za-z_]+(?:[:\s].*)?$/.test(l)) return false; // /remember …, /note: …
      return true;
    })
    .join("\n")
    .replace(/(^|[\s(])\/[A-Z][A-Z_]{2,}\.?(?=[\s).,!?]|$)/g, "$1") // inline "/REMEMBERED." tokens
    .replace(/(^|[\s(])\[\/?[A-Z][A-Z_]{2,}\](?=\s|$)/g, "$1"); // [REMEMBERED]-style control tags
}

/**
 * The user's "/remember …" command (case-insensitive, "/remember: …" too). Returns the note text
 * ("" when nothing follows) or null when the message is not a remember command.
 */
export function parseRemember(text: string): string | null {
  const m = /^\s*\/remember\b[:\s]*([\s\S]*)$/i.exec(text);
  return m ? m[1].trim() : null;
}

/** In a streaming prefix, hide a trailing line that might still become a control token. */
function holdPartialControl(text: string): string {
  const i = text.lastIndexOf("\n");
  const last = text.slice(i + 1).trimStart();
  return /^\/\S*$/.test(last) ? text.slice(0, i + 1) : text;
}

/* ---------------- actions ---------------- */

const FIRST_PERSON = /\b(I|I'm|I'd|I'll|I've|my|me|mine|myself|we|us|our)\b/;
const SPEECHY = /[.!?…—–;:"“”]|\.\.\./;
const ACTION_VERBS = new Set(
  "nods nod smiles smile grins grin giggles giggle laughs laugh chuckles chuckle pouts pout smugs smug smirks smirk sighs sigh gasps gasp hums hum yawns yawn tilts tilt leans lean winks wink waves wave bows bow points point shrugs shrug blushes blush beams beam gestures gesture twirls twirl stretches stretch huffs huff snorts snort squeals squeal claps clap blinks blink glances glance looks look rolls roll crosses cross taps tap snaps snap raises raise narrows narrow frowns frown shakes shake hugs hug bounces bounce spins spin preens preen flips flip adjusts adjust".split(
    " ",
  ),
);

/** Normalise one stage direction: whitespace, "nodsnods" → "nods", "nods nods" → "nods". */
export function cleanAction(a: string): string {
  return a
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b([A-Za-z]{3,})\1\b/g, "$1")
    .replace(/\b(\w+)(?:\s+\1\b)+/gi, "$1")
    .replace(/^[,\s]+|[,\s]+$/g, "");
}

/** Does text between asterisks read like a stage direction ("tilts head with a smile")? */
export function looksLikeAction(s: string, strict = false): boolean {
  const t = s.trim();
  if (!t || t.length > 60) return false;
  const words = t.split(/\s+/);
  if (words.length > 8) return false;
  if (SPEECHY.test(t) || FIRST_PERSON.test(t)) return false;
  if (!strict) return true;
  // Text outside asterisks only counts as an action when it opens with a lowercase action verb.
  const w = words[0];
  return /^[a-z]/.test(w) && (ACTION_VERBS.has(w) || (/^[a-z]{3,}s$/.test(w) && !/(ss|us|is)$/.test(w) && words.length <= 4));
}

/** Join distinct actions for display: dedupes consecutive repeats, ", " between them. */
export function joinActions(actions: string[]): string {
  const out: string[] = [];
  for (const a of actions.map(cleanAction)) {
    if (a && a.toLowerCase() !== out[out.length - 1]?.toLowerCase()) out.push(a);
  }
  return out.join(", ");
}

/* ---------------- speech joining + segmentation ---------------- */

/** Append a piece of speech, adding a space where two pieces would otherwise touch. */
function joinSpeech(acc: string, piece: string): string {
  if (!piece) return acc;
  if (!acc) return piece;
  if (/\s$/.test(acc) || /^\s/.test(piece) || /^[,.!?…;:)\]'’”"]/.test(piece)) return acc + piece;
  return acc + " " + piece;
}

function squash(text: string): string {
  return text
    .replace(/\s+/g, " ")
    .replace(/\s+([,.!?…;:])/g, "$1")
    .replace(/^[\s,]+/, "")
    .trim();
}

export interface Segment {
  /** mood from the stage direction or [tag] inside/just before the sentence, else "neutral" */
  emotion: string;
  text: string;
}

export interface Rendered {
  /** full speech text (what TTS reads), no actions/control tokens */
  speech: string;
  /** distinct stage directions in order, cleaned */
  actions: string[];
  /** actions joined with ", " for the card header */
  actionLine: string;
  cues: Cue[];
  segments: Segment[];
}

export const MIN_SEGMENT = 25;
const TAG_RE = /\[([A-Za-z][A-Za-z _:'-]{0,30})\](?!\()/g;

interface Mark {
  at: number;
  mood: string;
  tag: boolean; // explicit [emotion] tag: forces a segment break
}

/** Sentence spans of `speech` (trimmed), breaking at . ! ? … + space/end and at forced offsets. */
function sentenceSpans(speech: string, breaks: number[]): { start: number; end: number }[] {
  const cuts = new Set<number>(breaks.filter((b) => b > 0 && b < speech.length));
  const re = /[.!?…]+["'”’)\]]*(?=\s|$)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(speech))) cuts.add(m.index + m[0].length);
  const sorted = [...cuts].sort((a, b) => a - b);
  const spans: { start: number; end: number }[] = [];
  let from = 0;
  for (const c of [...sorted, speech.length]) {
    let s = from;
    let e = c;
    while (s < e && /\s/.test(speech[s])) s++;
    while (e > s && /\s/.test(speech[e - 1])) e--;
    if (e > s) spans.push({ start: s, end: e });
    from = c;
  }
  return spans;
}

function buildSegments(speech: string, marks: Mark[], minLen = MIN_SEGMENT): Segment[] {
  const spans = sentenceSpans(
    speech,
    marks.filter((m) => m.tag).map((m) => m.at),
  );
  const segs = spans.map((sp) => {
    // a mark belongs to the first sentence that ends after it (an action right after
    // a sentence's full stop colours the next sentence)
    const mk = marks.find((m) => m.at < sp.end && m.at >= sp.start - 1) ?? null;
    return { start: sp.start, end: sp.end, emotion: mk?.mood ?? "", tagged: !!mk?.tag };
  });
  // carry marks that landed between spans
  for (const m of marks) {
    const owner = segs.find((s) => m.at < s.end);
    if (owner && !owner.emotion) owner.emotion = m.mood;
  }
  // merge fragments shorter than minLen into a neighbour (previous first, else next);
  // a span with no letters/digits ("✨", "…") always joins the sentence before it
  const merged: typeof segs = [];
  for (const s of segs) {
    const prev = merged[merged.length - 1];
    if (prev && !/[\p{L}\p{N}]/u.test(speech.slice(s.start, s.end))) {
      prev.end = s.end;
    } else if (prev && (s.end - s.start < minLen || prev.end - prev.start < minLen) && !(s.tagged && prev.end - prev.start >= minLen)) {
      prev.end = s.end;
      if (!prev.emotion) prev.emotion = s.emotion;
    } else merged.push({ ...s });
  }
  return merged.map((s) => ({ emotion: s.emotion || "neutral", text: squash(speech.slice(s.start, s.end)) })).filter((s) => s.text);
}

export interface RenderOptions {
  /** streaming prefix: hold back an unclosed *action and a half-typed control line */
  partial?: boolean;
  minSegment?: number;
}

/** Full render of one reply (raw model text, think-stripped). */
export function renderReply(raw: string, opts: RenderOptions = {}): Rendered {
  let text = stripControl(opts.partial ? holdPartialControl(raw) : raw);
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "$1"); // markdown bold is emphasis, not an action
  const parts = text.split("*");
  const starCount = parts.length - 1;
  if (starCount % 2 === 1) {
    // Unclosed last "*". While streaming it is an action still arriving, so hold it back.
    // At the end it is a stray asterisk: keep its text as an action only if it reads like one.
    const tail = parts.pop()!;
    if (!opts.partial) {
      if (looksLikeAction(tail)) parts.push(tail, "");
      else parts.push("", tail);
    }
  }
  // Which slots are actions? Inside-asterisk slots normally are (unless they plainly hold speech,
  // e.g. italic narration). When an inside slot is clearly a sentence AND an outside slot is clearly
  // a stage direction, the asterisks are misaligned ("nods*That's my Anu —*nods*So!…"): then every
  // slot, on either side, is judged by the strict test alone.
  const inside = parts.filter((p, i) => i % 2 === 1 && p.trim());
  const outside = parts.filter((p, i) => i % 2 === 0 && p.trim());
  const misaligned =
    inside.some((p) => SPEECHY.test(p) || FIRST_PERSON.test(p)) && outside.some((p) => looksLikeAction(p, true));
  let speech = "";
  const actions: string[] = [];
  const marks: Mark[] = [];
  parts.forEach((p, i) => {
    const isInside = i % 2 === 1;
    const isAction = misaligned ? looksLikeAction(p, true) : isInside && looksLikeAction(p);
    if (isAction) {
      const a = cleanAction(p);
      if (a) {
        actions.push(a);
        marks.push({ at: speech.replace(/\s+$/, "").length, mood: classifyMarker(a).mood, tag: false });
      }
      // keep a word boundary where the action was
      if (speech && !/\s$/.test(speech)) speech += " ";
      return;
    }
    // explicit [emotion] tags: mark + forced break, removed from the speech
    let piece = "";
    let last = 0;
    let m: RegExpExecArray | null;
    TAG_RE.lastIndex = 0;
    while ((m = TAG_RE.exec(p))) {
      piece += p.slice(last, m.index);
      last = m.index + m[0].length;
      const at = joinSpeech(speech, piece).length;
      marks.push({ at, mood: m[1].trim().toLowerCase().replace(/^emotion:\s*/, ""), tag: true });
    }
    piece += p.slice(last);
    speech = joinSpeech(speech, piece);
  });
  // squash, remapping mark offsets onto the squashed text
  const { text: clean, map } = squashWithMap(speech);
  const mapped = marks.map((m) => ({ ...m, at: map(m.at) }));
  const distinct: string[] = [];
  for (const a of actions) if (a.toLowerCase() !== distinct[distinct.length - 1]?.toLowerCase()) distinct.push(a);
  return {
    speech: clean,
    actions: distinct,
    actionLine: joinActions(distinct),
    cues: distinct.map(classifyMarker),
    segments: buildSegments(clean, mapped, opts.minSegment),
  };
}

/** squash() that also maps an offset in the input onto the output. */
function squashWithMap(s: string): { text: string; map: (i: number) => number } {
  // Char by char so offsets survive: collapse whitespace runs, drop space before punctuation, trim.
  const out: string[] = [];
  const pos: number[] = new Array(s.length + 1).fill(0);
  for (let i = 0; i < s.length; i++) {
    pos[i] = out.length;
    const c = s[i];
    if (/\s/.test(c)) {
      const next = s.slice(i).match(/^\s+(.?)/)!;
      if (out.length === 0 || out[out.length - 1] === " ") continue;
      if (/^[,.!?…;:]$/.test(next[1])) continue;
      out.push(" ");
    } else out.push(c);
  }
  pos[s.length] = out.length;
  const text = out.join("").replace(/\s+$/, "");
  return { text, map: (i) => Math.min(text.length, pos[Math.max(0, Math.min(s.length, i))]) };
}

/** Plain speech for TTS / captions. */
export function spokenText(raw: string): string {
  return renderReply(raw).speech;
}

/** One-line display for feeds (Remote): "*nods, smiles* That's my Anu — …" */
export function displayLine(raw: string): string {
  const r = renderReply(raw);
  return [r.actionLine ? `*${r.actionLine}*` : "", r.speech].filter(Boolean).join(" ");
}

/* ---------------- streaming TTS feed ---------------- */

/**
 * Emits finished segments of a growing reply exactly once each, using the same rules as the card:
 * a sentence is finished when its terminator is followed by more text; fragments under the minimum
 * wait for the next sentence; flush() emits what is left.
 */
export class SegmentFeed {
  private spoken = 0; // offset into the rendered speech
  private said = ""; // speech text already emitted (to re-anchor if the render shifts)
  private emit: (text: string, emotion: string) => void;
  private minSegment: number;
  constructor(emit: (text: string, emotion: string) => void, minSegment = MIN_SEGMENT) {
    this.emit = emit;
    this.minSegment = minSegment;
  }

  private anchor(speech: string): number {
    if (speech.startsWith(this.said)) return this.said.length;
    const tail = this.said.slice(-24);
    const i = tail ? speech.indexOf(tail) : -1;
    return i >= 0 ? i + tail.length : Math.min(this.spoken, speech.length);
  }

  update(raw: string) {
    const r = renderReply(raw, { partial: true, minSegment: 0 });
    this.take(r, false);
  }

  flush(raw: string) {
    this.take(renderReply(raw, { minSegment: 0 }), true);
  }

  reset() {
    this.spoken = 0;
    this.said = "";
  }

  private take(r: Rendered, final: boolean) {
    const speech = r.speech;
    this.spoken = this.anchor(speech);
    const rest = speech.slice(this.spoken);
    if (!rest.trim()) return;
    // sentences fully inside `rest`, rendered with no merging; we merge here so we never wait on the past
    const sub = renderReply(rest, { minSegment: 0 }).segments;
    const pieces: Segment[] = [];
    let buf: Segment | null = null;
    sub.forEach((s, i) => {
      const isLast = i === sub.length - 1;
      // the last sentence may still be growing unless it is final
      if (isLast && !final) return;
      buf = buf ? { emotion: buf.emotion === "neutral" ? s.emotion : buf.emotion, text: buf.text + " " + s.text } : { ...s };
      if (buf.text.length >= this.minSegment || (final && isLast)) {
        pieces.push(buf);
        buf = null;
      }
    });
    // emotion for the TTS piece comes from the full render (marks live there)
    for (const p of pieces) {
      const at = speech.indexOf(p.text, this.spoken);
      if (at < 0) continue;
      this.spoken = at + p.text.length;
      this.said = speech.slice(0, this.spoken);
      const owner = r.segments.find((s) => s.text.includes(p.text.slice(0, 12)));
      this.emit(p.text, owner?.emotion ?? p.emotion);
    }
  }
}
