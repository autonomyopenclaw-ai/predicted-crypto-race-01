import type { MarketFeedItem } from './kraken.ts';

export interface AllocatorParams {
  crraGamma: number;
  venueFeeSide: number;
  slippageBuffer: number;
  maxAssetCap: number;
  maxAssetHorizonVol: number;
  maxPortfolioCap: number;
  rebalanceBand: number;
  splitLockTrigger: number;
  splitLockTrail: number;
  splitStopLoss: number;
}

export const DEFAULT_ALLOCATOR_PARAMS: AllocatorParams = {
  crraGamma: 11.5,
  venueFeeSide: 0.001,
  slippageBuffer: 0.0005,
  maxAssetCap: 0.15,
  maxAssetHorizonVol: 0.0024,
  maxPortfolioCap: 0.45,
  rebalanceBand: 0.025,
  splitLockTrigger: 0.0042,
  splitLockTrail: 0.0015,
  splitStopLoss: -0.0048,
};

export interface UtcSplitGuard {
  utcDay: string;
  anchorNav: number;
  peakNav: number;
  haltedToday: boolean;
  exposureMultiplier: number;
}

export interface PairSignalScore {
  symbol: string;
  defensiveGold: boolean;
  expected4hReturn: number;
  costHurdle: number;
  netEdge: number;
  variance4h: number;
  kaufmanEr: number;
  rsi10: number;
  kellyWeight: number;
  finalWeight: number;
}

export interface AllocationPlan {
  regime: 'expansion' | 'neutral' | 'defensive' | 'halted';
  grossExposure: number;
  scores: PairSignalScore[];
  weightsBySymbol: Map<string, number>;
}

/**
 * Annualized Manipulation-Proof Performance Measure (Ingersoll et al. 2007):
 * MPPM = (AF / (1 - gamma)) * ln( (1/T) * sum_t ((1 + r_t) / (1 + rf_t))^(1 - gamma) )
 */
export function scoreAnnualizedMppm(
  periodReturns: readonly number[],
  rfPerPeriod = 0.0000224,
  gamma = 10,
  periodsPerYear = 365,
): number {
  if (periodReturns.length === 0) return 0;
  const power = 1 - gamma;
  let total = 0;
  for (const r of periodReturns) {
    const ratio = (1 + r) / (1 + rfPerPeriod);
    if (ratio <= 0) return Number.NEGATIVE_INFINITY;
    total += Math.pow(ratio, power);
  }
  return (periodsPerYear / power) * Math.log(total / periodReturns.length);
}

export function expMovingAverage(series: readonly number[], span: number): number {
  if (series.length === 0) return 0;
  const k = 2 / (span + 1);
  let val = series[0];
  for (let i = 1; i < series.length; i++) {
    val = k * series[i] + (1 - k) * val;
  }
  return val;
}

export function kaufmanEfficiency(series: readonly number[], lookback: number): number {
  if (series.length <= lookback) return 0;
  const first = series[series.length - 1 - lookback];
  const last = series[series.length - 1];
  const netMove = Math.abs(last - first);
  let sumAbsSteps = 0;
  for (let i = series.length - lookback; i < series.length; i++) {
    sumAbsSteps += Math.abs(series[i] - series[i - 1]);
  }
  return sumAbsSteps > 0 ? netMove / sumAbsSteps : 0;
}

export function wilderRsi(series: readonly number[], period = 10): number {
  if (series.length <= period) return 50;
  let up = 0;
  let down = 0;
  for (let i = series.length - period; i < series.length; i++) {
    const diff = series[i] - series[i - 1];
    if (diff >= 0) up += diff;
    else down -= diff;
  }
  if (down === 0) return 100;
  const rs = up / down;
  return 100 - 100 / (1 + rs);
}

export function downsideWeighted4hVariance(closes15m: readonly number[]): number {
  if (closes15m.length < 6) return 0.0005;
  const tail = closes15m.slice(-49);
  const logRets: number[] = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i] > 0 && tail[i - 1] > 0) {
      logRets.push(Math.log(tail[i] / tail[i - 1]));
    }
  }
  if (logRets.length < 4) return 0.0005;
  const avg = logRets.reduce((a, b) => a + b, 0) / logRets.length;
  let acc = 0;
  for (const r of logRets) {
    const d = r - avg;
    // Penalize negative 15m shocks 2.3x harder to match CRRA(gamma=10) concavity
    acc += r < 0 ? 2.3 * d * d : d * d;
  }
  const barVar = acc / logRets.length;
  return Math.max(barVar * 16, 2.5e-5);
}

export function currentUtcDateString(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function refreshUtcSplitGuard(
  prev: UtcSplitGuard | null,
  utcDay: string,
  navNow: number,
  initialCapital = 100_000,
  params: AllocatorParams = DEFAULT_ALLOCATOR_PARAMS,
): UtcSplitGuard {
  if (!prev || prev.utcDay !== utcDay) {
    const anchor = prev ? navNow : initialCapital;
    return {
      utcDay,
      anchorNav: anchor,
      peakNav: Math.max(anchor, navNow),
      haltedToday: false,
      exposureMultiplier: 1.0,
    };
  }
  const peakNav = Math.max(prev.peakNav, navNow);
  const splitReturn = (navNow - prev.anchorNav) / prev.anchorNav;
  const peakReturn = (peakNav - prev.anchorNav) / prev.anchorNav;
  const trailDrop = (navNow - peakNav) / peakNav;

  let halted = prev.haltedToday;
  let mult = 1.0;

  if (splitReturn <= params.splitStopLoss) {
    halted = true;
    mult = 0;
  } else if (peakReturn >= params.splitLockTrigger && trailDrop <= -params.splitLockTrail) {
    halted = true;
    mult = 0;
  } else if (splitReturn <= 0.55 * params.splitStopLoss) {
    mult = 0.45;
  } else if (peakReturn >= 0.0028) {
    mult = 0.65;
  }

  return { utcDay, anchorNav: prev.anchorNav, peakNav, haltedToday: halted, exposureMultiplier: halted ? 0 : mult };
}

export function scoreSinglePair(
  item: MarketFeedItem,
  params: AllocatorParams = DEFAULT_ALLOCATOR_PARAMS,
): PairSignalScore {
  const closes = item.candles.map((c) => c.close);
  const px = item.mid;

  const emaFast = expMovingAverage(closes.slice(-16), 4);
  const emaMid = expMovingAverage(closes.slice(-36), 12);
  const emaMacro = expMovingAverage(closes.slice(-64), 32);

  const ker = kaufmanEfficiency(closes, Math.min(20, closes.length - 1));
  const rsi10 = wilderRsi(closes, 10);
  const variance4h = downsideWeighted4hVariance(closes);

  const idx4h = Math.max(0, closes.length - 17);
  const idx1h = Math.max(0, closes.length - 5);
  const ret4h = closes[idx4h] > 0 ? (px - closes[idx4h]) / closes[idx4h] : 0;
  const ret1h = closes[idx1h] > 0 ? (px - closes[idx1h]) / closes[idx1h] : 0;
  const lastStep = closes.length >= 2 ? (px - closes[closes.length - 2]) / closes[closes.length - 2] : 0;

  const recent16 = item.candles.slice(-16);
  let pv = 0;
  let vv = 0;
  for (const c of recent16) {
    pv += c.vwap * c.volume;
    vv += c.volume;
  }
  const vwap4h = vv > 0 ? pv / vv : item.vwap24h;
  const vwapPremium = vwap4h > 0 ? (px - vwap4h) / vwap4h : 0;

  let expected4hReturn = 0;
  const alignedTrend = px >= emaFast * 0.9985 && emaFast > emaMid && emaMid > emaMacro;
  const parabolicBlowoff = ret1h > 0.035 && rsi10 > 88;
  if (alignedTrend && ker >= 0.12 && !parabolicBlowoff) {
    const slope = Math.max(0, ((emaFast - emaMid) / px) * 2.6 + ((emaMid - emaMacro) / px) * 1.6);
    const mom = 0.32 * Math.max(0, ret4h) + 0.35 * Math.max(0, ret1h);
    const vwapTerm = Math.max(-0.0008, Math.min(0.0018, 0.35 * vwapPremium));
    const obTerm = 0.0015 * item.depthImbalance;
    expected4hReturn = (slope + mom + vwapTerm + obTerm) * Math.min(1.35, 0.72 + ker);
  }

  // Tight-spread L2 bid-wall absorption inside an intact medium/macro uptrend
  if (
    item.spreadFrac <= 0.0005 &&
    px >= emaMid * 0.998 &&
    emaMid > emaMacro &&
    rsi10 >= 35 &&
    rsi10 <= 68 &&
    item.depthImbalance >= 0.38
  ) {
    const bookEdge = 0.0026 + 0.0018 * item.depthImbalance + 0.15 * Math.max(0, ret4h);
    expected4hReturn = Math.max(expected4hReturn, bookEdge);
  }

  // Intact macro-uptrend oversold dip recovery with bid-side depth support and bounded 4h drawdown
  const macroSupport = px > emaMacro * 0.996 && emaMid >= emaMacro * 0.998 && ret4h >= -0.004;
  const dipBounce = rsi10 >= 28 && rsi10 <= 44 && lastStep > 0 && item.depthImbalance >= -0.04;
  if (macroSupport && dipBounce) {
    const bounceEdge = 0.0038 + 0.00012 * (45 - rsi10) + 0.0014 * Math.max(0, item.depthImbalance);
    expected4hReturn = Math.max(expected4hReturn, bounceEdge);
  }

  if (emaFast < emaMid && emaMid < emaMacro && ret1h < 0) {
    expected4hReturn = -Math.abs(ret4h) * 0.5;
  }

  const costHurdle = 2 * params.venueFeeSide + item.spreadFrac + params.slippageBuffer;
  const netEdge = expected4hReturn - costHurdle;

  const riskBudgetCap = Math.min(params.maxAssetCap, params.maxAssetHorizonVol / Math.sqrt(variance4h));
  const kellyWeight =
    netEdge > 0 ? Math.min(riskBudgetCap, netEdge / (params.crraGamma * variance4h)) : 0;

  return {
    symbol: item.symbol,
    defensiveGold: item.defensiveGold,
    expected4hReturn,
    costHurdle,
    netEdge,
    variance4h,
    kaufmanEr: ker,
    rsi10,
    kellyWeight,
    finalWeight: 0,
  };
}

export function computeAllocationPlan(
  feed: ReadonlyMap<string, MarketFeedItem>,
  guard: UtcSplitGuard,
  params: AllocatorParams = DEFAULT_ALLOCATOR_PARAMS,
): AllocationPlan {
  const scores: PairSignalScore[] = [];
  let positiveCryptoCount = 0;
  let cryptoUniverseCount = 0;

  for (const item of feed.values()) {
    const s = scoreSinglePair(item, params);
    scores.push(s);
    if (!item.defensiveGold) {
      cryptoUniverseCount++;
      if (s.expected4hReturn > 0) positiveCryptoCount++;
    }
  }

  if (guard.haltedToday || guard.exposureMultiplier <= 0) {
    return { regime: 'halted', grossExposure: 0, scores, weightsBySymbol: new Map() };
  }

  const breadth = cryptoUniverseCount > 0 ? positiveCryptoCount / cryptoUniverseCount : 0;
  const btc = scores.find((s) => s.symbol === 'BTC-USD');
  const btcWeak = btc ? btc.expected4hReturn <= 0 : true;

  let regime: AllocationPlan['regime'] = 'neutral';
  let capMultiplier = 0.85;
  if (breadth >= 0.45 && !btcWeak) {
    regime = 'expansion';
    capMultiplier = 1.0;
  } else if (breadth < 0.2 && btcWeak) {
    regime = 'defensive';
    capMultiplier = 0.5;
  }

  for (const s of scores) {
    if (regime === 'defensive' && !s.defensiveGold) {
      s.kellyWeight *= 0.4;
    } else if (regime === 'defensive' && s.defensiveGold && s.kellyWeight > 0) {
      s.kellyWeight = Math.min(params.maxAssetCap, s.kellyWeight * 1.25);
    }
  }

  scores.sort((a, b) => b.netEdge / Math.sqrt(b.variance4h) - a.netEdge / Math.sqrt(a.variance4h));
  const selected = scores.filter((s) => s.kellyWeight >= 0.015).slice(0, 5);

  const allowedGross = params.maxPortfolioCap * capMultiplier * guard.exposureMultiplier;
  const rawGross = selected.reduce((acc, s) => acc + s.kellyWeight, 0);
  const scale = rawGross > allowedGross && rawGross > 0 ? allowedGross / rawGross : 1.0;

  const weightsBySymbol = new Map<string, number>();
  let grossExposure = 0;
  for (const s of selected) {
    const w = s.kellyWeight * scale;
    if (w >= 0.012) {
      s.finalWeight = w;
      weightsBySymbol.set(s.symbol, w);
      grossExposure += w;
    }
  }

  return { regime, grossExposure, scores, weightsBySymbol };
}
