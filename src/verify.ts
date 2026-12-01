import { pathToFileURL } from "node:url";
import { checkAll, markStale, readLedger, refreshLedger, writeLedger } from "./invariants.js";

/**
 * `npm run verify` — run the bounded invariant models and check
 * verify/ledger.tsv. Entries whose covered source changed are marked stale
 * (written back to the ledger) until `npm run verify -- --update` re-verifies
 * and re-stamps them. Exits 1 on any violation or stale/missing entry.
 */
export function runVerify(argv: string[], root = ".", ledgerFile = "verify/ledger.tsv", log = console.log): number {
  const results = checkAll();
  let failed = false;
  for (const result of results) {
    const status = result.violations.length === 0 ? "ok" : "VIOLATED";
    log(`${status.padEnd(8)} ${result.model} (${result.states} states${result.complete ? "" : ", truncated"})`);
    for (const v of result.violations) {
      failed = true;
      log(`         ${v.invariant}: trace ${JSON.stringify(v.trace)} -> ${JSON.stringify(v.state)}`);
    }
  }
  if (argv.includes("--update")) {
    const entries = refreshLedger(results, root);
    writeLedger(ledgerFile, entries);
    log(`ledger updated: ${entries.length} entries`);
    return failed || entries.some((e) => e.status !== "ok") ? 1 : 0;
  }
  const entries = markStale(readLedger(ledgerFile), root);
  if (entries.length === 0) {
    log(`no ledger at ${ledgerFile}; run npm run verify -- --update`);
    return 1;
  }
  writeLedger(ledgerFile, entries);
  for (const entry of entries) {
    if (entry.status !== "ok") failed = true;
    log(`ledger   ${entry.status.padEnd(8)} ${entry.invariant} (${entry.source})`);
  }
  if (entries.some((e) => e.status === "stale")) log("stale entries: re-check, then npm run verify -- --update");
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = runVerify(process.argv.slice(2));
}
