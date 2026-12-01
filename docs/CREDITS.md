# Credits

The harness/Aether and Tier 1 voice-flow upgrades borrow **ideas only** from the projects below; no
code was copied. Each project keeps its own license and copyright.

| Project | License | Idea borrowed | Where it landed |
|---|---|---|---|
| [google-research/harness2](https://github.com/google-research/harness2) | Apache-2.0 | Propose → probe → compose self-improvement loop over versioned harness components, judge-gated adoption, evidence-only memory, invariant ledger | `src/tune.ts`, `config/` components in `src/persona.ts` |
| [DeadInternetStudios/100x-engineer-skill](https://github.com/DeadInternetStudios/100x-engineer-skill) | MIT | "Prove it, don't hope it": explicit invariants with exhaustive checks over small state spaces, evidence before claims | `src/invariants.ts`, `src/verify.ts`, evidence-only recaps |
| [simota/agent-skills](https://github.com/simota/agent-skills) — Aether | MIT | Guard layer on both edges of the model (input sanitizing, output checks, schema-strict tool calls), latency budgets, fallback ladders, dry-run rehearsal | `src/shield.ts`, `src/latency.ts`, `src/fallback.ts`, `src/dryrun.ts` |
| [blader/napkin](https://github.com/blader/napkin) | MIT | A per-repo markdown file of corrections the agent reads every session and appends to as mistakes are caught | `src/napkin.ts`, `data/napkin.md` |
| [blader/humanizer](https://github.com/blader/humanizer) | MIT | Catalog of AI-writing tells (stock words, assistant-speak, filler) to strip from prose | `src/humanizer.ts` (deterministic rule list, not the skill text) |
| [MIO-456/Lumi_Nox](https://github.com/MIO-456/Lumi_Nox) | MIT | One speech floor; every voice line requests it with a queue / drop / interrupt policy | `src/arbiter.ts` |
| [emqnuele/projectBEA](https://github.com/emqnuele/projectBEA) | MIT | Batch input until a quiet gap, one batch = one turn; barge-in that tells the model how far it got | `src/batcher.ts`, barge-in in `src/runtime.ts` |
| [Open-LLM-VTuber/Open-LLM-VTuber](https://github.com/Open-LLM-VTuber/Open-LLM-VTuber) | see its LICENSE (MIT-based) | Separate display text (captions) from the text sent to TTS | `src/speakable.ts` |
| [moeru-ai/airi](https://github.com/moeru-ai/airi) | MIT | A pre-TTS pass that makes symbols and markup speakable | `makeSpeakable` in `src/speakable.ts` |
| [varsian/ghost](https://github.com/varsian/ghost) | Apache-2.0 | Drive the mouth from the volume envelope of the audio actually playing, clock-aligned with buffering and smoothing | `src/envelope.ts` |
| [shinshin86/aituber-onair — @aituber-onair/manneri](https://github.com/shinshin86/aituber-onair) | MIT | Detect conversational ruts (repeated topics/phrases) and nudge the model out of them | `src/manneri.ts` (native rewrite, no npm dependency) |
| [DevelopersGlobal/ai-agent-skills](https://github.com/DevelopersGlobal/ai-agent-skills) | MIT | `prompt-injection-defense`, `ai-output-validation`, `error-handling` (graceful degradation), and `observability` skills: treat model input and output as untrusted, validate before acting, degrade instead of failing, measure first | `src/shield.ts`, `src/critic.ts`, `src/fallback.ts`, `src/latency.ts`, `src/decisions.ts` |

Implementation notes: every module above is original TypeScript written for
this repo against Node 22 built-ins (no new npm dependencies). The OBS bridge
follows the public obs-websocket 5.x protocol documentation.
