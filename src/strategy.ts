// Kestrel CRRA(gamma=10) Volatility-Targeted Crypto Strategy Engine (Node 22+, stdlib only).
// Optimizes annualized Manipulation-Proof Performance Measure MPPM(gamma=10) over 12-hour UTC splits:
//   MPPM(gamma) = (365 / (1 - gamma)) * ln((1 / T) * sum_t ((1 + r_t) / (1 + rf_t))^(1 - gamma))
// Combines multi-horizon Kraken OHLC trend, Kaufman Efficiency Ratio, VWAP alignment, and L2 order-book
// imbalance with explicit 20bps+spread fee hurdles, fractional Merton-Kelly weights, and per-UTC-split
// high-water-mark profit locking + left-tail drawdown circuit breakers.

import type { MarketSnapshot, OhlcBar } from './kraken.ts';

export interface SplitReturnInput {
  returnPct: number; // decimal return r_t, e.g. 0.012 for +1.2%
  rfPct: number; // decimal risk-free return rf_t
}

export interface SplitShieldState {
  dayKey: string;
  openEquity: number;
  peakEquity: number;
  lockedForDay: boolean;
  lockReason: string | null;
}

export interface StrategyConfig {
  gammaEffective: number;
  venueFeeBpsPerSide: number;
  safetyEdgeBps: number;
  maxSingleWeight: number;
  maxGrossWeight: number;
  rebalanceBandWeight: number;
  minOrderUsd: number;
  splitTakeProfitHard: number;
  splitTrailArmReturn: number;
  splitTrailGiveback: number;
  splitSoftDrawdown: number;
  splitHardDrawdown: number;
}

export const DEFAULT_STRATEGY_CONFIG: StrategyConfig = {
  gammaEffective: 11.5,
  venueFeeBpsPerSide: 10.0,
  safetyEdgeBps: 5.0,
  maxSingleWeight: 0.15,
  maxGrossWeight: 0.48,
  rebalanceBandWeight: 0.025,
  minOrderUsd: 120,
  splitTakeProfitHard: 0.016,
  splitTrailArmReturn: 0.008,
  splitTrailGiveback: 0.0022,
  splitSoftDrawdown: -0.0045,
  splitHardDrawdown: -0.007,
};

export interface AssetSignal {
  symbol: string;
  expectedHorizonReturn: number;
  costHurdle: number;
  netAlpha: number;
  horizonVariance: number;
  efficiencyRatio: number;
  rawWeight: number;
  targetWeight: number;
}

export interface PortfolioDecision {
  regime: 'normal' | 'defensive_breadth' | 'split_profit_locked' | 'split_drawdown_halt' | 'split_drawdown_throttled';
  splitReturn: number;
  splitPeakReturn: number;
  grossTargetWeight: number;
  signals: AssetSignal[];
  targetWeights: Map<string, number>;
}

/** Exact competition MPPM(gamma) scorer over daily/12h UTC splits (365 periods/year). */
export function computeMppm(
  splits: readonly SplitReturnInput[],
  gamma = 10,
  liquidated = false,
  periodsPerYear = 365,
): number {
  if (liquidated) return -100;
  if (splits.length === 0) return 0;
  const exponent = 1 - gamma;
  let sumG = 0;
  for (const s of splits) {
    if (1 + s.returnPct <= 0 || 1 + s.rfPct <= 0) {
      return -100;
    }
    const grossRatio = (1 + s.returnPct) / (1 + s.rfPct);
    sumG += Math.pow(grossRatio, exponent);
  }
  const meanG = sumG / splits.length;
  if (!(meanG > 0) || !Number.isFinite(meanG)) return -100;
  return (periodsPerYear / exponent) * Math.log(meanG);
}

export function utcDayKey(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export function updateSplitShield(
  prev: SplitShieldState | null,
  currentDayKey: string,
  currentEquity: number,
  windowSplitOpenEquity?: number,
  cfg: StrategyConfig = DEFAULT_STRATEGY_CONFIG,
): SplitShieldState {
  const effectiveOpen =
    windowSplitOpenEquity && windowSplitOpenEquity > 0
      ? windowSplitOpenEquity
      : prev && prev.dayKey === currentDayKey && prev.openEquity > 0
        ? prev.openEquity
        : currentEquity;

  if (!prev || prev.dayKey !== currentDayKey) {
    return {
      dayKey: currentDayKey,
      openEquity: effectiveOpen,
      peakEquity: Math.max(effectiveOpen, currentEquity),
      lockedForDay: false,
      lockReason: null,
    };
  }

  const peakEquity = Math.max(prev.peakEquity, effectiveOpen, currentEquity);
  const splitReturn = (currentEquity - effectiveOpen) / effectiveOpen;
  const splitPeakReturn = (peakEquity - effectiveOpen) / effectiveOpen;
  const givebackFromPeak = splitPeakReturn - splitReturn;

  let lockedForDay = prev.lockedForDay;
  let lockReason = prev.lockReason;

  if (!lockedForDay) {
    if (splitReturn >= cfg.splitTakeProfitHard) {
      lockedForDay = true;
      lockReason = `split_hard_tp(${(splitReturn * 100).toFixed(2)}%)`;
    } else if (splitPeakReturn >= cfg.splitTrailArmReturn && givebackFromPeak >= cfg.splitTrailGiveback) {
      lockedForDay = true;
      lockReason = `split_trail_lock(peak=${(splitPeakReturn * 100).toFixed(2)}%,now=${(splitReturn * 100).toFixed(2)}%)`;
    } else if (splitReturn <= cfg.splitHardDrawdown) {
      lockedForDay = true;
      lockReason = `split_dd_circuit(${(splitReturn * 100).toFixed(2)}%)`;
    }
  }

  return {
    dayKey: currentDayKey,
    openEquity: effectiveOpen,
    peakEquity,
    lockedForDay,
    lockReason,
  };
}

/** Kaufman Efficiency Ratio in [0, 1]: 1 = monotonic trend, 0 = pure mean-reverting chop. */
export function computeEfficiencyRatio(closes: readonly number[], windowBars = 16): number {
  if (closes.length < 3) return 0;
  const slice = closes.slice(-Math.min(closes.length, windowBars + 1));
  if (slice.length < 3) return 0;
  const netMove = Math.abs(slice[slice.length - 1] - slice[0]);
  let pathLength = 0;
  for (let i = 1; i < slice.length; i++) {
    pathLength += Math.abs(slice[i] - slice[i - 1]);
  }
  return pathLength > 0 ? netMove / pathLength : 0;
}

function computeEma(values: readonly number[], span: number): number {
  if (values.length === 0) return 0;
  const alpha = 2 / (span + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = alpha * values[i] + (1 - alpha) * ema;
  }
  return ema;
}

function computeRsi(closes: readonly number[], period = 10): number {
  if (closes.length <= period) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff > 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = gains / losses;
  return 100 - 100 / (1 + rs);
}

/** Estimate 4-hour (16 x 15m bar) expected return and downside-weighted variance + L2 book confirmation. */
export function evaluateAssetSignal(
  snap: MarketSnapshot,
  cfg: StrategyConfig = DEFAULT_STRATEGY_CONFIG,
): AssetSignal {
  const bars: readonly OhlcBar[] = snap.bars5m;
  const closes = bars.length > 0 ? [...bars.map((b) => b.close), snap.mid] : [snap.mid];
  const costHurdle = (2 * cfg.venueFeeBpsPerSide + snap.spreadBps + cfg.safetyEdgeBps) / 10_000;

  if (closes.length < 18) {
    return {
      symbol: snap.symbol,
      expectedHorizonReturn: 0,
      costHurdle,
      netAlpha: -costHurdle,
      horizonVariance: 0.0004,
      efficiencyRatio: 0,
      rawWeight: 0,
      targetWeight: 0,
    };
  }

  // Realized 15-minute log-return variance scaled to a 4-hour (16-bar) holding horizon
  const logRets: number[] = [];
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) {
      logRets.push(Math.log(closes[i] / closes[i - 1]));
    }
  }
  const meanBarRet = logRets.reduce((a, b) => a + b, 0) / Math.max(1, logRets.length);
  let weightedBarVar = 0;
  for (const r of logRets) {
    const diff = r - meanBarRet;
    const penalty = r < 0 ? 1.5 : 1.0;
    weightedBarVar += penalty * diff * diff;
  }
  weightedBarVar /= Math.max(1, logRets.length - 1);
  const horizonBars = 16; // 4 hours of 15m bars
  const horizonVariance = Math.max(2.5e-5, weightedBarVar * horizonBars);

  const emaFast = computeEma(closes.slice(-16), 5); // ~1.25h
  const emaMed = computeEma(closes.slice(-32), 14); // ~3.5h
  const emaSlow = computeEma(closes, 32); // ~8h

  const trendFastMed = emaMed > 0 ? (emaFast - emaMed) / emaMed : 0;
  const trendMedSlow = emaSlow > 0 ? (emaMed - emaSlow) / emaSlow : 0;
  const ret4h =
    closes.length >= 17 && closes[closes.length - 17] > 0
      ? (snap.mid - closes[closes.length - 17]) / closes[closes.length - 17]
      : 0;
  const ret1h =
    closes.length >= 5 && closes[closes.length - 5] > 0
      ? (snap.mid - closes[closes.length - 5]) / closes[closes.length - 5]
      : 0;

  // Rolling 4-hour VWAP support check
  const recentBars = bars.slice(-16);
  let pvSum = 0;
  let volSum = 0;
  for (const b of recentBars) {
    if (b.vwap > 0 && b.volume > 0) {
      pvSum += b.vwap * b.volume;
      volSum += b.volume;
    }
  }
  const vwap4h = volSum > 0 ? pvSum / volSum : snap.vwap24h;
  const vwapEdge = vwap4h > 0 ? (snap.mid - vwap4h) / vwap4h : 0;

  const ker = computeEfficiencyRatio(closes, 16);
  const efficiencyScale = 0.45 + 0.85 * ker;

  // Component 1: Horizon-scaled 4h trend continuation
  const trendDrift = efficiencyScale * (1.35 * trendFastMed + 0.90 * trendMedSlow + 0.45 * ret4h);

  // Component 2: Constructive pullback bounce inside an intact 4h uptrend
  const rsi10 = computeRsi(closes, 10);
  const constructiveStructure = ret4h > 0.0025 && emaMed >= emaSlow * 0.999;
  const pullbackBounce =
    constructiveStructure && ret1h < -0.001 && ret1h > -0.009 && rsi10 >= 28 && rsi10 <= 48 && snap.orderBookImbalance > -0.15
      ? Math.min(0.0048, 0.55 * ret4h + 0.0015)
      : 0;

  // Component 3: L2 order-book imbalance + VWAP confirmation
  const microAlpha = 0.15 * Math.max(-0.015, Math.min(0.015, vwapEdge)) + 0.0018 * snap.orderBookImbalance;

  const rawDrift = trendDrift + pullbackBounce + microAlpha;
  const expectedHorizonReturn =
    snap.mid >= emaMed || pullbackBounce > 0 ? rawDrift : Math.min(0, rawDrift);
  const netAlpha = expectedHorizonReturn - costHurdle;

  const volBudgetCap = Math.min(cfg.maxSingleWeight, 0.0024 / Math.sqrt(horizonVariance));
  const rawWeight =
    netAlpha > 0
      ? Math.min(volBudgetCap, netAlpha / (cfg.gammaEffective * horizonVariance))
      : 0;

  return {
    symbol: snap.symbol,
    expectedHorizonReturn,
    costHurdle,
    netAlpha,
    horizonVariance,
    efficiencyRatio: ker,
    rawWeight,
    targetWeight: rawWeight,
  };
}

export function buildPortfolioTargets(
  snapshots: ReadonlyMap<string, MarketSnapshot>,
  shield: SplitShieldState,
  currentEquity: number,
  cfg: StrategyConfig = DEFAULT_STRATEGY_CONFIG,
): PortfolioDecision {
  const splitReturn = shield.openEquity > 0 ? (currentEquity - shield.openEquity) / shield.openEquity : 0;
  const splitPeakReturn = shield.openEquity > 0 ? (shield.peakEquity - shield.openEquity) / shield.openEquity : 0;

  const signals: AssetSignal[] = [];
  for (const snap of snapshots.values()) {
    signals.push(evaluateAssetSignal(snap, cfg));
  }
  signals.sort((a, b) => b.rawWeight - a.rawWeight);

  if (shield.lockedForDay) {
    const zeroMap = new Map<string, number>();
    for (const s of signals) {
      s.targetWeight = 0;
      zeroMap.set(s.symbol, 0);
    }
    const isDd = shield.lockReason?.startsWith('split_dd') ?? false;
    return {
      regime: isDd ? 'split_drawdown_halt' : 'split_profit_locked',
      splitReturn,
      splitPeakReturn,
      grossTargetWeight: 0,
      signals,
      targetWeights: zeroMap,
    };
  }

  // Measure crypto beta breadth on liquid majors
  const majorSymbols = ['BTC-USD', 'ETH-USD', 'SOL-USD', 'XRP-USD'];
  const majorDrifts = signals
    .filter((s) => majorSymbols.includes(s.symbol))
    .map((s) => s.expectedHorizonReturn);
  const avgMajorDrift =
    majorDrifts.length > 0 ? majorDrifts.reduce((a, b) => a + b, 0) / majorDrifts.length : 0;

  let regime: PortfolioDecision['regime'] = 'normal';
  let grossCap = cfg.maxGrossWeight;

  if (splitReturn <= cfg.splitSoftDrawdown) {
    regime = 'split_drawdown_throttled';
    grossCap *= 0.30;
  } else if (avgMajorDrift < -0.0012) {
    regime = 'defensive_breadth';
    grossCap *= 0.50;
  }

  // Keep only top 4 highest-conviction positive-alpha assets to prevent diluted fee drag
  const activeCandidates = signals.filter((s) => {
    const snap = snapshots.get(s.symbol);
    if (regime === 'defensive_breadth' && snap && !snap.defensive) {
      return s.rawWeight > 0.03;
    }
    return s.rawWeight > 0.015;
  });

  const selectedSet = new Set(activeCandidates.slice(0, 4).map((s) => s.symbol));
  let sumRaw = 0;
  for (const s of signals) {
    if (!selectedSet.has(s.symbol)) {
      s.targetWeight = 0;
    } else {
      s.targetWeight = s.rawWeight;
      sumRaw += s.targetWeight;
    }
  }

  if (sumRaw > grossCap && sumRaw > 0) {
    const scale = grossCap / sumRaw;
    for (const s of signals) {
      s.targetWeight *= scale;
    }
    sumRaw = grossCap;
  }

  const targetWeights = new Map<string, number>();
  for (const s of signals) {
    targetWeights.set(s.symbol, Number(s.targetWeight.toFixed(6)));
  }

  return {
    regime,
    splitReturn,
    splitPeakReturn,
    grossTargetWeight: Number(sumRaw.toFixed(6)),
    signals,
    targetWeights,
  };
}
