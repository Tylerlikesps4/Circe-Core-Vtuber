# Credits

The harness/Aether upgrade borrows **ideas only** from the projects below; no
code was copied. Each project keeps its own license and copyright.

| Project | License | Idea borrowed | Where it landed |
|---|---|---|---|
| [google-research/harness2](https://github.com/google-research/harness2) | Apache-2.0 | Propose → probe → compose self-improvement loop over versioned harness components, judge-gated adoption, evidence-only memory, invariant ledger | `src/tune.ts`, `config/` components in `src/persona.ts` |
| [DeadInternetStudios/100x-engineer-skill](https://github.com/DeadInternetStudios/100x-engineer-skill) | MIT | "Prove it, don't hope it": explicit invariants with exhaustive checks over small state spaces, evidence before claims | `src/invariants.ts`, `src/verify.ts`, evidence-only recaps |
| [simota/agent-skills](https://github.com/simota/agent-skills) — Aether | MIT | Guard layer on both edges of the model (input sanitizing, output checks, schema-strict tool calls), latency budgets, fallback ladders, dry-run rehearsal | `src/shield.ts`, `src/latency.ts`, `src/fallback.ts`, `src/dryrun.ts` |
| [blader/napkin](https://github.com/blader/napkin) | MIT | A per-repo markdown file of corrections the agent reads every session and appends to as mistakes are caught | `src/napkin.ts`, `data/napkin.md` |
| [blader/humanizer](https://github.com/blader/humanizer) | MIT | Catalog of AI-writing tells (stock words, assistant-speak, filler) to strip from prose | `src/humanizer.ts` (deterministic rule list, not the skill text) |
| [DevelopersGlobal/ai-agent-skills](https://github.com/DevelopersGlobal/ai-agent-skills) | MIT | `prompt-injection-defense`, `ai-output-validation`, `error-handling` (graceful degradation), and `observability` skills: treat model input and output as untrusted, validate before acting, degrade instead of failing, measure first | `src/shield.ts`, `src/critic.ts`, `src/fallback.ts`, `src/latency.ts`, `src/decisions.ts` |

Implementation notes: every module above is original TypeScript written for
this repo against Node 22 built-ins (no new npm dependencies). The OBS bridge
follows the public obs-websocket 5.x protocol documentation.
