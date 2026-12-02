# Circe-Core Android (v0.3.2)

## v0.3.2 — chat display fixes (Standalone + Remote feed)

- **Stage directions**: `*actions*` are shown as one italic line above the reply, joined with ", "
  and deduped ("*nods, smugs, tilts head*"), instead of being glued together
  ("nodsnodssmugstilts head…"). Replies whose asterisks are misaligned (no spaces around them, a
  missing opening `*`) are re-read so speech goes back into the sentence and only real stage
  directions become actions.
- **Whole-sentence chips**: each purple chip (`<emotion> · <text>`) is a full sentence: segments
  break only at `. ! ? …` followed by a space/end, or at an explicit `[emotion]` tag; never at a
  stream chunk, an em dash or a line break. Fragments under 25 characters merge into a neighbour.
  The emotion comes from the action or tag in/just before that sentence. TTS speaks the same
  segments, one queue item each.
- **No control tokens**: `/REMEMBERED.`-style tokens and echoed slash commands (`/remember …`) are
  stripped from the card, the Remote feed and TTS, and from earlier replies sent back to the model.
  `/remember` is now case-insensitive and accepts `/remember: …`, so it is saved locally instead of
  being sent to the model (which is what produced the echo).
- Pure logic in `src/render.ts`; tests: `npm run test:render` (or `npm test` for both suites, Node ≥ 22.18).
- versionCode 5.

## v0.3.1 — model fallback (Standalone)

- **Auto-retry + fallback**: on HTTP 429/502/503/504, a timeout (45 s with no bytes), or an
  OpenRouter error body with code 429/5xx (also when it arrives inside an HTTP 200 or mid-stream),
  Circe retries the same model once after a short backoff (`Retry-After` honored, capped at 3 s),
  then tries up to 5 fallback models once each, models from a different provider first. A plain
  network error (phone offline, PC unreachable) is retried once but not fallen back. 401/402/403
  stop immediately; a 400/404 from a fallback just skips to the next one. Gives up after ~2 min.
- **Fallback list**: OpenRouter uses the current free chat models from `/api/v1/models`
  (`:free`, ≥128K context first, known-good Gemma/Nemotron/ERNIE models first), cached 24 h;
  if the fetch fails, a built-in list (gemma-4-31b-it, gemma-4-26b-a4b-it, nemotron-3.5-super-vl,
  nemotron-3.5-lightning, ernie-5.5-flash-preview). Other presets (Ollama, OpenAI, Groq) only
  retry unless you enter a list. **Settings → Standalone brain → Auto-fallback** (on by default)
  and a per-preset text list (one model id per line, top to bottom).
- **Sticky for the session**: when a fallback answers, a small note appears above the composer
  ("↪ switched to gemma-4-31b-it (Nemotron overloaded)"). Tap it to go back to your default or
  make the new model your default; Settings shows the same. The saved default model never changes
  on its own, and changing model/preset in Settings ends the switch.
- **Friendly errors**: e.g. "Nvidia's free model is overloaded. Tried 5 others, all busy. Try again
  in a minute." with a **▸ details** expander holding the raw responses.
- Tests: `npm run test:fallback` (Node ≥ 22.18, pure logic in `src/fallback.ts`).
- versionCode 4.

## v0.3.0 — runtime status

- **Remote → Runtime** (new header button, Remote mode only): live view of the PC runtime,
  polled every 2 s while the screen is open and the app is in the foreground (stops when hidden;
  Pause/Resume button, pull to refresh).
  - **Speech arbiter** (`GET /arbiter`): who has the floor (source, priority, the line, playing vs
    synthesizing), the queue, granted/skipped/interrupted counters, and the latest arbiter
    skips/interrupts from the decision log. Shows "not enabled" when the runtime runs without
    `CIRCE_ARBITER` / `CIRCE_BARGE_IN` (the route 404s).
  - **Latency** (`GET /latency`): p50/p95 for total, chat→brain, brain→first sentence and
    first sentence→audio, the budget, over-budget flag and current max_tokens.
  - **Decisions** (`GET /decisions?limit=20`): why Circe acted unprompted, newest first.
  - Offline/timeout (4 s) and per-endpoint errors are shown inline; the Remote live feed stays
    connected while you look at Runtime.
- versionCode 3.

## v0.2.0 — voices

- **Settings → Voice**: pick any phone voice (English, HQ/network first), pitch
  and speed sliders, ▶ Test. A good English female Google voice is auto-picked
  on first launch when the phone has one.
- **PC neural voice** (works in Standalone and Remote): start the PC runtime with
  `CIRCE_HOST=0.0.0.0 CIRCE_TTS=edge-tts CIRCE_TTS_VOICE=en-US-AriaNeural`
  (see the root README "/tts speech gateway"), set **PC host:port**, turn on
  **PC neural voice**. Each finished sentence is fetched from `/tts` and played
  in order; if the PC is unreachable the phone voice is used (retried after 30s).
- **Remote → 🔈 on phone**: plays the runtime's speech on the phone (add
  `CIRCE_TTS_PLAY=0` on the PC if you don't want it on the PC speakers too).
- **OpenRouter preset**: quick-pick chips for free models (`:free`).


Expo + React Native companion app with two modes:

- **Remote** – connects to the Circe runtime on your PC over LAN. Start the runtime with
  `CIRCE_HOST=0.0.0.0` (optional `CIRCE_PORT`, default 8788) and enter `PC-IP:8788` in Settings.
  Uses `GET /events` (SSE live feed), `GET /mana` (mana meter), `POST /ask` (Circe answers through
  her full reply pipeline), `POST /chat` (viewer-style chat), and `POST /cue` (fire an expression).
- **Standalone** – Circe runs on the phone with the bundled `SYSTEM_PROMPT.md` persona against any
  OpenAI-compatible endpoint (presets: PC Ollama over LAN, OpenRouter, OpenAI, Groq). Streaming replies,
  on-device chat history, `/remember …` memory notes, Android TTS, stage directions shown as an action line and each sentence as an `<emotion> · <text>` chip.

API keys are stored in `expo-secure-store` only. Cleartext HTTP is allowed for LAN hosts.

Build: push a tag `circe-android-v*` (or run the workflow manually) — see `.github/workflows/android.yml`.
The APK is signed with `keystore/debug.p12` (password `android`, alias `androiddebugkey`) so later builds
install over earlier ones. It is a debug-grade key: fine for sideloading, not for a store.
