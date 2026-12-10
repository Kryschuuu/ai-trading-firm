/** Separater Prozess mit eigenem Ledger und gesperrtem Internettransport. */
import { getPool } from "../../src/db";
import { getRule, rowToSpec } from "../../src/lib/ruleService";
import { buildSnapshotFromCandles, compileRuleSpec } from "../../src/lib/ruleEngine";
import { getCandles } from "../../src/lib/marketData";
import { createPaperRuleAdapter } from "../../src/lib/microExecutor";

async function main() {
  let netzaufrufe = 0;
  globalThis.fetch = async () => { netzaufrufe++; throw new Error("HTTP im Offline-Test"); };
  const rule = await getRule(process.argv[2]);
  if (!rule) throw new Error("Testregel fehlt");
  const spec = rowToSpec(rule);
  const candles = await getCandles(spec.symbol, spec.window.timeframe, 120);
  const snapshot = buildSnapshotFromCandles(spec.symbol, candles)!;
  snapshot.ts = Number(process.argv[3]);
  const result = await createPaperRuleAdapter().execute({ ruleId: rule.id, version: rule.version, spec,
    name: spec.name, compiled: compileRuleSpec(spec), snapshot, missionId: null, executionsToday: 0, evalMicros: 10 });
  if (netzaufrufe) throw new Error("Externer Kursabruf im Paper-Betrieb");
  console.log(JSON.stringify({ status: result.status, reason: result.reason }));
}

main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => getPool().end());
