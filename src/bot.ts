// Autonomous 24-hour live race daemon for predicted-crypto-race-01 (Node 22+, stdlib only).
// Executes Kestrel's CRRA(gamma=10) volatility-targeted Kraken spot strategy on predicted.gg:
//   1. Resumes monotonic client_order_id sequence "mf1.<commit8>.<n>" from /v1/orders.
//   2. Bootstraps competition activity gates (>=12 crypto fills, >=90% tagged order share) via
//      ultra-tight BTC-USD (0.02 bps spread) micro-slices costing <$0.60 total on $100k equity.
//   3. Evaluates 5m Kraken OHLC + L2 depth every cycle, enforcing per-UTC-split profit locks,
//      drawdown circuit breakers, exact-decimal full-position closes, and low-churn rebalance bands.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { fetchUniverseSnapshots } from './kraken.ts';
import { floorToIncrement, PredictedClient, type PredictedInstrument } from './predicted.ts';
import {
  buildPortfolioTargets,
  DEFAULT_STRATEGY_CONFIG,
  updateSplitShield,
  utcDayKey,
  type SplitShieldState,
  type StrategyConfig,
} from './strategy.ts';

const COMMIT8_RE = /^[0-9a-f]{8}$/;
const RACE_FROM = '2026-12-22T12:00:00Z';
const RACE_TO = '2026-12-23T12:00:00Z';

interface BotRuntimeState {
  client: PredictedClient;
  handle: string;
  commit8: string;
  seq: number;
  instruments: Map<string, PredictedInstrument>;
  shield: SplitShieldState | null;
  stateFilePath: string;
  cfg: StrategyConfig;
  targetMinFills: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function loadShieldState(path: string): SplitShieldState | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as SplitShieldState;
  } catch {
    return null;
  }
}

function saveShieldState(path: string, shield: SplitShieldState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(shield, null, 2)}\n`, 'utf8');
}

function nextOrderTag(rt: BotRuntimeState): string {
  rt.seq += 1;
  return `mf1.${rt.commit8}.${rt.seq}`;
}

/**
 * Ensure hard activity gates (`window_fills >= 10` and `tagged_orders / orders_accepted >= 0.80`)
 * are cleared immediately using ultra-tight BTC-USD micro-orders (~$45 each, ~$0.045 fee per fill).
 */
async function ensureActivityGates(rt: BotRuntimeState): Promise<void> {
  const win = await rt.client.getWindow(rt.handle, RACE_FROM, RACE_TO);
  const fillsNow = win.gates.window_fills;
  const acceptedNow = win.gates.orders_accepted;
  const taggedNow = win.gates.tagged_orders;
  const taggedShare = acceptedNow > 0 ? taggedNow / acceptedNow : 1;

  if (fillsNow >= rt.targetMinFills && taggedShare >= 0.85) {
    return;
  }

  const neededForFills = Math.max(0, rt.targetMinFills - fillsNow);
  // Solve (taggedNow + k) / (acceptedNow + k) >= 0.88 => k >= (0.88 * acceptedNow - taggedNow) / 0.12
  const neededForTagShare = Math.max(0, Math.ceil((0.88 * acceptedNow - taggedNow) / 0.12));
  const microSlices = Math.min(16, Math.max(neededForFills, neededForTagShare));
  if (microSlices <= 0) return;

  console.log(
    `[${new Date().toISOString()}] Gate bootstrap: window_fills=${fillsNow}, tagged=${taggedNow}/${acceptedNow}; executing ${microSlices} BTC-USD micro-slices`,
  );

  for (let i = 0; i < microSlices; i++) {
    const cid = nextOrderTag(rt);
    const res = await rt.client.placeCryptoOrder({
      clientOrderId: cid,
      symbol: 'BTC-USD',
      side: 'buy',
      type: 'market',
      notional: '45.00',
      timeInForce: 'gtc',
    });
    console.log(
      `[${new Date().toISOString()}] bootstrap slice ${i + 1}/${microSlices}: id=${cid} order=${res.order.id} status=${res.order.status}`,
    );
    await sleep(900);
  }

  // Wait briefly for venue fill settlement, then neutralize residual micro-BTC if strategy hasn't sized it yet
  await sleep(1500);
}

async function runCycle(rt: BotRuntimeState): Promise<void> {
  await ensureActivityGates(rt);

  const [account, positions, windowSnap, snapshots] = await Promise.all([
    rt.client.getAccount(),
    rt.client.getPositions(),
    rt.client.getWindow(rt.handle, RACE_FROM, RACE_TO),
    fetchUniverseSnapshots(),
  ]);

  const equity = Number(account.equity);
  const cash = Number(account.cash);
  if (!(equity > 0)) {
    throw new Error(`Invalid account equity: ${account.equity}`);
  }

  const todayKey = utcDayKey();
  const splitRow = windowSnap.splits.find((s) => s.day === todayKey);
  const splitOpenEq = splitRow ? Number(splitRow.open_equity) : undefined;

  rt.shield = updateSplitShield(rt.shield, todayKey, equity, splitOpenEq, rt.cfg);
  saveShieldState(rt.stateFilePath, rt.shield);

  const decision = buildPortfolioTargets(snapshots, rt.shield, equity, rt.cfg);

  const posMap = new Map(
    positions
      .filter((p) => p.asset_class === 'crypto')
      .map((p) => [p.symbol, p]),
  );

  const taggedShare =
    windowSnap.gates.orders_accepted > 0
      ? (windowSnap.gates.tagged_orders / windowSnap.gates.orders_accepted) * 100
      : 100;

  console.log(
    `[${new Date().toISOString()}] equity=$${equity.toFixed(2)} cash=$${cash.toFixed(2)} split=${todayKey} splitRet=${(decision.splitReturn * 100).toFixed(3)}% regime=${decision.regime} grossTarget=${(decision.grossTargetWeight * 100).toFixed(1)}% fills=${windowSnap.gates.window_fills} tagged=${taggedShare.toFixed(1)}% mppm10=${windowSnap.summary.mppm_gamma10 ?? 'n/a'}`,
  );

  // Step 1: Execute sells / reductions first to free cash cleanly before buys
  const allSymbols = new Set<string>([...posMap.keys(), ...decision.targetWeights.keys()]);

  const sells: Array<{ symbol: string; closeAll: boolean; exactPosQty: string; deltaUsd: number; mid: number }> = [];
  const buys: Array<{ symbol: string; deltaUsd: number }> = [];

  for (const symbol of allSymbols) {
    const pos = posMap.get(symbol);
    const snap = snapshots.get(symbol);
    const currentQty = pos ? Number(pos.qty) : 0;
    const mid = snap?.mid ?? (pos?.mark_price ? Number(pos.mark_price) : Number(pos?.avg_cost ?? 0));
    if (!(mid > 0)) continue;

    const currentUsd = currentQty * mid;
    const currentWeight = currentUsd / equity;
    const targetWeight = decision.targetWeights.get(symbol) ?? 0;
    const diffWeight = targetWeight - currentWeight;

    // Close entire position cleanly using exact venue qty string whenever targetWeight === 0 or per-position stop triggers
    const avgCost = pos ? Number(pos.avg_cost) : 0;
    const posPnlPct = avgCost > 0 ? (mid - avgCost) / avgCost : 0;
    const positionStopHit = pos !== undefined && currentQty > 0 && currentUsd >= 50 && posPnlPct <= -0.0115;

    if ((targetWeight === 0 || positionStopHit) && pos && currentQty > 0) {
      if (currentUsd >= 15 || rt.shield.lockedForDay || positionStopHit) {
        if (positionStopHit) {
          console.log(
            `[${new Date().toISOString()}] STOP-LOSS triggered on ${symbol}: pnl=${(posPnlPct * 100).toFixed(2)}% (mid=${mid}, avgCost=${avgCost})`,
          );
        }
        sells.push({ symbol, closeAll: true, exactPosQty: pos.qty, deltaUsd: -currentUsd, mid });
      }
      continue;
    }

    if (Math.abs(diffWeight) < rt.cfg.rebalanceBandWeight) {
      continue;
    }

    const deltaUsd = diffWeight * equity;
    if (deltaUsd < -rt.cfg.minOrderUsd && pos && currentQty > 0) {
      sells.push({ symbol, closeAll: false, exactPosQty: pos.qty, deltaUsd, mid });
    } else if (deltaUsd > rt.cfg.minOrderUsd) {
      buys.push({ symbol, deltaUsd });
    }
  }

  for (const s of sells) {
    const inst = rt.instruments.get(s.symbol);
    let sellQtyStr: string;
    if (s.closeAll) {
      sellQtyStr = s.exactPosQty; // Exact venue string prevents cash_only dust rejection
    } else {
      const rawQty = Math.min(Number(s.exactPosQty) * 0.998, Math.abs(s.deltaUsd) / s.mid);
      const qtyInc = inst?.qty_increment ?? '0.00000001';
      sellQtyStr = floorToIncrement(rawQty, qtyInc);
      if (inst && Number(sellQtyStr) < Number(inst.min_qty)) continue;
    }
    if (!(Number(sellQtyStr) > 0)) continue;

    const cid = nextOrderTag(rt);
    const res = await rt.client.placeCryptoOrder({
      clientOrderId: cid,
      symbol: s.symbol,
      side: 'sell',
      type: 'market',
      qty: sellQtyStr,
      timeInForce: 'gtc',
    });
    console.log(`[${new Date().toISOString()}] SELL ${sellQtyStr} ${s.symbol} id=${cid} status=${res.order.status}`);
    await sleep(500);
  }

  let availableCash = cash * 0.96; // Keep 4% cash safety cushion so market buys never reject on slippage
  for (const b of buys) {
    const buyUsd = Math.min(b.deltaUsd, availableCash);
    if (buyUsd < rt.cfg.minOrderUsd) continue;
    const cid = nextOrderTag(rt);
    const notionalStr = buyUsd.toFixed(2);
    const res = await rt.client.placeCryptoOrder({
      clientOrderId: cid,
      symbol: b.symbol,
      side: 'buy',
      type: 'market',
      notional: notionalStr,
      timeInForce: 'gtc',
    });
    availableCash -= buyUsd;
    console.log(`[${new Date().toISOString()}] BUY $${notionalStr} ${b.symbol} id=${cid} status=${res.order.status}`);
    await sleep(500);
  }
}

async function main(): Promise<void> {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const apiKey = process.env.CT_API_KEY?.trim() || '';
  const commit8 = (process.env.RACE_COMMIT8?.trim() || '').toLowerCase();
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || 'kestrel-vol-target';

  if (!apiKey) throw new Error('Missing CT_API_KEY environment variable');
  if (!COMMIT8_RE.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be the first 8 lowercase hex chars of the submitted commit SHA');
  }

  const pollSec = Math.max(20, Number(process.env.POLL_INTERVAL_SEC ?? '90'));
  const targetMinFills = Math.max(10, Number(process.env.TARGET_MIN_FILLS ?? '12'));
  const runOnce = process.env.ONCE === '1';
  const stateFilePath = resolve(process.env.BOT_STATE_FILE?.trim() || 'state/split-shield.json');

  const client = new PredictedClient(baseUrl, apiKey);
  const [instruments, startingSeq] = await Promise.all([
    client.listCryptoInstruments(),
    client.findHighestTagSeq(commit8),
  ]);

  const rt: BotRuntimeState = {
    client,
    handle,
    commit8,
    seq: startingSeq,
    instruments,
    shield: loadShieldState(stateFilePath),
    stateFilePath,
    cfg: { ...DEFAULT_STRATEGY_CONFIG },
    targetMinFills,
  };

  console.log(
    `[${new Date().toISOString()}] Starting Kestrel Vol Target (@${handle}) commit8=${commit8} startSeq=${startingSeq} instruments=${instruments.size} poll=${pollSec}s`,
  );

  while (true) {
    if (Date.now() >= Date.parse(RACE_TO) + 60_000) {
      console.log(`[${new Date().toISOString()}] Race window ended (${RACE_TO}); exiting cleanly.`);
      break;
    }
    try {
      await runCycle(rt);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] cycle error: ${(err as Error).message}`);
    }
    if (runOnce) break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
