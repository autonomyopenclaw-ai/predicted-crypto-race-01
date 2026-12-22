import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadUniverseMarketFeed } from './kraken.ts';
import {
  PredictedVenueClient,
  recoverOrderSequenceCounter,
  roundDownOrderQty,
  type VenueInstrument,
} from './predicted.ts';
import {
  DEFAULT_ALLOCATOR_PARAMS,
  computeAllocationPlan,
  currentUtcDateString,
  refreshUtcSplitGuard,
  type UtcSplitGuard,
} from './strategy.ts';

interface DaemonCheckpoint {
  commit8: string;
  nextTagSeq: number;
  gateSlicesCompleted: boolean;
  splitGuard: UtcSplitGuard | null;
}

const CONTEST_START_ISO = '2026-12-22T12:00:00Z';
const CONTEST_END_ISO = '2026-12-23T12:00:00Z';
const CONTEST_END_GRACE_MS = Date.parse('2026-12-23T12:01:00Z');
const LOOP_INTERVAL_MS = 90_000;
const POSITION_HARD_STOP = -0.0115;

function readCheckpoint(filePath: string, commit8: string): DaemonCheckpoint {
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as DaemonCheckpoint;
      if (parsed.commit8 === commit8) return parsed;
    } catch {
      // Rebuild fresh checkpoint on parse failure
    }
  }
  return { commit8, nextTagSeq: 0, gateSlicesCompleted: false, splitGuard: null };
}

function saveCheckpoint(filePath: string, cp: DaemonCheckpoint): void {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(cp, null, 2)}\n`, { mode: 0o600 });
}

function allocateOrderTag(cp: DaemonCheckpoint, stateFile: string): string {
  cp.nextTagSeq += 1;
  saveCheckpoint(stateFile, cp);
  return `mf1.${cp.commit8}.${cp.nextTagSeq}`;
}

async function clearContestActivityGates(
  venue: PredictedVenueClient,
  handle: string,
  btcInst: VenueInstrument | undefined,
  cp: DaemonCheckpoint,
  stateFile: string,
): Promise<void> {
  if (cp.gateSlicesCompleted) return;
  const win = await venue.fetchRaceWindowSummary(handle, CONTEST_START_ISO, CONTEST_END_ISO);
  const fillsSoFar = Number(win.gates?.window_fills ?? 0);
  const needed = Math.max(0, 12 - fillsSoFar);

  if (needed === 0) {
    cp.gateSlicesCompleted = true;
    saveCheckpoint(stateFile, cp);
    return;
  }

  const feed = await loadUniverseMarketFeed();
  const btcMid = feed.get('BTC-USD')?.mid ?? 85_000;
  // ~$8 BTC-USD micro-slice clears min_qty (0.00006) for <$0.01 fee per fill
  const sliceQty = roundDownOrderQty(8 / btcMid, btcInst) ?? '0.0001';
  console.log(`[${new Date().toISOString()}] Clearing activity gate: executing ${needed} BTC-USD slices (qty=${sliceQty})`);

  const pairs = Math.ceil(needed / 2);
  for (let i = 0; i < pairs; i++) {
    const buyTag = allocateOrderTag(cp, stateFile);
    const buyRes = await venue.submitCryptoMarketOrder({
      symbol: 'BTC-USD',
      side: 'buy',
      qty: sliceQty,
      clientOrderId: buyTag,
    });
    console.log(`[${new Date().toISOString()}] Gate slice buy ${buyTag}: ${buyRes.order.status} filled=${buyRes.order.filled_qty}`);
    await new Promise((r) => setTimeout(r, 1_100));

    const positions = await venue.fetchOpenPositions();
    const btcPos = positions.find((p) => p.symbol === 'BTC-USD');
    if (btcPos && Number(btcPos.qty) > 0) {
      const sellQty =
        i === pairs - 1
          ? btcPos.qty
          : roundDownOrderQty(Math.min(Number(sliceQty), Number(btcPos.qty)), btcInst) ?? btcPos.qty;
      const sellTag = allocateOrderTag(cp, stateFile);
      const sellRes = await venue.submitCryptoMarketOrder({
        symbol: 'BTC-USD',
        side: 'sell',
        qty: sellQty,
        clientOrderId: sellTag,
      });
      console.log(`[${new Date().toISOString()}] Gate slice sell ${sellTag}: ${sellRes.order.status} filled=${sellRes.order.filled_qty}`);
      await new Promise((r) => setTimeout(r, 1_100));
    }
  }

  const updated = await venue.fetchRaceWindowSummary(handle, CONTEST_START_ISO, CONTEST_END_ISO);
  console.log(
    `[${new Date().toISOString()}] Gate status: window_fills=${String(updated.gates?.window_fills)} tagged=${String(updated.gates?.tagged_orders)}/${String(updated.gates?.orders_accepted)} out_of_class=${String(updated.gates?.out_of_class_fills)}`,
  );
  if (Number(updated.gates?.window_fills ?? 0) >= 10) {
    cp.gateSlicesCompleted = true;
    saveCheckpoint(stateFile, cp);
  }
}

async function runRebalanceCycle(
  venue: PredictedVenueClient,
  instruments: ReadonlyMap<string, VenueInstrument>,
  cp: DaemonCheckpoint,
  stateFile: string,
): Promise<void> {
  const [wallet, positions, feed] = await Promise.all([
    venue.fetchAccountWallet(),
    venue.fetchOpenPositions(),
    loadUniverseMarketFeed(),
  ]);

  let cashNow = Number(wallet.cash);
  const posMap = new Map(positions.map((p) => [p.symbol, p]));
  let navNow = cashNow;
  for (const p of positions) {
    const fallbackPx = Number(p.market_price ?? p.current_price ?? p.avg_cost ?? p.avg_entry_price ?? 0);
    const mark = feed.get(p.symbol)?.mid ?? fallbackPx;
    navNow += Number(p.qty) * mark;
  }

  cp.splitGuard = refreshUtcSplitGuard(cp.splitGuard, currentUtcDateString(), navNow, 100_000, DEFAULT_ALLOCATOR_PARAMS);
  saveCheckpoint(stateFile, cp);

  const plan = computeAllocationPlan(feed, cp.splitGuard, DEFAULT_ALLOCATOR_PARAMS);
  console.log(
    `[${new Date().toISOString()}] NAV=$${navNow.toFixed(2)} cash=$${cashNow.toFixed(2)} split=${cp.splitGuard.utcDay} ` +
      `mult=${cp.splitGuard.exposureMultiplier.toFixed(2)} regime=${plan.regime} targetGross=${(plan.grossExposure * 100).toFixed(1)}%`,
  );

  const considered = new Set<string>([...posMap.keys(), ...plan.weightsBySymbol.keys()]);

  // Execute reductions & full exits first so cash settles immediately before buys
  for (const sym of considered) {
    const pos = posMap.get(sym);
    if (!pos) continue;
    const heldQty = Number(pos.qty);
    if (heldQty <= 0) continue;

    const fallbackPx = Number(pos.market_price ?? pos.current_price ?? pos.avg_cost ?? pos.avg_entry_price ?? 0);
    const mid = feed.get(sym)?.mid ?? fallbackPx;
    if (!(mid > 0)) continue;
    const heldNotional = heldQty * mid;
    const targetWeight = plan.weightsBySymbol.get(sym) ?? 0;
    const currentWeight = heldNotional / navNow;
    const entryCost = Number(pos.avg_cost ?? pos.avg_entry_price ?? 0);
    const openRet = entryCost > 0 ? (mid - entryCost) / entryCost : 0;
    const stopTriggered = heldNotional >= 50 && openRet <= POSITION_HARD_STOP;

    if (targetWeight === 0 || stopTriggered) {
      if (heldNotional >= 15 || cp.splitGuard.haltedToday || stopTriggered) {
        const tag = allocateOrderTag(cp, stateFile);
        const reply = await venue.submitCryptoMarketOrder({
          symbol: sym,
          side: 'sell',
          qty: pos.qty, // Exact Position.qty string avoids residual dust rejection
          clientOrderId: tag,
        });
        console.log(
          `[${new Date().toISOString()}] EXIT ${sym} qty=${pos.qty} tag=${tag} stop=${stopTriggered} status=${reply.order.status}`,
        );
      }
      continue;
    }

    const diffWeight = targetWeight - currentWeight;
    const trimUsd = Math.abs(diffWeight * navNow);
    if (diffWeight < -DEFAULT_ALLOCATOR_PARAMS.rebalanceBand && trimUsd >= 250) {
      const inst = instruments.get(sym);
      const trimQty = roundDownOrderQty(Math.min(heldQty * 0.98, trimUsd / mid), inst);
      if (trimQty && Number(trimQty) * mid >= Number(inst?.min_notional ?? '10')) {
        const tag = allocateOrderTag(cp, stateFile);
        const reply = await venue.submitCryptoMarketOrder({
          symbol: sym,
          side: 'sell',
          qty: trimQty,
          clientOrderId: tag,
        });
        console.log(`[${new Date().toISOString()}] TRIM ${sym} qty=${trimQty} tag=${tag} status=${reply.order.status}`);
      }
    }
  }

  // Refresh wallet cash before entering/adding long spot allocations
  cashNow = Number((await venue.fetchAccountWallet()).cash);
  for (const [sym, targetWeight] of plan.weightsBySymbol.entries()) {
    const mid = feed.get(sym)?.mid ?? 0;
    if (!(mid > 0)) continue;
    const heldQty = Number(posMap.get(sym)?.qty ?? 0);
    const currentWeight = (heldQty * mid) / navNow;
    const addWeight = targetWeight - currentWeight;
    const rawAddUsd = addWeight * navNow;

    if (addWeight >= DEFAULT_ALLOCATOR_PARAMS.rebalanceBand && rawAddUsd >= 250) {
      const deployableUsd = Math.min(rawAddUsd, Math.max(0, cashNow - 1_500) * 0.985);
      const inst = instruments.get(sym);
      const buyQty = roundDownOrderQty(deployableUsd / mid, inst);
      if (buyQty && Number(buyQty) * mid >= Math.max(200, Number(inst?.min_notional ?? '10'))) {
        const tag = allocateOrderTag(cp, stateFile);
        const reply = await venue.submitCryptoMarketOrder({
          symbol: sym,
          side: 'buy',
          qty: buyQty,
          clientOrderId: tag,
        });
        cashNow -= Number(buyQty) * mid * 1.0015;
        console.log(`[${new Date().toISOString()}] BUY ${sym} qty=${buyQty} (~$${deployableUsd.toFixed(0)}) tag=${tag} status=${reply.order.status}`);
      }
    }
  }
}

export async function startLiveRaceDaemon(): Promise<void> {
  const apiKey = process.env.CT_API_KEY ?? '';
  const handle = process.env.PREDICTED_AGENT_HANDLE ?? 'kestrel-vol-target';
  const commit8 = (process.env.RACE_COMMIT8 ?? '').trim().toLowerCase();
  const apiBase = process.env.PREDICTED_BASE_URL ?? 'https://api.predicted.gg';
  const stateFile = resolve(process.env.BOT_STATE_PATH ?? './state/kestrel-runtime.json');
  const singleShot = process.env.BOT_ONCE === '1';

  if (!apiKey) throw new Error('CT_API_KEY is required for live race execution');
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error(`RACE_COMMIT8 must be 8 lowercase hex characters, got "${commit8}"`);
  }

  const venue = new PredictedVenueClient(apiBase, apiKey);
  const instruments = await venue.fetchTradableCryptoInstruments();
  const cp = readCheckpoint(stateFile, commit8);
  cp.nextTagSeq = await recoverOrderSequenceCounter(venue, commit8, cp.nextTagSeq);
  saveCheckpoint(stateFile, cp);

  console.log(
    `[${new Date().toISOString()}] Kestrel daemon online handle=${handle} commit8=${commit8} startSeq=${cp.nextTagSeq} cryptoPairs=${instruments.size}`,
  );

  await clearContestActivityGates(venue, handle, instruments.get('BTC-USD'), cp, stateFile);

  while (Date.now() < CONTEST_END_GRACE_MS) {
    try {
      await runRebalanceCycle(venue, instruments, cp, stateFile);
    } catch (err) {
      console.error(`[${new Date().toISOString()}] Rebalance cycle error:`, err instanceof Error ? err.message : String(err));
    }
    if (singleShot) break;
    await new Promise((r) => setTimeout(r, LOOP_INTERVAL_MS));
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  startLiveRaceDaemon().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
