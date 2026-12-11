/**
 * Broker-Abstraktionsschicht.
 *
 * Die Trading-Firma spricht NUR über dieses Interface mit dem Markt. Standard ist
 * PAPER-Modus (simulierte Fills mit konservativem Slippage). Echte Broker-Adapter
 * (Alpaca, IBKR, Binance, Kraken, dYdX) lassen sich hinter demselben Interface
 * einhängen, damit die Agenten-Schicht venue-unabhängig bleibt.
 */
import { newIntent, orderRequestHash, synchronousResult, qualityEnabled, type DecisionContext } from "../executionQuality/capture";
import { digest, QualityError, type Fill as QualityFill } from "../executionQuality/model";
import { insertQualityBatch } from "../executionQuality/transaction";
import { killSwitch, validateOrder, riskValidationReason, RISK_LIMITS } from "./riskGuard";
import { STATIC_PRICES, getQuoteSync, sanitizeSymbol } from "./marketData";
import { metricLabel, telemetry } from "./telemetry";
import { VENUE_CAPABILITIES } from "../brokers/capabilities";
import type {
  BrokerCapabilities,
  BrokerVenueId,
  EmergencyCancelResult,
  EmergencyCloseFill,
} from "../contracts/broker";
import type { MarketInstrument } from "../universe/types";
import { db } from "../db";
import { orderIntents, executionQualityIntents, executionQualityEvents, positions as positionsTable } from "../db/schema";
import { and, eq, sql } from "drizzle-orm";

/** Transaktions-Handle, wie es `db.transaction(async (tx) => …)` liefert. */
export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * H2: geworfen, wenn die DB-Reservierung (`order_intents`, partieller
 * UNIQUE-Index) eine zweite offene Position für dasselbe Symbol ablehnt,
 * obwohl der In-Memory-Guard sie erlaubt hatte. Signalisiert
 * `submitAtomic`, die In-Memory-Mutation zurückzunehmen (fail-closed).
 */
export class OrderIntentConflictError extends Error {
  constructor(public readonly symbol: string) {
    super(`POSITION_ALREADY_OPEN:${symbol}`);
    this.name = "OrderIntentConflictError";
  }
}

/**
 * Postgres-Fehlercode 23505 (unique_violation) unabhängig davon erkennen, ob
 * der Treiber ihn direkt oder unter `cause` (Drizzle wrapt pg-Fehler)
 * anhängt — beide Formen sind in freier Wildbahn beobachtet.
 */
function isUniqueViolation(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const direct = (e as { code?: unknown }).code;
  if (direct === "23505") return true;
  const cause = (e as { cause?: unknown }).cause;
  if (cause && typeof cause === "object" && (cause as { code?: unknown }).code === "23505") {
    return true;
  }
  return false;
}

/**
 * H2 FIX: exklusiver, DB-weiter Lock je Konto (`pg_advisory_xact_lock`).
 * Wird automatisch beim Commit/Rollback der Transaktion freigegeben — kein
 * manuelles Unlock nötig, kein Leak bei einem Crash mitten in `fn`.
 *
 * Eigenständig exportiert (nicht nur intern in `submitAtomic` verdrahtet),
 * damit andere Schreibpfade auf dasselbe Konto (z. B. ein künftiger
 * Live-Adapter) dieselbe Sperre nutzen können, statt eine zweite,
 * inkompatible Lock-Strategie zu erfinden.
 */
export async function withAccountLock<T>(
  account: string,
  fn: (tx: Tx) => Promise<T>
): Promise<T> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${account}))`);
    return fn(tx);
  });
}

/** Broker-Name = Adapter-Venue-ID (Task 02: dieselbe Whitelist, kein zweites Set). */
export type BrokerName = BrokerVenueId;

export type OrderSide = "LONG" | "SHORT";

export type Order = {
  symbol: string;
  side: OrderSide;
  /** Stückzahl / Kontraktgröße. */
  qty: number;
  limitPrice?: number;
  /** Stop-Loss als absoluter Preis. Pflicht (RISK_LIMITS.requireStopLoss). */
  stopLoss?: number;
  /** Take-Profit als absoluter Preis (optional, wird vom Monitor überwacht). */
  takeProfit?: number;
  /** Notional (qty * Preis) in Kontowährung — Basis der Guardrail-Prüfung. */
  riskNotional: number;
};

export type Fill = {
  orderId: string;
  symbol: string;
  side: OrderSide;
  qty: number;
  fillPrice: number;
  stopLoss: number | null;
  takeProfit: number | null;
  status: "FILLED" | "REJECTED";
  reason?: string;
  /** Abgezogene Gebühren in Kontowährung (Task 03, Fill-Simulator). */
  fees?: number;
  /** true, wenn der Fill nur teilweise ausgeführt wurde (Task 03). */
  partial?: boolean;
};

/** Ein Level-1-Quote (Bid/Ask) für die Ausführungs-Simulation. */
export interface LiveQuote {
  bid: number;
  ask: number;
  last: number;
  /** Relativer Spread (0.0004 = 4 bp). */
  spread: number;
  volume24h: number | null;
}

/** Ergebnis der Ausführungs-Simulation. */
export interface ExecutedFill {
  filledQty: number;
  fillPrice: number;
  fees: number;
  status: "FILLED" | "PARTIALLY_FILLED" | "REJECTED";
  reason?: string;
}

/**
 * Ausführungs-Adapter (Task 03). Wird vom Produktivpfad injiziert, damit
 * Fills aus echten Kursen (Modus B) durch den deterministischen Simulator
 * gehen (Gebühren, Spread, Slippage, Latenz, Partial Fills).
 */
export interface PaperExecutionAdapter {
  quoteProvider(symbol: string): LiveQuote | null;
  execute(order: Order, quote: LiveQuote): ExecutedFill;
  /** Optionale Exit-Gebühr in Kontowährung beim Schließen einer Position (ASA-01). */
  estimateCloseFee?(params: {
    symbol: string;
    side: OrderSide;
    qty: number;
    exitPrice: number;
  }): number;
}

export type PaperCloseAccounting = {
  fillPrice: number;
  fees: number;
  rawNetPnl: number;
  realizedPnl: number;
  cashDelta: number;
};

/**
 * Deterministische Close-Abrechnung des Paper-Ledgers (ASA-01).
 *
 * Gemeinsame Richtungs- und Gebührenformel für `PaperBroker.close()` und den
 * Fallback-Pfad in `src/lib/monitor.ts` (`applyExit`, falls eine fremderöffnete
 * Position nicht im lokalen RAM lag): kein stiller `0`-Fallback, exakte
 * Parität für `LONG`/`SHORT` sowie optionale Exit-Gebühren.
 */
export function computePaperClosePnl(params: {
  side: OrderSide;
  qty: number;
  entryPrice: number;
  exitPrice: number;
  exitFee?: number;
}): PaperCloseAccounting {
  const exitFee =
    typeof params.exitFee === "number" &&
    Number.isFinite(params.exitFee) &&
    params.exitFee > 0
      ? params.exitFee
      : 0;
  const direction = params.side === "LONG" ? 1 : -1;
  const rawGrossPnl = direction * params.qty * (params.exitPrice - params.entryPrice);
  const rawNetPnl = rawGrossPnl - exitFee;
  const realizedPnl = Number(rawNetPnl.toFixed(2));
  // Beim Öffnen bindet `submit()` für LONG wie SHORT `qty * entryPrice` vom Cash;
  // beim Schließen fließt dieses gebundene Kapital zuzüglich Netto-P&L zurück
  // (bei LONG ohne Gebühr identisch zu `qty * exitPrice`, bei SHORT richtungsrichtig).
  const cashDelta = params.qty * params.entryPrice + rawNetPnl;
  return {
    fillPrice: params.exitPrice,
    fees: exitFee,
    rawNetPnl,
    realizedPnl,
    cashDelta,
  };
}

export type HydratePosition = {
  symbol: string;
  side: OrderSide;
  qty: number;
  entryPrice: number;
  stopLoss?: number | null;
  takeProfit?: number | null;
  /**
   * GAP-02 (v1.42.0): kumuliertes Funding der Position (Kontosicht:
   * negativ = gezahlt, positiv = erhalten). Optional — fehlt/nicht endlich
   * → 0. Siehe src/lib/funding.ts (Vorzeichenkonvention).
   */
  fundingPaid?: number | null;
  /**
   * GAP-05 (v1.44.0): persistierter Trailing-Stop-Zustand. Optional —
   * fehlt → nicht bewaffnet (Verhaltensneutralität nach Neustart).
   */
  trailingStop?: number | null;
  trailingArmed?: boolean | null;
};

/**
 * Kursquelle: live (Binance/Yahoo, siehe marketData.ts) mit Cache und
 * statischem Fallback-Buch. Für den Hot-Path synchron lesbar.
 */
const paperPrices: Record<string, number> = STATIC_PRICES;

export function paperQuote(symbol: string): number | null {
  return getQuoteSync(symbol) ?? paperPrices[symbol.toUpperCase()] ?? null;
}

/**
 * Schutzebene (SL/TP) aus einer DB-Zeile sanitizen: null/NaN/≤0 → null.
 * Eine kaputte Schutzebene darf niemals still in den Broker-Zustand wandern.
 */
function sanitizeLevel(value: number | null | undefined): number | null {
  if (value == null) return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * GAP-02: kumuliertes Funding aus einer DB-Zeile sanitizen: null/NaN → 0.
 * Vorzeichen bleibt erhalten (Kontosicht: negativ = gezahlt) — nur kaputte
 * Zahlen werden neutralisiert, damit kein NaN ins Ledger sickert.
 */
function sanitizeFunding(value: number | null | undefined): number {
  if (value == null) return 0;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export class PaperBroker {
  readonly name: BrokerName = "PAPER";
  private cash: number;
  private readonly startEquity: number;
  private positions = new Map<
    string,
    {
      qty: number;
      side: OrderSide;
      entryPrice: number;
      stopLoss: number | null;
      takeProfit: number | null;
      /** GAP-02: kumuliertes Funding (Kontosicht: negativ = gezahlt). */
      fundingPaid: number;
      /** GAP-05: persistierter Trailing-Stop-Zustand. */
      trailingStop: number | null;
      trailingArmed: boolean;
    }
  >();
  private execution?: PaperExecutionAdapter;
  private hydrated = false;

  constructor(startEquity = 10000, execution?: PaperExecutionAdapter) {
    this.cash = startEquity;
    this.startEquity = startEquity;
    this.execution = execution;
  }

  /** true, sobald `hydrate()` oder `reconcileOpenPositions()` mindestens einmal lief. */
  get isHydrated(): boolean {
    return this.hydrated;
  }

  /** Injiziert den Ausführungs-Adapter (Task 03) — idempotent. */
  setExecution(execution?: PaperExecutionAdapter): void {
    this.execution = execution;
  }

  /** true, wenn ein Ausführungs-Adapter gesetzt ist. */
  hasExecution(): boolean {
    return this.execution !== undefined;
  }

  get openPositions(): number {
    return this.positions.size;
  }

  get startingEquity(): number {
    return this.startEquity;
  }

  get freeCash(): number {
    return this.cash;
  }

  /**
   * Equity = Cash + Marktwert aller offenen Positionen (Mark-to-Market).
   *
   * GAP-02 (v1.42.0): Funding fließt als echter Cashflow ein — `accrueFunding`
   * bucht direkt auf `this.cash` (wie Gebühren beim Fill), dieses Feld ist
   * damit funding-scharf OHNE Doppelzählung. Beim Hydraten ohne `cashHint`
   * (Legacy-Pfad) wird das kumulierte Funding offener Positionen explizit
   * nachgebucht, damit auch dieser Restore-Pfad funding-scharf ist.
   */
  get accountEquity(): number {
    let marketValue = 0;
    for (const [symbol, p] of this.positions) {
      const mark = paperQuote(symbol) ?? p.entryPrice;
      marketValue +=
        p.side === "LONG"
          ? p.qty * mark
          : p.qty * p.entryPrice - p.qty * (mark - p.entryPrice);
    }
    return this.cash + marketValue;
  }

  /**
   * GAP-02: Gesamtes kumuliertes Funding der OFFENEN Positionen (Kontosicht:
   * negativ = insgesamt gezahlt, positiv = insgesamt erhalten). Historisches
   * Funding geschlossener Positionen lebt in `positions.funding_paid` (DB).
   */
  get totalFundingPaid(): number {
    let sum = 0;
    for (const p of this.positions.values()) sum += p.fundingPaid;
    return Number(sum.toFixed(8));
  }

  /** Aktueller Drawdown gegenüber dem Startkapital (0.12 = 12 % im Minus). */
  get drawdownPct(): number {
    if (this.startEquity <= 0) return 0;
    return Math.max(0, (this.startEquity - this.accountEquity) / this.startEquity);
  }

  quote(symbol: string): number | null {
    return paperQuote(symbol);
  }

  getPosition(symbol: string) {
    const pos = this.positions.get(symbol.toUpperCase());
    if (!pos) return null;
    return { ...pos, symbol: symbol.toUpperCase() };
  }

  listPositions() {
    return [...this.positions.entries()].map(([symbol, p]) => ({
      symbol,
      side: p.side,
      qty: p.qty,
      entryPrice: p.entryPrice,
      stopLoss: p.stopLoss,
      takeProfit: p.takeProfit,
      lastPrice: paperQuote(symbol) ?? p.entryPrice,
      unrealizedPnl:
        (p.side === "LONG" ? 1 : -1) * p.qty * ((paperQuote(symbol) ?? p.entryPrice) - p.entryPrice),
      fundingPaid: p.fundingPaid,
      trailingStop: p.trailingStop,
      trailingArmed: p.trailingArmed,
    }));
  }

  /**
   * GAP-02 (v1.42.0): bucht Perpetual-Funding auf eine offene Position.
   *
   * Vorzeichen (Kontosicht, siehe src/lib/funding.ts): `funding` ist der
   * Cashflow — negativ = gezahlt (LONG bei positiver Rate), positiv = erhalten
   * (SHORT bei positiver Rate). Die Buchung wirkt sofort auf Cash (und damit
   * auf `accountEquity`), das kumulierte Funding steht je Position in
   * `fundingPaid` (und analog in `positions.funding_paid` in der DB).
   *
   * Rückgabe: der gebuchte Stand (inkl. neuem Kumulativwert) oder `null`,
   * wenn die Position nicht (mehr) existiert oder der Betrag nicht endlich
   * ist (fail-closed: keine NaN-Buchung ins Ledger).
   */
  accrueFunding(
    symbol: string,
    funding: number
  ): { symbol: string; funding: number; fundingPaid: number } | null {
    if (!Number.isFinite(funding)) return null;
    // Kanonisches Symbol (wie submitAtomic): DB-Zeilen tragen bereits die
    // kanonische Form, rohe Eingaben werden hier defensiv normalisiert.
    const key = sanitizeSymbol(symbol) ?? symbol.toUpperCase();
    const pos = this.positions.get(key);
    if (!pos) return null;
    pos.fundingPaid = Number((pos.fundingPaid + funding).toFixed(8));
    this.cash = Number((this.cash + funding).toFixed(8));
    return { symbol: key, funding: Number(funding.toFixed(8)), fundingPaid: pos.fundingPaid };
  }

  /**
   * Zustand aus der Datenbank wiederherstellen. Nötig, weil der Prozess (systemd
   * Restart, Deploy) neu startet, die Positionen aber in PostgreSQL persistent sind.
   *
   * KORRIGIERT (v1.1.0): Ohne `cashHint` wurde `this.cash = startEquity` gesetzt und
   * nur das Einstiegs-Notional offener Positionen abgezogen. Realisierte P&L aus
   * bereits GESCHLOSSENEN Trades (die in der DB stehen) ging dabei verloren — nach
   * einem Neustart zeigte das Depot wieder 10.000 € statt 10.200 €.
   *
   * Lösung: Der Aufrufer (engine.getBroker) übergibt den zuletzt persistenten
   * Cash-Stand aus equity_snapshots als `cashHint`. Fehlt er (frische DB, keine
   * Snapshots), wird auf die alte Berechnung zurückgefallen — konservativ, aber
   * korrekt für den Erststart.
   */
  hydrate(rows: HydratePosition[], opts?: { cashHint?: number }): void {
    // Nur plausible Zeilen übernehmen (defensive DB-Validierung).
    const valid = rows.filter(
      (r) =>
        sanitizeSymbol(r.symbol) !== null &&
        Number.isFinite(r.qty) && r.qty > 0 &&
        Number.isFinite(r.entryPrice) && r.entryPrice > 0 &&
        (r.side === "LONG" || r.side === "SHORT")
    );

    this.positions.clear();
    const hasCashHint =
      typeof opts?.cashHint === "number" &&
      Number.isFinite(opts.cashHint) &&
      opts.cashHint >= 0;
    if (hasCashHint) {
      this.cash = opts?.cashHint as number;
    } else {
      this.cash = this.startEquity;
      for (const r of valid) this.cash -= r.qty * r.entryPrice;
      // GAP-02 (v1.42.0): Ohne Snapshot-Cash-Hint wäre das kumulierte Funding
      // offener Positionen nach einem Neustart „verschwunden“ (Cash zu hoch).
      // Es wird nachgebucht — mit Kontosicht-Vorzeichen (negativ = gezahlt ⇒
      // Cash sinkt). Siehe src/lib/funding.ts.
      for (const r of valid) this.cash += sanitizeFunding(r.fundingPaid);
    }
    for (const r of valid) {
      const symbol = sanitizeSymbol(r.symbol);
      if (!symbol) continue;
      this.positions.set(symbol, {
        qty: r.qty,
        side: r.side,
        entryPrice: r.entryPrice,
        // KORRIGIERT (v1.5.2): SL/TP werden gesanitized übernommen (null/NaN/
        // ≤0 → null), damit der Broker-Zustand nach einem Neustart dieselbe
        // Wahrheit zeigt wie die Datenbank und keine kaputten Schutzebenen
        // still weitergereicht werden.
        stopLoss: sanitizeLevel(r.stopLoss),
        takeProfit: sanitizeLevel(r.takeProfit),
        fundingPaid: sanitizeFunding(r.fundingPaid),
        // GAP-05 (v1.44.0): Trailing-Stop-Zustand mithydratieren, damit das
        // Ledger nach einem Neustart denselben Stand zeigt wie die DB (kein
        // Memory-Only-Verlust). Der Monitor liest ihn ohnehin aus der DB-Zeile,
        // aber auch das Ledger soll ihn tragen (Konsistenz, siehe Exit-Mgmt).
        trailingStop: sanitizeLevel(r.trailingStop),
        trailingArmed: r.trailingArmed === true,
      });
    }
    this.hydrated = true;
  }

  /**
   * ASA-01: Inkrementelle Synchronisation des lokalen `PaperBroker`-RAM mit den
   * offenen Positionen in PostgreSQL (`positions` mit `status = 'OPEN'`).
   *
   * Im Gegensatz zu `hydrate()` überschreibt `reconcileOpenPositions()` den
   * laufenden `this.cash`-Stand NICHT mit einem potenziell veralteten
   * `equity_snapshots.cash`-Wert, sondern bucht exakt die Deltas zwischen
   * lokalem RAM und DB:
   *   - Neu in DB (durch Nachbarprozess geöffnet): übernimmt Position in
   *     `this.positions`, bindet `qty * entryPrice` vom Cash und übernimmt
   *     aufgelaufenes `fundingPaid`.
   *   - Nur im RAM (durch Nachbarprozess geschlossen): entfernt Position aus
   *     `this.positions` und gibt das gebundene Einstiegs-Notional zuzüglich
   *     des in der DB gebuchten `realizedPnl` (falls übergeben) frei.
   *   - In beiden vorhanden: aktualisiert SL/TP/Trailing/Funding-Deltas.
   */
  reconcileOpenPositions(
    rows: HydratePosition[],
    closedBySymbol?: ReadonlyMap<string, { realizedPnl: number; fundingPaid: number }>
  ): { adopted: string[]; removed: string[]; updated: string[] } {
    const dbMap = new Map<
      string,
      {
        qty: number;
        side: OrderSide;
        entryPrice: number;
        stopLoss: number | null;
        takeProfit: number | null;
        fundingPaid: number;
        trailingStop: number | null;
        trailingArmed: boolean;
      }
    >();

    for (const r of rows) {
      const symbol = sanitizeSymbol(r.symbol);
      if (
        !symbol ||
        !Number.isFinite(r.qty) ||
        r.qty <= 0 ||
        !Number.isFinite(r.entryPrice) ||
        r.entryPrice <= 0 ||
        (r.side !== "LONG" && r.side !== "SHORT")
      ) {
        continue;
      }
      dbMap.set(symbol, {
        qty: r.qty,
        side: r.side,
        entryPrice: r.entryPrice,
        stopLoss: sanitizeLevel(r.stopLoss),
        takeProfit: sanitizeLevel(r.takeProfit),
        fundingPaid: sanitizeFunding(r.fundingPaid),
        trailingStop: sanitizeLevel(r.trailingStop),
        trailingArmed: r.trailingArmed === true,
      });
    }

    const adopted: string[] = [];
    const removed: string[] = [];
    const updated: string[] = [];

    for (const [symbol, ramPos] of [...this.positions.entries()]) {
      if (dbMap.has(symbol)) continue;
      this.positions.delete(symbol);
      const closed = closedBySymbol?.get(symbol);
      if (closed && Number.isFinite(closed.realizedPnl)) {
        const fundingDelta = sanitizeFunding(closed.fundingPaid) - ramPos.fundingPaid;
        this.cash += ramPos.qty * ramPos.entryPrice + closed.realizedPnl + fundingDelta;
      } else {
        this.cash += ramPos.qty * ramPos.entryPrice - ramPos.fundingPaid;
      }
      removed.push(symbol);
    }

    for (const [symbol, dbPos] of dbMap.entries()) {
      const existing = this.positions.get(symbol);
      if (!existing) {
        this.positions.set(symbol, { ...dbPos });
        this.cash -= dbPos.qty * dbPos.entryPrice;
        this.cash += dbPos.fundingPaid;
        adopted.push(symbol);
        continue;
      }

      const coreChanged =
        existing.side !== dbPos.side ||
        Math.abs(existing.qty - dbPos.qty) > 1e-12 ||
        Math.abs(existing.entryPrice - dbPos.entryPrice) > 1e-9;

      if (coreChanged) {
        this.cash += existing.qty * existing.entryPrice - existing.fundingPaid;
        this.cash -= dbPos.qty * dbPos.entryPrice;
        this.cash += dbPos.fundingPaid;
        this.positions.set(symbol, { ...dbPos });
        updated.push(symbol);
        continue;
      }

      const fundingDelta = dbPos.fundingPaid - existing.fundingPaid;
      if (Math.abs(fundingDelta) > 1e-12) {
        this.cash += fundingDelta;
      }
      const metaChanged =
        Math.abs(fundingDelta) > 1e-12 ||
        existing.stopLoss !== dbPos.stopLoss ||
        existing.takeProfit !== dbPos.takeProfit ||
        existing.trailingStop !== dbPos.trailingStop ||
        existing.trailingArmed !== dbPos.trailingArmed;

      existing.stopLoss = dbPos.stopLoss;
      existing.takeProfit = dbPos.takeProfit;
      existing.fundingPaid = dbPos.fundingPaid;
      existing.trailingStop = dbPos.trailingStop;
      existing.trailingArmed = dbPos.trailingArmed;
      if (metaChanged) {
        updated.push(symbol);
      }
    }

    this.hydrated = true;
    return { adopted, removed, updated };
  }

  /**
   * H2 FIX (CRITICAL, v1.36.19): atomare Ausführungsschleuse über Prozesse
   * hinweg. `submit()` bleibt unverändert für Single-Process-/Test-Aufrufer
   * (Backtests, reine In-Memory-Instanzen ohne DB), aber JEDER Aufrufer mit
   * DB-Anbindung (Engine, Mikro-Executor, Approved-Proposal-Pfad) MUSS
   * `submitAtomic()` nutzen.
   *
   * Ablauf, alles in EINER Postgres-Transaktion:
   *   1. `pg_advisory_xact_lock(hashtext(account))` — exklusiv für das Konto,
   *      wird beim Commit/Rollback automatisch freigegeben. Zwei Prozesse,
   *      die gleichzeitig für dasselbe Konto einreichen, werden serialisiert
   *      (der zweite wartet, bis der erste committed/rollbacked hat).
   *   2. DB-Wahrheits-Check gegen `positions` (status='OPEN') für das Symbol.
   *      NOTWENDIG, weil der Advisory-Lock zwar Gleichzeitigkeit auflöst,
   *      aber nicht den veralteten In-Memory-Zustand eines zweiten Prozesses
   *      heilt: dieser hat sein `this.positions` ggf. VOR dem Commit des
   *      ersten Prozesses hydratisiert und würde den lokalen Guard sonst
   *      fälschlich bestehen (sein eigener Speicher zeigt "kein BTC offen",
   *      obwohl der andere Prozess es gerade geöffnet hat).
   *   3. In-Memory-Guard (`submit()`) — dieselben Regeln wie bisher, aber
   *      jetzt exklusiv UND erst nachdem Schritt 2 die DB-Wahrheit bestätigt hat.
   *   4. Erst bei Erfolg: `order_intents`-Reservierung (status=RESERVED) als
   *      DB-seitige, indexgestützte Zweitsicherung. Der partielle UNIQUE-
   *      Index (`symbol WHERE status='RESERVED'`) lehnt eine zweite offene
   *      Reservierung für dasselbe Symbol selbst dann ab, wenn zwei
   *      `submitAtomic`-Aufrufe (unwahrscheinlich, aber defensiv) zwischen
   *      Schritt 2 und dem Commit von Schritt 4 kollidieren — Defense in
   *      Depth, nicht der einzige Schutzwall.
   *   5. Guard-Ablehnung → `order_intents`-Zeile `REJECTED` (Audit-Spur);
   *      Erfolg → `FILLED`.
   *
   * `persistPosition` läuft in DERSELBEN Transaktion wie die Reservierung —
   * Reserve → Guard → Fill → Positions-Insert ist damit eine atomare Einheit,
   * nicht mehr "Broker mutiert im Speicher, DB-Schreiben folgt später".
   */
  async submitAtomic(
    order: Order,
    opts?: {
      account?: string;
      executionKey?: string;
      /** Unter der Kontosperre prüfen, bevor der RAM-Ledger einen Fill erhält. */
      beforeFill?: (tx: Tx) => Promise<string | void>;
      executionQuality?: DecisionContext;
      persistPosition?: (tx: Tx, fill: Fill) => Promise<void>;
    }
  ): Promise<Fill> {
    const account = opts?.account ?? "PAPER";
    const capture = qualityEnabled();
    const captureScope = process.env.EXECUTION_QUALITY_SCOPE;
    if (capture && (!captureScope || !/^[A-Za-z0-9_.-]{1,64}$/.test(captureScope))) throw new Error("MISSING_CAPTURE_SCOPE");
    const submittedAt = Date.now(), submittedMono = performance.now();
    let pendingFill: Fill | null = null;
    try {
      return await withAccountLock(account, async (tx) => {
        if (opts?.executionKey) {
          const [prior] = await tx.select({ id: orderIntents.id }).from(orderIntents)
            .where(and(eq(orderIntents.account, account), eq(orderIntents.executionKey, opts.executionKey))).limit(1);
          if (prior) return reject(order, "ALREADY_EXECUTED");
        }
        const qualityClientId=opts?.executionQuality ? `paper-${digest([captureScope,opts.executionQuality.id,order.symbol]).slice(0,40)}`:null;
        if (capture && qualityClientId) {
          const [prior]=await tx.select({payload:executionQualityIntents.payload}).from(executionQualityIntents).where(and(eq(executionQualityIntents.venue,"PAPER"),eq(executionQualityIntents.mode,"paper"),eq(executionQualityIntents.scope,captureScope!),eq(executionQualityIntents.clientOrderId,qualityClientId))).limit(1);
          if (prior) {
            if (prior.payload.requestHash !== orderRequestHash({...order,executionQuality:opts?.executionQuality})) throw new QualityError("SUBMISSION_CONFLICT");
            const events=await tx.select({payload:executionQualityEvents.payload}).from(executionQualityEvents).where(eq(executionQualityEvents.intentId,prior.payload.id)).limit(10001);
            if (events.length>10000) throw new QualityError("EVENT_LIMIT");
            const fills=events.map(e=>e.payload).filter((e):e is QualityFill=>e.kind === "fill");
            const qty=fills.reduce((sum,f)=>sum+f.quantity,0);
            if (!qty) return reject(order,"IDEMPOTENT_REJECT");
            telemetry.executionQuality.inc({result:"replayed"});
            return {orderId:fills[0].orderId,symbol:order.symbol,side:order.side,qty,fillPrice:fills.reduce((sum,f)=>sum+f.quantity*f.price,0)/qty,status:"FILLED",stopLoss:order.stopLoss ?? null,takeProfit:order.takeProfit ?? null,partial:qty<order.qty, ...(fills.every(f=>f.feeQuote !== null) ? {fees:fills.reduce((sum,f)=>sum+f.feeQuote!,0)}:{})};
          }
        }
        const captureResult = async (intentId: string, fill: Fill) => {
          if (!capture) return;
          const request = { ...order, orderIntentId: intentId, clientOrderId: qualityClientId ?? `paper-${intentId}`, executionQuality: opts?.executionQuality };
          const batch = newIntent(request, "PAPER", "paper", captureScope!, submittedAt);
          // Link the exact order_intents PK, not a second independent intent identity.
          batch.intent.id = intentId;
          batch.events = batch.events.map(e => ({...e,intentId}));
          await insertQualityBatch(tx, synchronousResult(batch, { ...fill, feesQuote: fill.fees ?? null }, Date.now(), performance.now()-submittedMono));
        };
        // 2) DB-Wahrheit VOR dem In-Memory-Guard prüfen. `positions` ist die
        //    einzige Tabelle, die ein ANDERER Prozess tatsächlich committet
        //    hat, sobald er `submitAtomic` für dasselbe Symbol erfolgreich
        //    durchlaufen hat (siehe `persistPosition` unten, läuft in
        //    DERSELBEN Transaktion wie die Reservierung).
        //
        //    Warum das trotz `pg_advisory_xact_lock` nötig ist: der Lock
        //    serialisiert nur GLEICHZEITIGE Aufrufe für dasselbe Konto — er
        //    verhindert nicht, dass der ZWEITE (wartende) Aufruf mit einem
        //    VERALTETEN In-Memory-Zustand startet. Prozess A hydratisiert bei
        //    Start, öffnet BTC, committet. Prozess B (zweite Instanz, eigener
        //    Speicher, z. B. Next.js-Worker + Mikro-Executor) hydratisierte
        //    VOR A's Commit und sieht in seinem eigenen `this.positions`
        //    weiterhin "kein BTC offen" — der lokale Guard in `submit()`
        //    würde also fälschlich FILLED erlauben, obwohl die `order_intents`
        //    Reservierung von A zu diesem Zeitpunkt schon auf FILLED steht
        //    (der partielle UNIQUE-Index blockt dann NICHT mehr). Diese
        //    Prüfung schließt genau diese Lücke: DB ist Quelle der Wahrheit,
        //    nicht der zuletzt hydratisierte Prozessspeicher.
        const symbolForDbCheck = sanitizeSymbol(order.symbol) ?? String(order.symbol).slice(0, 40);
        const openInDb = await tx
          .select({ id: positionsTable.id })
          .from(positionsTable)
          .where(and(eq(positionsTable.symbol, symbolForDbCheck), eq(positionsTable.status, "OPEN")))
          .limit(1);
        if (openInDb.length > 0) {
          const reason = `POSITION_ALREADY_OPEN:${symbolForDbCheck} (DB-Wahrheit, mehrprozess-sicher)`;
          const [intent] = await tx.insert(orderIntents).values({
            account, symbol: symbolForDbCheck, side: order.side, qty: String(order.qty), status: "REJECTED", reason,
          }).returning({id:orderIntents.id});
          const rejected = reject(order, reason);
          await captureResult(intent.id, rejected);
          return rejected;
        }

        // 3) Dieselbe Guard-/Fill-Logik wie bisher, jetzt aber exklusiv:
        //    kein anderer Prozess kann zwischen Guard-Prüfung und Fill
        //    denselben Kontostand sehen.
        const blocked = await opts?.beforeFill?.(tx);
        if (blocked) return reject(order, blocked);
        const fill = this.submit(order);
        if (fill.status === "FILLED") pendingFill = fill;
        let qualityIntentId: string | null = null;
        const filled =
          fill.status === "FILLED" && Number.isFinite(fill.fillPrice) && fill.fillPrice > 0;

        // 4) DB-seitige Reservierung — in einem Savepoint (`tx.transaction`),
        //    damit ein 23505-Konflikt (Unique-Verletzung) NUR die
        //    Reservierung zurückrollt, nicht die gesamte äußere Transaktion.
        //    Das lässt die REJECTED-Zeile sauber schreiben, statt die ganze
        //    Order-Verarbeitung mit einem Postgres-Fehler abzubrechen.
        const symbol = sanitizeSymbol(order.symbol) ?? String(order.symbol).slice(0, 40);
        let intentStatus: "FILLED" | "REJECTED" = filled ? "FILLED" : "REJECTED";
        let intentReason = filled ? undefined : fill.reason ?? fill.status;
        let dbConflict = false;

        if (filled) {
          try {
            await tx.transaction(async (tx2) => {
              const inserted = await tx2
                .insert(orderIntents)
                .values({
                  account,
                  symbol,
                  side: order.side,
                  qty: String(order.qty),
                  status: "RESERVED",
                  executionKey: opts?.executionKey,
                })
                .onConflictDoNothing({
                  target: orderIntents.symbol,
                  where: sql`${orderIntents.status} = 'RESERVED'`,
                })
                .returning({ id: orderIntents.id });
              if (inserted.length === 0) {
                // Der partielle UNIQUE-Index hat bereits eine offene
                // Reservierung für dieses Symbol gefunden — DB-Wahrheit
                // widerspricht dem In-Memory-Guard (z. B. ein zweiter
                // Prozess, der den Advisory-Lock umgangen hat, oder ein
                // Race zwischen Hydration und Commit). Fail-closed: die
                // In-Memory-Position wird NICHT übernommen.
                throw new OrderIntentConflictError(symbol);
              }
              qualityIntentId = inserted[0].id;
              if (capture) fill.orderId = `PAP-${qualityIntentId}`;
              await tx2
                .update(orderIntents)
                .set({ status: "FILLED" })
                .where(eq(orderIntents.id, inserted[0].id));
            });
          } catch (e) {
            if (e instanceof OrderIntentConflictError || isUniqueViolation(e)) {
              dbConflict = true;
              intentStatus = "REJECTED";
              intentReason = `POSITION_ALREADY_OPEN:${symbol} (DB-Reservierung, mehrprozess-sicher)`;
            } else {
              throw e;
            }
          }
        }

        if (dbConflict) {
          // Der In-Memory-Guard hatte FILLED erlaubt, aber die DB-Reservierung
          // widerspricht — die In-Memory-Mutation muss zurückgenommen werden,
          // sonst zeigt der Prozessspeicher eine Position, die nie persistiert
          // wurde (Quelle der Wahrheit bleibt die DB).
          this.rollbackInMemoryFill(order, fill);
          pendingFill = null;
          const [rejectedIntent] = await tx.insert(orderIntents).values({
            account,
            symbol,
            side: order.side,
            qty: String(order.qty),
            status: "REJECTED",
            reason: intentReason,
          }).returning({id:orderIntents.id});
          const rejected = reject(order, intentReason ?? `POSITION_ALREADY_OPEN:${symbol}`);
          await captureResult(rejectedIntent.id, rejected);
          return rejected;
        }

        if (!filled) {
          // Guard hat bereits abgelehnt (Kill-Switch, Cash, Position offen,
          // Drawdown, …) — Audit-Spur ohne Reservierungs-Race, weil kein
          // zweiter Slot je beansprucht wurde.
          const [rejectedIntent] = await tx.insert(orderIntents).values({
            account, symbol, side: order.side, qty: String(order.qty), status: intentStatus, reason: intentReason,
          }).returning({id:orderIntents.id});
          await captureResult(rejectedIntent.id, fill);
          return fill;
        }

        // 5) Erfolgreicher, DB-reservierter Fill — jetzt (innerhalb derselben
        //    Transaktion) die Position persistieren, falls der Aufrufer eine
        //    Persistenzfunktion mitgibt (Engine/Mikro-Executor).
        if (opts?.persistPosition) {
          await opts.persistPosition(tx, fill);
        }
        if (qualityIntentId) await captureResult(qualityIntentId, fill);
        return fill;
      });
    } catch (e) {
      if (pendingFill) this.rollbackInMemoryFill(order, pendingFill);
      if (e instanceof OrderIntentConflictError) {
        return reject(order, `POSITION_ALREADY_OPEN:${e.symbol} (DB-Reservierung, mehrprozess-sicher)`);
      }
      throw e;
    }
  }

  /**
   * Nimmt eine In-Memory-Mutation zurück, die `submit()` bereits angewendet
   * hat, deren DB-Reservierung aber an der Unique-Sperre gescheitert ist
   * (siehe `submitAtomic`). Ohne dieses Rollback würde der Prozessspeicher
   * dauerhaft eine Position/einen Cash-Abzug zeigen, den die DB nie bestätigt
   * hat — genau die H2-Inkonsistenz, die diese Datei beheben soll.
   */
  private rollbackInMemoryFill(order: Order, fill: Fill): void {
    const symbol = sanitizeSymbol(order.symbol);
    if (!symbol) return;
    const pos = this.positions.get(symbol);
    if (!pos) return;
    // Nur zurücknehmen, wenn es exakt der Fill ist, den wir gerade gebucht
    // haben (Preis/Menge stimmen überein) — kein blindes Löschen fremder
    // Positionen, falls zwischen submit() und hier etwas anderes geschah.
    if (pos.qty === fill.qty && pos.entryPrice === fill.fillPrice) {
      const cost = pos.qty * pos.entryPrice + (fill.fees ?? 0);
      this.positions.delete(symbol);
      this.cash += cost;
    }
  }

  /**
   * DIE Ausführungsschleuse. JEDE Order läuft durch Kill-Switch und die harten
   * Guardrails. Kein Agent, kein Prompt und kein Modell-Output kann das umgehen.
   */
  submit(order: Order): Fill {
    // 0) Input-Validierung: kein Modell-Output und keine DB-Zeile darf hier
    //    ungültige Zahlen oder Symbole durchreichen.
    const symbol = sanitizeSymbol(order.symbol);
    if (!symbol) {
      return reject(order, `INVALID_SYMBOL:${String(order.symbol).slice(0, 40)}`);
    }
    if (!Number.isFinite(order.qty) || order.qty <= 0) {
      return reject(order, `INVALID_QTY:${String(order.qty)}`);
    }
    if (!Number.isFinite(order.riskNotional) || order.riskNotional <= 0) {
      return reject(order, `INVALID_NOTIONAL:${String(order.riskNotional)}`);
    }
    // Stop-Loss muss, wenn angegeben, ein positiver endlicher Kurs sein —
    // negative/NaN-Stops würden die SL-Überwachung des Monitors entwerten.
    const hasStopLoss =
      order.stopLoss !== undefined && order.stopLoss !== null;
    if (hasStopLoss && (!Number.isFinite(order.stopLoss as number) || (order.stopLoss as number) <= 0)) {
      return reject(order, `INVALID_STOP_LOSS:${String(order.stopLoss)}`);
    }

    // 1) Globale Notbremse.
    if (killSwitch.isArmed()) {
      return reject(order, "KILL_SWITCH_ARMED");
    }

    // 2) Kurs vorhanden?
    const price = paperQuote(symbol);
    if (price === null) {
      return reject(order, `NO_QUOTE:${symbol}`);
    }

    // H1 FIX (CRITICAL 2026-09-02): Server-seitige Notional-/Cash-Berechnung.
    // `order.riskNotional` wird validiert, aber NICHT für Sicherheitsentscheidungen vertraut.
    // Ein manipulierter Client könnte `riskNotional=1` bei `qty=1000` senden und so
    // den Cash-Guard umgehen; die tatsächlichen Kosten (qty*Fillpreis+Gebühren) wären
    // dann um Größenordnungen höher. Wir berechnen daher einheitlich:
    //   estimatedNotional = qty * price
    //   requiredCash     = estimatedNotional + geschätzte Slippage + geschätzte Gebühren
    // und prüfen Guardrails + Cash gegen diese server-seitige Größe.
    const estimatedNotional = order.qty * price;
    if (!Number.isFinite(estimatedNotional) || estimatedNotional <= 0) {
      return reject(order, `INVALID_ESTIMATED_NOTIONAL:${String(estimatedNotional)}`);
    }

    // 3) Harte, im Code verankerte Guardrails — mit server-seitig berechnetem Notional.
    //    H9: validateOrder wirft bei ungültigen Zahlen (NaN/Infinity/≤0) eine
    //    RiskValidationError (fail-closed). Die wird hier in einen REJECTED-Fill
    //    übersetzt (INVALID_EQUITY/INVALID_LEVERAGE/INVALID_NOTIONAL) — eine
    //    kaputte Equity/Notional darf NIEMALS durch die Schleuse rutschen.
    let guard;
    try {
      guard = validateOrder({
        notional: estimatedNotional,
        equity: this.accountEquity,
        openPositions: this.positions.size,
        side: order.side,
        leverage: 1,
        hasStopLoss,
        symbol,
      });
    } catch (e) {
      return reject(order, riskValidationReason(e));
    }
    if (!guard.allowed) {
      return reject(order, guard.reason);
    }

    // 4) Kein Nachkauf: für ein Symbol darf nur eine Position offen sein.
    //    Verhindert, dass wiederholte Agenten-Turns dieselbe Position immer weiter
    //    aufstocken und dabei unbemerkt das gesamte Kapital binden.
    if (this.positions.has(symbol)) {
      return reject(order, `POSITION_ALREADY_OPEN:${symbol} (kein Nachkauf erlaubt)`);
    }

    // 5) Vorab-Cash-Guard mit konservativer Schätzung (Slippage + Gebühren).
    //    Der exakte, verbindliche Check erfolgt nach der Fill-Simulation (tatsächliche Kosten).
    //    Hier wird bereits grob sichergestellt, dass selbst der Idealpreis ohne Slippage nicht
    //    das verfügbare Cash übersteigt — fail-fast ohne Simulation.
    //    Für die Schätzung: 0.1 % Slippage (Legacy) + 0 Gebühren; Simulator-Pfad prüft exakt nach.
    const estimatedSlippage = estimatedNotional * 0.001;
    const estimatedFees = 0;
    const requiredCashEstimate = estimatedNotional + estimatedSlippage + estimatedFees;
    if (requiredCashEstimate > this.cash * RISK_LIMITS.maxLeverage + 1e-9) {
      return reject(
        order,
        `INSUFFICIENT_CASH: benötigt ${requiredCashEstimate.toFixed(2)} (inkl. Slippage/Gebühren, Notional ${estimatedNotional.toFixed(2)}), verfügbar ${this.cash.toFixed(2)}`
      );
    }

    // 6) Fill.
    // 6a) Modus B/Simulator: echte Kurse über den Ausführungs-Adapter
    //     (Gebühren, Spread, Slippage, Latenz, Partial Fills).
    if (this.execution) {
      const quote = this.execution.quoteProvider(symbol);
      if (!quote) {
        return reject(order, `NO_QUOTE:${symbol}`);
      }
      // Re-Berechnung mit Quote-Last für höchste Präzision (Spread-bereinigt).
      const quoteEstimatedNotional = order.qty * quote.last;
      if (!Number.isFinite(quoteEstimatedNotional) || quoteEstimatedNotional <= 0) {
        return reject(order, `INVALID_ESTIMATED_NOTIONAL:${String(quoteEstimatedNotional)}`);
      }
      const executed = this.execution.execute(order, quote);
      if (executed.status === "REJECTED" || executed.filledQty <= 0) {
        return reject(order, executed.reason ?? "SIM_REJECTED");
      }
      const filledQty = executed.filledQty;
      const fillPrice = executed.fillPrice;
      const cost = filledQty * fillPrice + executed.fees;
      if (!Number.isFinite(cost) || cost <= 0) {
        return reject(order, `INVALID_COST:${String(cost)}`);
      }
      // Verbindlicher Cash-Check gegen tatsächliche Ausführungskosten (H1).
      if (cost > this.cash * RISK_LIMITS.maxLeverage + 1e-9) {
        return reject(
          order,
          `INSUFFICIENT_CASH: benötigt ${cost.toFixed(2)} (Fill ${filledQty}×${fillPrice.toFixed(2)} + Gebühren ${executed.fees.toFixed(2)}), verfügbar ${this.cash.toFixed(2)}`
        );
      }
      this.positions.set(symbol, {
        qty: filledQty,
        side: order.side,
        entryPrice: fillPrice,
        stopLoss: order.stopLoss ?? null,
        takeProfit: order.takeProfit ?? null,
        fundingPaid: 0,
        // GAP-05: neu eröffnete Positionen sind nicht bewaffnet (der Monitor
        // bewaffnet im Tick über den Konfigurations-Schwellenwert).
        trailingStop: null,
        trailingArmed: false,
      });
      this.cash -= cost;

      // GAP-10: Fill-Metrik (Simulator-Pfad) — Grund-Klasse, kein Symbol.
      telemetry.firm.orderFills.inc({
        kind: "OPEN",
        reason: executed.status === "PARTIALLY_FILLED" ? "ORDER_PARTIAL" : "ORDER",
      });

      return {
        orderId: `PAP-${Date.now().toString(36).toUpperCase()}`,
        symbol,
        side: order.side,
        qty: filledQty,
        fillPrice,
        stopLoss: order.stopLoss ?? null,
        takeProfit: order.takeProfit ?? null,
        status: "FILLED",
        fees: executed.fees,
        partial: executed.status === "PARTIALLY_FILLED",
      };
    }

    // 6b) Legacy-Paper-Fill mit moderatem Slippage (rohe PaperBroker-Instanz).
    const fillPrice = order.side === "LONG" ? price * 1.001 : price * 0.999;
    const cost = order.qty * fillPrice;
    if (!Number.isFinite(cost) || cost <= 0) {
      return reject(order, `INVALID_COST:${String(cost)}`);
    }
    // Verbindlicher Cash-Check gegen tatsächliche Kosten inkl. Slippage (H1).
    if (cost > this.cash * RISK_LIMITS.maxLeverage + 1e-9) {
      return reject(
        order,
        `INSUFFICIENT_CASH: benötigt ${cost.toFixed(2)} (inkl. 0.1% Slippage), verfügbar ${this.cash.toFixed(2)}`
      );
    }

    this.positions.set(symbol, {
      qty: order.qty,
      side: order.side,
      entryPrice: fillPrice,
      stopLoss: order.stopLoss ?? null,
      takeProfit: order.takeProfit ?? null,
      fundingPaid: 0,
      // GAP-05: wie oben — frische Position, Trailing noch unbewaffnet.
      trailingStop: null,
      trailingArmed: false,
    });
    this.cash -= cost;

    // GAP-10: Fill-Metrik (Legacy-Paper-Pfad).
    telemetry.firm.orderFills.inc({ kind: "OPEN", reason: "ORDER" });

    return {
      orderId: `PAP-${Date.now().toString(36).toUpperCase()}`,
      fees: 0,
      symbol,
      side: order.side,
      qty: order.qty,
      fillPrice,
      stopLoss: order.stopLoss ?? null,
      takeProfit: order.takeProfit ?? null,
      status: "FILLED",
    };
  }

  /**
   * Ermittelt die Exit-Gebühr für das Schließen einer Position:
   * explizite Vorgabe > optionales `execution.estimateCloseFee(...)` > `0`.
   */
  resolveExitFee(
    symbol: string,
    side: OrderSide,
    qty: number,
    exitPrice: number,
    explicitExitFee?: number
  ): number {
    if (
      typeof explicitExitFee === "number" &&
      Number.isFinite(explicitExitFee) &&
      explicitExitFee >= 0
    ) {
      return explicitExitFee;
    }
    if (this.execution?.estimateCloseFee) {
      const estimated = this.execution.estimateCloseFee({
        symbol: sanitizeSymbol(symbol) ?? symbol.toUpperCase(),
        side,
        qty,
        exitPrice,
      });
      if (typeof estimated === "number" && Number.isFinite(estimated) && estimated >= 0) {
        return estimated;
      }
    }
    return 0;
  }

  /**
   * Bucht den Netto-P&L einer Position auf `this.cash`, die ausschließlich in
   * PostgreSQL offen war (und daher lokal kein `qty * entryPrice` vom Cash
   * gebunden hatte) und gerade atomar geschlossen wurde (ASA-01).
   */
  applyExternalCloseNetPnl(rawNetPnl: number, reason = "AGENT_CLOSE"): void {
    if (Number.isFinite(rawNetPnl)) {
      this.cash += rawNetPnl;
    }
    telemetry.firm.orderFills.inc({ kind: "CLOSE", reason: classifyCloseReason(reason) });
  }

  /**
   * Position glattstellen. `reason` dokumentiert WARUß geschlossen wurde
   * (STOP_LOSS, TAKE_PROFIT, MANUAL_FLATTEN, AGENT_CLOSE).
   */
  close(
    symbol: string,
    reason = "AGENT_CLOSE",
    opts?: { exitPrice?: number; exitFee?: number }
  ): (Fill & { realizedPnl: number }) | null {
    const key = sanitizeSymbol(symbol) ?? symbol.toUpperCase();
    const pos = this.positions.get(key);
    if (!pos) return null;
    const price =
      typeof opts?.exitPrice === "number" &&
      Number.isFinite(opts.exitPrice) &&
      opts.exitPrice > 0
        ? opts.exitPrice
        : paperQuote(key) ?? pos.entryPrice;
    const exitFee = this.resolveExitFee(key, pos.side, pos.qty, price, opts?.exitFee);
    const accounting = computePaperClosePnl({
      side: pos.side,
      qty: pos.qty,
      entryPrice: pos.entryPrice,
      exitPrice: price,
      exitFee,
    });
    this.cash += accounting.cashDelta;
    this.positions.delete(key);
    // GAP-10: Close-Fill-Metrik je Exit-Grund (STOP_LOSS/TAKE_PROFIT/…).
    telemetry.firm.orderFills.inc({ kind: "CLOSE", reason: classifyCloseReason(reason) });
    return {
      orderId: `CLS-${Date.now().toString(36).toUpperCase()}`,
      symbol: key,
      side: pos.side,
      qty: pos.qty,
      fillPrice: accounting.fillPrice,
      stopLoss: pos.stopLoss,
      takeProfit: pos.takeProfit,
      status: "FILLED",
      fees: accounting.fees,
      realizedPnl: accounting.realizedPnl,
      reason,
    };
  }

  closeAll(reason = "MANUAL_FLATTEN"): (Fill & { realizedPnl: number })[] {
    const fills: (Fill & { realizedPnl: number })[] = [];
    for (const symbol of [...this.positions.keys()]) {
      const f = this.close(symbol, reason);
      if (f) fills.push(f);
    }
    return fills;
  }

  // ── H7 (v1.36.20): Notfall-Schnittstelle (EmergencyBroker) ────────────────
  // Der Paper-Broker erfüllt dieselbe Schnittstelle wie die Live-Adapter, damit
  // der Kill-Switch venue-unabhängig glattstellen kann (cancel → close → verify).
  // Paper füllt synchron — es existieren keine „offenen Orders“ zum Stornieren.

  /** H7: Papier hat keine ruhenden Orders (Fills sind synchron). */
  async cancelAllOpenOrders(): Promise<EmergencyCancelResult> {
    return { canceled: 0 };
  }

  /** H7: Glattstellen des lokalen Ledgers (bestehende `closeAll`-Semantik). */
  async closeAllPositions(reason: string): Promise<EmergencyCloseFill[]> {
    const fills = this.closeAll(reason === "MANUAL_FLATTEN" ? "MANUAL_FLATTEN" : reason);
    return fills.map((f) => ({
      symbol: f.symbol,
      side: f.side,
      qty: f.qty,
      fillPrice: f.fillPrice,
      realizedPnl: f.realizedPnl,
    }));
  }

  /** H7: Ist das Ledger flach (0 offene Positionen)? */
  async verifyFlat(): Promise<boolean> {
    return this.positions.size === 0;
  }
}

/**
 * GAP-10 (v1.45.0): Klassifiziert einen Ablehnungsgrund für die Firmen-Metrik.
 *
 * Der Grund darf **niemals** roh ins Label: Meldungen wie
 * `POSITION_ALREADY_OPEN:SOL (kein Nachkauf erlaubt)` oder
 * `INSUFFICIENT_CASH: benötigt 12.34 (…)` tragen Symbol und Zahlen — ein
 * Label würde pro Symbol wachsen (Kardinalität) und könnte im Fehlerfall
 * sogar Fremdtext/Secrets aus dem Upstream enthalten. Es bleibt deshalb nur
 * die Code-Klasse vor dem ersten `:`/Leerzeichen, und die muss den
 * `metricLabel`-Zeichensatz erfüllen (sonst `OTHER`).
 */
export function classifyRejectReason(reason: string): string {
  const raw = String(reason ?? "").trim();
  if (/^blocked by guardrail/i.test(raw)) return "GUARDRAIL";
  const code = raw.split(/[:\s(]/, 1)[0] ?? "";
  return metricLabel(code.toUpperCase(), "OTHER");
}

/** GAP-10: Klassen-Code eines Exit-/Close-Grundes (z. B. STOP_LOSS). */
function classifyCloseReason(reason: string | undefined): string {
  const raw = String(reason ?? "").trim().toUpperCase().replace(/\s+/g, "_");
  return metricLabel(raw, "OTHER");
}

function reject(order: Order, reason: string): Fill {
  // GAP-10: Reject-Metrik am einzigen Ablehnungs-Funnel — je Grund-Klasse,
  // keine Rohgründe/Symbole (siehe classifyRejectReason).
  telemetry.firm.orderRejects.inc({ reason: classifyRejectReason(reason) });
  const symbol =
    typeof order.symbol === "string" ? order.symbol.toUpperCase().slice(0, 40) : "INVALID";
  return {
    orderId: `REJ-${Date.now().toString(36).toUpperCase()}`,
    symbol,
    side: order.side,
    qty: order.qty,
    fillPrice: 0,
    stopLoss: order.stopLoss ?? null,
    takeProfit: order.takeProfit ?? null,
    status: "REJECTED",
    reason,
  };
}

/**
 * Broker-Registry (Task 02: Capability-Projektion).
 *
 * WICHTIG — Zwei Arten von „Paper/Live-Flags“:
 *   `paperApi`        = VENUE-ANGEBOT (Vendor-Fakt, Doku): Der Broker-Anbieter
 *                       betreibt eine Paper-/Testumgebung.
 *   `paperAvailable`  = PROJEKTION der Adapter-Capabilities: Der Adapter in
 *                       diesem Repo kann Paper-Ausführung tatsächlich betreiben.
 *   `liveAvailable`   = PROJEKTION der Adapter-Capabilities: Der Adapter kann
 *                       technisch Live-Ausführung betreiben. (Selbst wenn
 *                       einmal true: Die Factory sperrt `live` bis zur
 *                       bestandenen Live-Gate-Prüfung — Capability ≠ Freigabe.)
 *
 *   Vier getrennte Live-Konzepte (v1.20.0, docs/BROKER_ARCHITECTURE.md §3.1):
 *     - adapterCapabilities.live       (dieses Feld: Adapter kann Live senden)
 *     - MarketInstrument.liveTradable  (Instrument beim Broker live-handelbar)
 *     - venueControl.liveEnabled       (Venue aktuell aktiv)
 *     - liveGate.state                 (öffnet erst die Live-Ausführung)
 *
 * Single Source of Truth = Adapter-Capabilities (src/brokers/capabilities.ts);
 * die Registry ist nur eine Projektion davon. Der Test in
 * `tests/brokerFactory.test.ts` („Registry-Projektion“) belegt die Spiegelung.
 *
 * Für echtes Paper-/Live-Trading hier Adapter ergänzen (Alpaca für Aktien,
 * ccxt für Krypto) — gated über Env-Secrets. Details und Vergleich:
 * docs/HANDBUCH.md Kapitel 8, docs/BROKER_ARCHITECTURE.md.
 */

/**
 * Projektion: Registry-Flags aus Adapter-Capabilities ableiten.
 * SOLL (Task 02): die Registry ist keine zweite Wahrheit mehr.
 */
export function projectCapabilityFlags(caps: BrokerCapabilities): {
  paperAvailable: boolean;
  liveAvailable: boolean;
} {
  return { paperAvailable: caps.paper, liveAvailable: caps.live };
}

export type BrokerRegistryEntry = {
  label: string;
  assets: string;
  /** Venue-Angebot (Vendor-Fakt, Doku — keine Ausführungsversprechen). */
  paperApi: boolean;
  openSource: boolean;
  note: string;
  /** PROJEKTION aus Adapter-Capabilities (SSoT = Adapter). */
  paperAvailable: boolean;
  liveAvailable: boolean;
};

const REGISTRY_BASE: Record<
  BrokerName,
  Omit<BrokerRegistryEntry, "paperAvailable" | "liveAvailable">
> = {
  PAPER: {
    label: "Interner Paper-Broker",
    assets: "alles (simuliert)",
    paperApi: true,
    openSource: true,
    note: "Standard. Keine Keys, keine Netzwerkabhängigkeit, deterministisch.",
  },
  ALPACA: {
    label: "Alpaca",
    assets: "US-Aktien, ETFs, Krypto",
    paperApi: true,
    openSource: false,
    note: "Beste Paper-Trading-API zum Einstieg: kostenloses Paper-Konto, sauberes REST, Market Data inklusive.",
  },
  IBKR: {
    label: "Interactive Brokers",
    assets: "global: Aktien, Optionen, Futures, FX",
    paperApi: true,
    openSource: false,
    note: "Vollbroker mit Paper-Konto, aber TWS/IB-Gateway muss dauerhaft laufen — auf dem N150 spürbar schwerer.",
  },
  BINANCE: {
    label: "Binance",
    assets: "Krypto Spot & Futures",
    paperApi: true,
    openSource: false,
    note: "Testnet vorhanden, Anbindung via ccxt. In DE/EU Regulierung prüfen.",
  },
  KRAKEN: {
    label: "Kraken",
    assets: "Krypto Spot & Futures",
    paperApi: true,
    openSource: false,
    note: "EU-freundlich, Futures-Demo-Umgebung, ccxt-Support.",
  },
  DYDX: {
    label: "dYdX v4",
    assets: "dezentrale Perpetuals",
    paperApi: false,
    openSource: true,
    note: "Voll open source und self-custody, aber Perps = Hebel. Passt zur Philosophie, nicht zum Risikoprofil eines Einstiegs.",
  },
  BITUNIX: {
    label: "Bitunix Futures",
    assets: "Krypto-Perpetuals (USDT-M)",
    paperApi: false,
    openSource: false,
    note: "Task 07: Public REST/WS + Paper gegen echte Kurse. Kein dokumentiertes Testnet. Live-Capability ja, Ausführung bis task-11 immer LiveTradingGateError. SL/TP am Venue (stopAtVenue).",
  },
};

/**
 * Die Registry — Basisdaten + Capability-Projektion. Für JEDES Venue
 * `paperAvailable === VENUE_CAPABILITIES[v].paper` (Test belegt es).
 */
export const BROKER_REGISTRY: Record<BrokerName, BrokerRegistryEntry> = {
  PAPER: { ...REGISTRY_BASE.PAPER, ...projectCapabilityFlags(VENUE_CAPABILITIES.PAPER) },
  ALPACA: { ...REGISTRY_BASE.ALPACA, ...projectCapabilityFlags(VENUE_CAPABILITIES.ALPACA) },
  IBKR: { ...REGISTRY_BASE.IBKR, ...projectCapabilityFlags(VENUE_CAPABILITIES.IBKR) },
  BINANCE: { ...REGISTRY_BASE.BINANCE, ...projectCapabilityFlags(VENUE_CAPABILITIES.BINANCE) },
  KRAKEN: { ...REGISTRY_BASE.KRAKEN, ...projectCapabilityFlags(VENUE_CAPABILITIES.KRAKEN) },
  DYDX: { ...REGISTRY_BASE.DYDX, ...projectCapabilityFlags(VENUE_CAPABILITIES.DYDX) },
  BITUNIX: { ...REGISTRY_BASE.BITUNIX, ...projectCapabilityFlags(VENUE_CAPABILITIES.BITUNIX) },
};
