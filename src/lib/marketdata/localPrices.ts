import { createRng, normalizeSeed } from "./prng";
import { isSupportedTimeframe, SUPPORTED_TIMEFRAME_MS } from "./timeframes";
import type { MarketCandle } from "./types";

export function localPaperMode(): boolean {
  return process.env.PAPER_MODE?.trim().toLowerCase() === "synthetic";
}

/** Gleiche Symbol-/Zeitkoordinate ergibt in Web-App und Worker denselben Kurs. */
export function localSeries(symbol: string, seed = normalizeSeed(process.env.PAPER_SIM_SEED),
  basePrice = Number(process.env.PAPER_SYNTHETIC_BASE_PRICE)) {
  const rng = createRng(normalizeSeed(symbol) ^ seed);
  const base = Number.isFinite(basePrice) && basePrice > 0 ? basePrice : 10 + rng() * 990;
  const phase = rng() * Math.PI * 2;
  return (time: number) => base * (1 + 0.02 * Math.sin(time / 960_000 + phase) +
    0.005 * Math.sin(time / 64_000 + phase));
}

export function localCandles(symbol: string, interval: string, limit: number, now = Date.now(),
  price = localSeries(symbol)): MarketCandle[] {
  const duration = interval === "1w" ? 7 * 86_400_000 :
    isSupportedTimeframe(interval) ? SUPPORTED_TIMEFRAME_MS[interval] : 0;
  if (!duration) throw new Error(`Unbekanntes Kerzenintervall: ${interval}`);
  const end = Math.floor(now / duration) * duration;
  return Array.from({ length: limit }, (_, i) => {
    const time = end - (limit - i) * duration;
    const open = price(time), close = price(time + duration);
    const middle = price(time + duration / 2);
    return { time, open, close, high: Math.max(open, middle, close), low: Math.min(open, middle, close),
      volume: (1 + Math.abs(close / open - 1)) * duration / 1000 };
  });
}
