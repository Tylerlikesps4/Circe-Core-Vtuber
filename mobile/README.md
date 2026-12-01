# Circe-Core Android (v0.3.0)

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
  on-device chat history, `/remember …` memory notes, Android TTS, and `*marker*` cues shown as mood chips.

API keys are stored in `expo-secure-store` only. Cleartext HTTP is allowed for LAN hosts.

Build: push a tag `circe-android-v*` (or run the workflow manually) — see `.github/workflows/android.yml`.
The APK is signed with `keystore/debug.p12` (password `android`, alias `androiddebugkey`) so later builds
install over earlier ones. It is a debug-grade key: fine for sideloading, not for a store.
