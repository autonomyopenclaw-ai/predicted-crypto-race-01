export interface PairSpec {
  venueSymbol: string;
  tickerKey: string;
  ohlcQuery: string;
  defensiveGold: boolean;
}

export interface Candle15m {
  tsSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
  vwap: number;
  volume: number;
}

export interface MarketFeedItem {
  symbol: string;
  defensiveGold: boolean;
  bid: number;
  ask: number;
  last: number;
  mid: number;
  spreadFrac: number;
  vwap24h: number;
  depthImbalance: number;
  candles: Candle15m[];
}

export const CRYPTO_UNIVERSE: readonly PairSpec[] = [
  { venueSymbol: 'BTC-USD', tickerKey: 'XXBTZUSD', ohlcQuery: 'XBTUSD', defensiveGold: false },
  { venueSymbol: 'ETH-USD', tickerKey: 'XETHZUSD', ohlcQuery: 'ETHUSD', defensiveGold: false },
  { venueSymbol: 'SOL-USD', tickerKey: 'SOLUSD', ohlcQuery: 'SOLUSD', defensiveGold: false },
  { venueSymbol: 'XRP-USD', tickerKey: 'XXRPZUSD', ohlcQuery: 'XRPUSD', defensiveGold: false },
  { venueSymbol: 'HYPE-USD', tickerKey: 'HYPEUSD', ohlcQuery: 'HYPEUSD', defensiveGold: false },
  { venueSymbol: 'SUI-USD', tickerKey: 'SUIUSD', ohlcQuery: 'SUIUSD', defensiveGold: false },
  { venueSymbol: 'DOGE-USD', tickerKey: 'XDGUSD', ohlcQuery: 'XDGUSD', defensiveGold: false },
  { venueSymbol: 'TRX-USD', tickerKey: 'TRXUSD', ohlcQuery: 'TRXUSD', defensiveGold: false },
  { venueSymbol: 'ALGO-USD', tickerKey: 'ALGOUSD', ohlcQuery: 'ALGOUSD', defensiveGold: false },
  { venueSymbol: 'LTC-USD', tickerKey: 'XLTCZUSD', ohlcQuery: 'LTCUSD', defensiveGold: false },
  { venueSymbol: 'LINK-USD', tickerKey: 'LINKUSD', ohlcQuery: 'LINKUSD', defensiveGold: false },
  { venueSymbol: 'AVAX-USD', tickerKey: 'AVAXUSD', ohlcQuery: 'AVAXUSD', defensiveGold: false },
  { venueSymbol: 'ADA-USD', tickerKey: 'ADAUSD', ohlcQuery: 'ADAUSD', defensiveGold: false },
  { venueSymbol: 'XLM-USD', tickerKey: 'XXLMZUSD', ohlcQuery: 'XLMUSD', defensiveGold: false },
  { venueSymbol: 'PAXG-USD', tickerKey: 'PAXGUSD', ohlcQuery: 'PAXGUSD', defensiveGold: true },
];

const KRAKEN_PUBLIC_API = 'https://api.kraken.com/0/public';
const HTTP_UA = 'kestrel-vol-target/1.1';

interface KrakenEnvelope<T> {
  error: string[];
  result: T;
}

async function queryKraken<T>(endpoint: string): Promise<T> {
  const res = await fetch(`${KRAKEN_PUBLIC_API}/${endpoint}`, {
    headers: { Accept: 'application/json', 'User-Agent': HTTP_UA },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) {
    throw new Error(`Kraken ${endpoint} failed with HTTP ${res.status}`);
  }
  const body = (await res.json()) as KrakenEnvelope<T>;
  if (Array.isArray(body.error) && body.error.length > 0) {
    throw new Error(`Kraken API error on ${endpoint}: ${body.error.join('; ')}`);
  }
  return body.result;
}

async function loadCandles15m(spec: PairSpec, sinceUnix: number): Promise<Candle15m[]> {
  const res = await queryKraken<Record<string, unknown>>(
    `OHLC?pair=${encodeURIComponent(spec.ohlcQuery)}&interval=15&since=${sinceUnix}`,
  );
  const rowsKey = Object.keys(res).find((k) => k !== 'last');
  if (!rowsKey) return [];
  const rawRows = res[rowsKey];
  if (!Array.isArray(rawRows)) return [];

  const parsed: Candle15m[] = [];
  for (const item of rawRows) {
    if (!Array.isArray(item) || item.length < 7) continue;
    const open = Number(item[1]);
    const high = Number(item[2]);
    const low = Number(item[3]);
    const close = Number(item[4]);
    const vwap = Number(item[5]);
    const volume = Number(item[6]);
    if (close > 0 && Number.isFinite(close)) {
      parsed.push({ tsSec: Number(item[0]), open, high, low, close, vwap, volume });
    }
  }
  // Exclude the active incomplete candle at the tail
  return parsed.length > 2 ? parsed.slice(0, -1) : parsed;
}

async function loadBookImbalance(spec: PairSpec, midPrice: number): Promise<number> {
  try {
    const res = await queryKraken<Record<string, { asks: [string, string, number][]; bids: [string, string, number][] }>>(
      `Depth?pair=${encodeURIComponent(spec.ohlcQuery)}&count=20`,
    );
    const book = Object.values(res)[0];
    if (!book || midPrice <= 0) return 0;

    const band = 0.002; // 20 bps around mid
    let bidNotional = 0;
    let askNotional = 0;
    for (const [pxRaw, szRaw] of book.bids ?? []) {
      const px = Number(pxRaw);
      const sz = Number(szRaw);
      if (px >= midPrice * (1 - band)) bidNotional += px * sz;
    }
    for (const [pxRaw, szRaw] of book.asks ?? []) {
      const px = Number(pxRaw);
      const sz = Number(szRaw);
      if (px <= midPrice * (1 + band)) askNotional += px * sz;
    }
    const denom = bidNotional + askNotional;
    return denom > 0 ? Math.max(-1, Math.min(1, (bidNotional - askNotional) / denom)) : 0;
  } catch {
    return 0;
  }
}

export async function loadUniverseMarketFeed(
  specs: readonly PairSpec[] = CRYPTO_UNIVERSE,
): Promise<Map<string, MarketFeedItem>> {
  const joinedPairs = specs.map((s) => s.ohlcQuery).join(',');
  const tickers = await queryKraken<Record<string, Record<string, string[]>>>(
    `Ticker?pair=${encodeURIComponent(joinedPairs)}`,
  );
  const sinceSec = Math.floor(Date.now() / 1000) - 20 * 3600;
  const out = new Map<string, MarketFeedItem>();

  const jobs = specs.map(async (spec) => {
    const t = tickers[spec.tickerKey] ?? tickers[spec.ohlcQuery];
    if (!t) return;
    const ask = Number(t.a?.[0] ?? 0);
    const bid = Number(t.b?.[0] ?? 0);
    const last = Number(t.c?.[0] ?? 0);
    const vwap24h = Number(t.p?.[1] ?? last);
    if (!(ask > 0 && bid > 0 && ask >= bid)) return;
    const mid = 0.5 * (ask + bid);
    const spreadFrac = (ask - bid) / mid;

    const [candles, depthImbalance] = await Promise.all([
      loadCandles15m(spec, sinceSec),
      loadBookImbalance(spec, mid),
    ]);
    if (candles.length < 24) return;

    out.set(spec.venueSymbol, {
      symbol: spec.venueSymbol,
      defensiveGold: spec.defensiveGold,
      bid,
      ask,
      last,
      mid,
      spreadFrac,
      vwap24h,
      depthImbalance,
      candles,
    });
  });

  await Promise.allSettled(jobs);
  return out;
}
