import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deriveMakefunBindNonce, renderProceduralCrestPng } from '../src/bind.ts';
import type { Candle15m, MarketFeedItem } from '../src/kraken.ts';
import { roundDownOrderQty } from '../src/predicted.ts';
import {
  DEFAULT_ALLOCATOR_PARAMS,
  computeAllocationPlan,
  refreshUtcSplitGuard,
  scoreAnnualizedMppm,
  scoreSinglePair,
} from '../src/strategy.ts';

function synthesizeFeedItem(
  symbol: string,
  startPx: number,
  barDrift: number,
  barOsc: number,
  defensiveGold = false,
): MarketFeedItem {
  const candles: Candle15m[] = [];
  let px = startPx;
  const t0 = 1_798_000_000;
  for (let i = 0; i < 64; i++) {
    const wave = (i % 2 === 0 ? 1 : -0.75) * barOsc;
    const nextPx = px * (1 + barDrift + wave);
    candles.push({
      tsSec: t0 + i * 900,
      open: px,
      high: Math.max(px, nextPx) * 1.0007,
      low: Math.min(px, nextPx) * 0.9993,
      close: nextPx,
      vwap: 0.5 * (px + nextPx),
      volume: 120 + i,
    });
    px = nextPx;
  }
  return {
    symbol,
    defensiveGold,
    bid: px * 0.99995,
    ask: px * 1.00005,
    last: px,
    mid: px,
    spreadFrac: 0.0001,
    vwap24h: px * 0.996,
    depthImbalance: barDrift > 0 ? 0.35 : -0.3,
    candles,
  };
}

// 1. Deterministic mf1:<base32> bind nonce derivation
{
  const n1 = deriveMakefunBindNonce(
    'predicted-crypto-race-01',
    '01a2996b-797d-7350-881b-1a3a6dcbe277',
    'agt_vmfwysfd63yjrgzrvoz6myegmy',
  );
  const n2 = deriveMakefunBindNonce(
    'predicted-crypto-race-01',
    '01a2996b-797d-7350-881b-1a3a6dcbe277',
    'agt_vmfwysfd63yjrgzrvoz6myegmy',
  );
  assert.equal(n1, n2);
  assert.match(n1, /^mf1:[a-z2-7]{40}$/);
}

// 2. MPPM(gamma=10) concavity verification
{
  const steady = scoreAnnualizedMppm([0.003, 0.003], 0.0000224, 10, 365);
  const boomBust = scoreAnnualizedMppm([0.04, -0.032], 0.0000224, 10, 365);
  assert.ok(steady > 0, 'Steady excess return must yield positive MPPM(gamma=10)');
  assert.ok(steady > boomBust, 'MPPM(gamma=10) must penalize volatile drawdowns');
}

// 3. Signal & CRRA risk-budgeted allocation verification
{
  const upBtc = synthesizeFeedItem('BTC-USD', 85_000, 0.0014, 0.0002);
  const downAlt = synthesizeFeedItem('LINK-USD', 18, -0.0016, 0.0005);
  const chopAlt = synthesizeFeedItem('XRP-USD', 2.1, 0.0, 0.003);

  assert.ok(scoreSinglePair(upBtc).kellyWeight > 0, 'Clean uptrend clears 25 bps cost hurdle');
  assert.equal(scoreSinglePair(downAlt).kellyWeight, 0, 'Downtrend receives zero weight');
  assert.equal(scoreSinglePair(chopAlt).kellyWeight, 0, 'Sideways chop receives zero weight');

  const feed = new Map<string, MarketFeedItem>([
    ['BTC-USD', upBtc],
    ['LINK-USD', downAlt],
    ['XRP-USD', chopAlt],
  ]);
  const guard = refreshUtcSplitGuard(null, '2026-12-22', 100_000, 100_000);
  const plan = computeAllocationPlan(feed, guard);
  assert.ok((plan.weightsBySymbol.get('BTC-USD') ?? 0) > 0);
  assert.ok(plan.grossExposure <= DEFAULT_ALLOCATOR_PARAMS.maxPortfolioCap + 1e-9);
}

// 4. Per-UTC-split profit lock & reset across UTC midnight
{
  let g = refreshUtcSplitGuard(null, '2026-12-22', 100_000, 100_000);
  g = refreshUtcSplitGuard(g, '2026-12-22', 100_520, 100_000);
  g = refreshUtcSplitGuard(g, '2026-12-22', 100_320, 100_000);
  assert.equal(g.haltedToday, true, 'Trailing giveback after +52 bps peak locks split gains');

  const day2 = refreshUtcSplitGuard(g, '2026-12-23', 100_320, 100_000);
  assert.equal(day2.haltedToday, false, 'New UTC calendar split unlocks fresh trading');
  assert.equal(day2.anchorNav, 100_320);
}

// 5. Quantity step flooring & procedural 256x256 PNG header check
{
  const inst = { symbol: 'BTC-USD', asset_class: 'crypto', status: 'active', min_qty: '0.00001', qty_increment: '0.00001' };
  assert.equal(roundDownOrderQty(0.012349, inst), '0.01234');
  assert.equal(roundDownOrderQty(0.000004, inst), null);

  const png = renderProceduralCrestPng(64);
  assert.deepEqual([...png.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
}

// 6. Read-only grading sandbox simulation (two identical runs of main.ts, 0644 output)
{
  const rootDir = resolve(import.meta.dirname, '..');
  const workTmp = mkdtempSync(join(tmpdir(), 'kestrel-sandbox-'));
  const roBot = join(workTmp, 'bot');
  const outA = join(workTmp, 'outA');
  const outB = join(workTmp, 'outB');

  try {
    mkdirSync(roBot, { recursive: true });
    const realPredicted = readFileSync(join(rootDir, 'PREDICTED.json'));
    writeFileSync(join(roBot, 'PREDICTED.json'), realPredicted, { mode: 0o444 });
    chmodSync(join(roBot, 'PREDICTED.json'), 0o444);

    for (const dest of [outA, outB]) {
      const res = spawnSync(process.execPath, [join(rootDir, 'main.ts')], {
        cwd: '/',
        env: { PATH: process.env.PATH ?? '', TZ: 'UTC', MAKEFUN_BOT_DIR: roBot, MAKEFUN_OUTPUT_DIR: dest },
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `main.ts failed: ${res.stderr}`);
      const st = statSync(join(dest, 'PREDICTED.json'));
      assert.equal(st.mode & 0o777, 0o644, 'Sandbox output PREDICTED.json must be world-readable 0644');
    }

    assert.equal(
      Buffer.compare(readFileSync(join(outA, 'PREDICTED.json')), readFileSync(join(outB, 'PREDICTED.json'))),
      0,
    );
  } finally {
    try {
      chmodSync(join(roBot, 'PREDICTED.json'), 0o644);
    } catch {
      // ignore cleanup error
    }
    rmSync(workTmp, { recursive: true, force: true });
  }
}

console.log('PASS: Kestrel unit, microstructure, and sandbox determinism suite succeeded.');
