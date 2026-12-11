import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import EmbeddedPostgres from "embedded-postgres";
import { pushSchema } from "drizzle-kit/api";
import { db, getPool } from "../src/db";
import * as schema from "../src/db/schema";
import { activateRule, pauseRule, upsertRuleSpec } from "../src/lib/ruleService";
import { sanitizeRuleSpec } from "../src/lib/ruleEngine";
import { PaperBroker } from "../src/lib/broker";
import { getQuote, getCandlesWithFallback } from "../src/lib/marketData";
import { startMicroService } from "../src/lib/microExecutor";

test("Gemeinsames Paper-Portfolio: Migration, konkurrierende Autoren, parallele Worker und Wiederanlauf", async t => {
  const dir = mkdtempSync(path.join(tmpdir(), "shared-paper-"));
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));
  const pg = new EmbeddedPostgres({ databaseDir: path.join(dir, "pg"), port, user: "postgres", password: "postgres",
    persistent: false, onLog() {}, onError() {} });
  const saved = { ...process.env };
  try {
    await pg.initialise();
    await pg.start();
    Object.assign(process.env, {
      DATABASE_URL: `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`, PAPER_MODE: "synthetic",
      STARTING_EQUITY: "10000", PAPER_HISTORY_DIR: dir, AUDIT_SPOOL_DIR: path.join(dir, "audit"),
    });
    const pool = getPool();
    const { agents, missions, positions, proposals, tradeRules, ruleExecutions, tradeJournal, orderIntents,
      riskConfig, equitySnapshots, killSwitches, auditLog, regimeSnapshots } = schema;
    await (await pushSchema({ agents, missions, positions, proposals, tradeRules, ruleExecutions, tradeJournal,
      orderIntents, riskConfig, equitySnapshots, killSwitches, auditLog, regimeSnapshots }, db)).apply();
    // Eine Altinstallation mit einer bestehenden Buchung nachstellen.
    await pool.query(`alter table order_intents drop column execution_key;
      insert into order_intents(symbol,side,qty,status) values ('SPY','LONG',1,'FILLED')`);
    const migration = readFileSync("drizzle/2026-12-08_paper_execution_key.sql", "utf8");
    await pool.query(migration);
    await pool.query(migration);
    assert.equal((await pool.query("select execution_key from order_intents where symbol='SPY'")).rows[0].execution_key, null);

    const validated = sanitizeRuleSpec({ name: "Gemeinsame Strategie", symbol: "BTC",
      condition: { logic: "all", conditions: [{ field: "price", op: "gt", value: 1 }] },
      action: { side: "LONG", riskBudgetPct: 0.01, maxPositionPct: 0.1, stopLossPct: 2, takeProfitRR: 2 },
      window: { timeframe: "5m", cooldownMinutes: 1, maxExecutionsPerDay: 3 } });
    assert.ok(validated.ok);
    const initial = await upsertRuleSpec(validated.spec, "user:anna", null, "MANUAL", null);
    assert.ok(initial.rule);
    assert.ok((await activateRule(initial.rule.id, "user:anna")).ok);
    const drafts = await Promise.all(["anna", "bert"].map((id, i) => upsertRuleSpec({
      ...validated.spec, name: id, window: { ...validated.spec.window, cooldownMinutes: 2 + i },
    }, `user:${id}`, null, "MANUAL", initial.rule!.id)));
    assert.deepEqual(drafts.map(d => d.rule!.version).sort(), [2, 3]);
    const activation = await Promise.all(drafts.map(d => activateRule(d.rule!.id, "user:anna")));
    assert.equal(activation.filter(a => a.ok).length, 1);
    const winner = activation.find(a => a.ok)!;
    assert.ok(winner.ok);
    assert.equal((await pauseRule(winner.rule.id, "user:bert", "veraltete Revision")).ok, false);

    const candles = await getCandlesWithFallback("BTC", "5m", 40);
    assert.equal(candles.source, "synthetic");
    assert.equal(candles.candles[1].time - candles.candles[0].time, 300_000);
    const bar = candles.candles.at(-1)!.time;
    const runWorker = async (timestamp = bar) => {
      const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx",
        "tests/fixtures/sharedPaperWorker.ts", winner.rule.id, String(timestamp)], { timeout: 30_000 });
      return JSON.parse(stdout.trim().split("\n").at(-1)!);
    };
    const concurrent = await Promise.all([runWorker(), runWorker()]);
    assert.deepEqual(concurrent.map(r => r.status).sort(), ["BLOCKED", "TRIGGERED"], JSON.stringify(concurrent));
    await pool.query("update positions set status='CLOSED' where rule_id=$1", [winner.rule.id]);
    const retry = await runWorker();
    assert.equal(retry.reason, "BROKER:ALREADY_EXECUTED");
    const nextBar = await runWorker(bar + 300_000);
    assert.equal(nextBar.reason, "BROKER:RULE_COOLDOWN");
    for (const table of ["positions", "rule_executions"]) {
      assert.equal((await pool.query(`select count(*)::int as n from ${table} where rule_id=$1`, [winner.rule.id])).rows[0].n, 1);
    }
    assert.equal((await pool.query("select count(*)::int as n from order_intents where execution_key is not null")).rows[0].n, 1);
    assert.equal((await pool.query("select count(*)::int as n from equity_snapshots where trigger='TRADE'")).rows[0].n, 1);

    // Nach dem Restart liest der reguläre Worker den Trigger-Zähler sowie lokale Seed-Kerzen.
    const http = t.mock.method(globalThis, "fetch", () => { throw new Error("Externes HTTP"); });
    const ws = t.mock.method(globalThis, "WebSocket", () => { throw new Error("Externer WebSocket"); });
    const worker = await startMicroService();
    try {
      assert.equal(worker.status().feed?.name, "simulator");
      assert.equal(worker.status().seed.failed, 0);
      assert.ok(worker.status().series.every(series => series.candles >= 25));
      await new Promise(resolve => setTimeout(resolve, 600));
      assert.ok(worker.status().ticksProcessed > 0);
      assert.equal(worker.status().executions, 0);
    } finally {
      await worker.stop();
    }
    assert.equal(http.mock.callCount(), 0);
    assert.equal(ws.mock.callCount(), 0);

    // Ein Fehler nach dem simulierten Fill muss auch den RAM-Ledger zurückrollen.
    const broker = new PaperBroker(10_000);
    const { price } = await getQuote("ETH");
    const order = { symbol: "ETH", side: "LONG" as const, qty: 100 / price, riskNotional: 100, stopLoss: price * 0.98 };
    await assert.rejects(broker.submitAtomic(order, { executionKey: "test:rollback",
      persistPosition: async () => { throw new Error("Buchungsabbruch"); } }), /Buchungsabbruch/);
    assert.equal(broker.openPositions, 0);
    assert.ok(Math.abs(broker.freeCash - 10_000) < 0.01);
    assert.equal((await pool.query("select * from order_intents where execution_key='test:rollback'")).rowCount, 0);
  } finally {
    if (process.env.DATABASE_URL !== saved.DATABASE_URL) await getPool().end();
    await pg.stop();
    rmSync(dir, { recursive: true, force: true });
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
  }
});
