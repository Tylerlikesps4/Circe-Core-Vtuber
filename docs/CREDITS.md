# Credits

The harness/Aether upgrade borrows **ideas only** from the projects below; no
code was copied. Each project keeps its own license and copyright.

| Project | License | Idea borrowed | Where it landed |
|---|---|---|---|
| [google-research/harness2](https://github.com/google-research/harness2) | Apache-2.0 | Propose → probe → compose self-improvement loop over versioned harness components, judge-gated adoption, evidence-only memory, invariant ledger | `src/tune.ts`, `config/` components in `src/persona.ts` |
| [DeadInternetStudios/100x-engineer-skill](https://github.com/DeadInternetStudios/100x-engineer-skill) | MIT | "Prove it, don't hope it": explicit invariants with exhaustive checks over small state spaces, evidence before claims | `src/invariants.ts`, `src/verify.ts`, evidence-only recaps |
