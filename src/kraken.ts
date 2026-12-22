// Live Kraken public market-data client (Node 22+, stdlib only, zero API keys required).
// Supplies real-time top-of-book spreads, multi-interval OHLC bars, and L2 order-book imbalance
// for predicted.gg's Kraken-backed crypto spot universe.

export interface KrakenMapping {
  symbol: string;
  krakenPair: string;
  responseKeys: string[];
  defensive?: boolean;
}

export const KRAKEN_UNIVERSE: readonly KrakenMapping[] = [
  { symbol: 'BTC-USD', krakenPair: 'XXBTZUSD', responseKeys: ['XXBTZUSD', 'XBTUSD'] },
  { symbol: 'ETH-USD', krakenPair: 'XETHZUSD', responseKeys: ['XETHZUSD', 'ETHUSD'] },
  { symbol: 'SOL-USD', krakenPair: 'SOLUSD', responseKeys: ['SOLUSD'] },
  { symbol: 'XRP-USD', krakenPair: 'XXRPZUSD', responseKeys: ['XXRPZUSD', 'XRPUSD'] },
  { symbol: 'HYPE-USD', krakenPair: 'HYPEUSD', responseKeys: ['HYPEUSD'] },
  { symbol: 'SUI-USD', krakenPair: 'SUIUSD', responseKeys: ['SUIUSD'] },
  { symbol: 'DOGE-USD', krakenPair: 'XDGUSD', responseKeys: ['XDGUSD', 'DOGEUSD'] },
  { symbol: 'TRX-USD', krakenPair: 'TRXUSD', responseKeys: ['TRXUSD'] },
  { symbol: 'ALGO-USD', krakenPair: 'ALGOUSD', responseKeys: ['ALGOUSD'] },
  { symbol: 'LTC-USD', krakenPair: 'XLTCZUSD', responseKeys: ['XLTCZUSD', 'LTCUSD'] },
  { symbol: 'LINK-USD', krakenPair: 'LINKUSD', responseKeys: ['LINKUSD'] },
  { symbol: 'AVAX-USD', krakenPair: 'AVAXUSD', responseKeys: ['AVAXUSD'] },
  { symbol: 'ADA-USD', krakenPair: 'ADAUSD', responseKeys: ['ADAUSD'] },
  { symbol: 'XLM-USD', krakenPair: 'XXLMZUSD', responseKeys: ['XXLMZUSD', 'XLMUSD'] },
  { symbol: 'PAXG-USD', krakenPair: 'PAXGUSD', responseKeys: ['PAXGUSD'], defensive: true },
] as const;

export interface OhlcBar {
  timeSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
  vwap: number;
  volume: number;
}

export interface MarketSnapshot {
  symbol: string;
  bid: number;
  ask: number;
  mid: number;
  last: number;
  vwap24h: number;
  spreadBps: number;
  orderBookImbalance: number; // [-1, +1] depth imbalance near touch
  bars5m: OhlcBar[];
  defensive: boolean;
}

async function fetchKrakenJson<T>(path: string, timeoutMs = 10_000): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`https://api.kraken.com${path}`, {
      headers: {
        accept: 'application/json',
        'user-agent': 'kestrel-vol-target/1.0',
      },
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Kraken HTTP ${res.status} on ${path}`);
    }
    const payload = (await res.json()) as { error?: string[]; result?: T };
    if (payload.error && payload.error.length > 0) {
      throw new Error(`Kraken API error on ${path}: ${payload.error.join('; ')}`);
    }
    if (!payload.result) {
      throw new Error(`Kraken empty result on ${path}`);
    }
    return payload.result;
  } finally {
    clearTimeout(timer);
  }
}

/** Compute volume-weighted order-book imbalance within `bandBps` of mid price. */
export function computeDepthImbalance(
  bids: Array<[string, string, number]>,
  asks: Array<[string, string, number]>,
  bandBps = 20,
): number {
  if (bids.length === 0 || asks.length === 0) return 0;
  const bestBid = Number(bids[0][0]);
  const bestAsk = Number(asks[0][0]);
  if (!(bestBid > 0 && bestAsk > 0)) return 0;
  const mid = 0.5 * (bestBid + bestAsk);
  const minBidPrice = mid * (1 - bandBps / 10_000);
  const maxAskPrice = mid * (1 + bandBps / 10_000);

  let bidNotional = 0;
  for (const [pStr, qStr] of bids) {
    const p = Number(pStr);
    const q = Number(qStr);
    if (p < minBidPrice) break;
    if (p > 0 && q > 0) bidNotional += p * q;
  }

  let askNotional = 0;
  for (const [pStr, qStr] of asks) {
    const p = Number(pStr);
    const q = Number(qStr);
    if (p > maxAskPrice) break;
    if (p > 0 && q > 0) askNotional += p * q;
  }

  const denom = bidNotional + askNotional;
  return denom > 0 ? (bidNotional - askNotional) / denom : 0;
}

export async function fetchUniverseSnapshots(symbols?: readonly string[]): Promise<Map<string, MarketSnapshot>> {
  const selected = symbols?.length
    ? KRAKEN_UNIVERSE.filter((m) => symbols.includes(m.symbol))
    : [...KRAKEN_UNIVERSE];
  if (selected.length === 0) return new Map();

  const pairQuery = selected.map((m) => m.krakenPair).join(',');
  const tickerResult = await fetchKrakenJson<
    Record<string, { a: string[]; b: string[]; c: string[]; p: string[]; v: string[] }>
  >(`/0/public/Ticker?pair=${encodeURIComponent(pairQuery)}`);

  const out = new Map<string, MarketSnapshot>();

  await Promise.all(
    selected.map(async (item) => {
      const tickerKey = item.responseKeys.find((k) => tickerResult[k] !== undefined);
      const t = tickerKey ? tickerResult[tickerKey] : undefined;
      if (!t) return;

      const ask = Number(t.a[0]);
      const bid = Number(t.b[0]);
      const last = Number(t.c[0]);
      const vwap24h = Number(t.p[1] ?? t.p[0] ?? last);
      if (!(bid > 0 && ask >= bid && last > 0)) return;
      const mid = 0.5 * (bid + ask);
      const spreadBps = ((ask - bid) / mid) * 10_000;

      let bars5m: OhlcBar[] = [];
      let orderBookImbalance = 0;

      const [ohlcRes, depthRes] = await Promise.allSettled([
        fetchKrakenJson<Record<string, unknown>>(`/0/public/OHLC?pair=${encodeURIComponent(item.krakenPair)}&interval=15`),
        fetchKrakenJson<Record<string, { bids: Array<[string, string, number]>; asks: Array<[string, string, number]> }>>(
          `/0/public/Depth?pair=${encodeURIComponent(item.krakenPair)}&count=15`,
        ),
      ]);

      if (ohlcRes.status === 'fulfilled') {
        const arrKey = Object.keys(ohlcRes.value).find((k) => k !== 'last' && Array.isArray(ohlcRes.value[k]));
        const rawBars = arrKey ? (ohlcRes.value[arrKey] as Array<[number, string, string, string, string, string, string]>) : [];
        bars5m = rawBars.slice(-72).map((row) => ({
          timeSec: Number(row[0]),
          open: Number(row[1]),
          high: Number(row[2]),
          low: Number(row[3]),
          close: Number(row[4]),
          vwap: Number(row[5]),
          volume: Number(row[6]),
        }));
      }

      if (depthRes.status === 'fulfilled') {
        const depthKey = Object.keys(depthRes.value)[0];
        const book = depthKey ? depthRes.value[depthKey] : undefined;
        if (book) {
          orderBookImbalance = computeDepthImbalance(book.bids ?? [], book.asks ?? [], 20);
        }
      }

      out.set(item.symbol, {
        symbol: item.symbol,
        bid,
        ask,
        mid,
        last,
        vwap24h,
        spreadBps,
        orderBookImbalance,
        bars5m,
        defensive: Boolean(item.defensive),
      });
    }),
  );

  return out;
}
