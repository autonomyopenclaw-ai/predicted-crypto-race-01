// Offline unit & sandbox determinism test suite for predicted-crypto-race-01 (Node 22+, stdlib only).

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign as ed25519Sign } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { renderAvatarPng } from '../src/avatar.ts';
import { canonicalJson, computeBindNonce, verifyReceiptSignature, type PredictedBindFile } from '../src/bind.ts';
import { computeDepthImbalance, type MarketSnapshot, type OhlcBar } from '../src/kraken.ts';
import { floorToIncrement } from '../src/predicted.ts';
import {
  buildPortfolioTargets,
  computeEfficiencyRatio,
  computeMppm,
  DEFAULT_STRATEGY_CONFIG,
  evaluateAssetSignal,
  updateSplitShield,
} from '../src/strategy.ts';

function testBindNonceAndReceiptVerification(): void {
  const nonce = computeBindNonce(
    'predicted-crypto-race-01',
    '01a2996b-797d-7350-881b-1a3a6dcbe277',
    'agt_vmfwysfd63yjrgzrvoz6myegmy',
  );
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce.length, 44);
  assert.equal(
    nonce,
    computeBindNonce(
      'predicted-crypto-race-01',
      '01a2996b-797d-7350-881b-1a3a6dcbe277',
      'agt_vmfwysfd63yjrgzrvoz6myegmy',
    ),
  );

  // Verify Ed25519 receipt verification over canonical JSON
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPubBase64 = spki.subarray(spki.length - 32).toString('base64');

  const unsignedReceipt = {
    version: 1,
    key_id: 'receipt-test',
    log_origin: 'predicted.gg/log',
    agent_id: 'agt_vmfwysfd63yjrgzrvoz6myegmy',
    order_id: 'ord_aaaaaaaaaaaaaaaaaaaaaaaaaa',
    client_order_id: nonce,
    seq: 1,
    event_seq: 42,
    server_time: '2026-12-22T16:40:00.000000Z',
    body_hash: '0'.repeat(64),
    commitment: 'f'.repeat(64),
  };
  const msg = Buffer.from(`copytrade-receipt-v1\n${canonicalJson(unsignedReceipt)}`, 'utf8');
  const sig = ed25519Sign(null, msg, privateKey).toString('base64');
  const fullReceipt: PredictedBindFile['receipt'] = { ...unsignedReceipt, signature: sig };
  assert.equal(verifyReceiptSignature(fullReceipt, rawPubBase64), true);

  const tampered: PredictedBindFile['receipt'] = { ...fullReceipt, seq: 2 };
  assert.equal(verifyReceiptSignature(tampered, rawPubBase64), false);
}

function testMppmAndSplitShield(): void {
  // Zero excess return => MPPM = 0
  const par = computeMppm(
    [
      { returnPct: 0.0001, rfPct: 0.0001 },
      { returnPct: 0.0001, rfPct: 0.0001 },
    ],
    10,
  );
  assert.ok(Math.abs(par) < 1e-12);

  // Steady +1% in both splits beats volatile +5% / -3.5% under gamma=10!
  const steady = computeMppm(
    [
      { returnPct: 0.01, rfPct: 0.00002 },
      { returnPct: 0.01, rfPct: 0.00002 },
    ],
    10,
  );
  const volatile = computeMppm(
    [
      { returnPct: 0.05, rfPct: 0.00002 },
      { returnPct: -0.035, rfPct: 0.00002 },
    ],
    10,
  );
  assert.ok(steady > 3.5);
  assert.ok(steady > volatile, `Expected steady (${steady}) > volatile (${volatile})`);

  // Liquidation => -100 floor
  assert.equal(computeMppm([{ returnPct: 0.02, rfPct: 0 }], 10, true), -100);
  assert.equal(computeMppm([{ returnPct: -1.0, rfPct: 0 }], 10, false), -100);

  // Split trailing profit lock arms at +0.9% and locks on 0.25% pullback, then resets next UTC day
  let shield = updateSplitShield(null, '2026-12-22', 100_000, 100_000);
  assert.equal(shield.lockedForDay, false);
  shield = updateSplitShield(shield, '2026-12-22', 100_950, 100_000);
  assert.equal(shield.lockedForDay, false);
  shield = updateSplitShield(shield, '2026-12-22', 100_680, 100_000);
  assert.equal(shield.lockedForDay, true);
  assert.match(shield.lockReason ?? '', /^split_trail_lock/);

  // Next UTC split unlocks automatically
  const nextDayShield = updateSplitShield(shield, '2026-12-23', 100_680, 100_680);
  assert.equal(nextDayShield.lockedForDay, false);
  assert.equal(nextDayShield.dayKey, '2026-12-23');
}

function testSignalAndPortfolioSizing(): void {
  const uptrendBars: OhlcBar[] = [];
  let p = 45_000;
  for (let i = 0; i < 60; i++) {
    const next = p * 1.0012;
    uptrendBars.push({
      timeSec: 1766400000 + i * 300,
      open: p,
      high: next * 1.0002,
      low: p * 0.9999,
      close: next,
      vwap: 0.5 * (p + next),
      volume: 25,
    });
    p = next;
  }

  const btcSnap: MarketSnapshot = {
    symbol: 'BTC-USD',
    bid: p - 0.05,
    ask: p + 0.05,
    mid: p,
    last: p,
    vwap24h: p * 0.985,
    spreadBps: 0.02,
    orderBookImbalance: 0.45,
    bars5m: uptrendBars,
    defensive: false,
  };

  assert.ok(computeEfficiencyRatio(uptrendBars.map((b) => b.close), 20) > 0.95);
  const sig = evaluateAssetSignal(btcSnap);
  assert.ok(sig.netAlpha > 0, 'Monotonic low-vol uptrend must clear cost hurdle');
  assert.ok(sig.targetWeight > 0 && sig.targetWeight <= DEFAULT_STRATEGY_CONFIG.maxSingleWeight);

  const map = new Map<string, MarketSnapshot>([['BTC-USD', btcSnap]]);
  const shield = updateSplitShield(null, '2026-12-22', 100_000, 100_000);
  const decision = buildPortfolioTargets(map, shield, 100_000);
  assert.equal(decision.regime, 'normal');
  assert.ok((decision.targetWeights.get('BTC-USD') ?? 0) > 0);

  // Locked shield forces 0% gross exposure
  const lockedDecision = buildPortfolioTargets(map, { ...shield, lockedForDay: true, lockReason: 'split_hard_tp(1.7%)' }, 101_700);
  assert.equal(lockedDecision.grossTargetWeight, 0);
  assert.equal(lockedDecision.targetWeights.get('BTC-USD'), 0);
}

function testAvatarAndFormattingHelpers(): void {
  const png = renderAvatarPng(256);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.ok(png.length > 1024 && png.length < 512 * 1024);

  assert.equal(floorToIncrement(0.123456789, '0.00001'), '0.12345');
  assert.equal(floorToIncrement(45.99, '1'), '45');

  const imb = computeDepthImbalance(
    [['100.0', '5.0', 1], ['99.95', '5.0', 1]],
    [['100.05', '1.0', 1]],
    20,
  );
  assert.ok(imb > 0.7);
}

function testSandboxEntrypointDeterminism(): void {
  const tmpRoot = mkdtempSync(join(tmpdir(), 'kestrel-sandbox-'));
  const botDir = join(tmpRoot, 'bot');
  const out1 = join(tmpRoot, 'out1');
  const out2 = join(tmpRoot, 'out2');
  try {
    const repoRoot = resolve('.');
    const nonce = computeBindNonce('predicted-crypto-race-01', 'acct_1', 'agt_vmfwysfd63yjrgzrvoz6myegmy');
    const mockPredicted = JSON.stringify(
      {
        handle: 'kestrel-vol-target',
        order: { id: 'ord_test', client_order_id: nonce, asset_class: 'crypto' },
        receipt: {
          version: 1,
          agent_id: 'agt_vmfwysfd63yjrgzrvoz6myegmy',
          order_id: 'ord_test',
          client_order_id: nonce,
          signature: 'A'.repeat(86) + '==',
        },
      },
      null,
      2,
    ) + '\n';

    const botSub = mkdtempSync(join(tmpdir(), 'kestrel-ro-'));
    writeFileSync(join(botSub, 'PREDICTED.json'), mockPredicted, { mode: 0o444 });
    chmodSync(join(botSub, 'PREDICTED.json'), 0o444);

    for (const outDir of [out1, out2]) {
      const r = spawnSync(process.execPath, [join(repoRoot, 'main.ts')], {
        cwd: '/',
        env: {
          PATH: process.env.PATH ?? '',
          TZ: 'UTC',
          MAKEFUN_BOT_DIR: botSub,
          MAKEFUN_OUTPUT_DIR: outDir,
        },
        encoding: 'utf8',
      });
      assert.equal(r.status, 0, `main.ts failed: ${r.stderr}`);
      const writtenPath = join(outDir, 'PREDICTED.json');
      const mode = statSync(writtenPath).mode & 0o777;
      assert.equal(mode & 0o444, 0o444, `Expected world-readable output mode, got ${mode.toString(8)}`);
    }

    const bytes1 = readFileSync(join(out1, 'PREDICTED.json'));
    const bytes2 = readFileSync(join(out2, 'PREDICTED.json'));
    assert.equal(Buffer.compare(bytes1, bytes2), 0, 'Two runs of main.ts must be byte-identical');

    // Verify main.ts rejects out-of-class bind orders
    const badSub = mkdtempSync(join(tmpdir(), 'kestrel-bad-'));
    writeFileSync(
      join(badSub, 'PREDICTED.json'),
      mockPredicted.replace('"crypto"', '"stock"'),
      { mode: 0o444 },
    );
    const badRun = spawnSync(process.execPath, [join(repoRoot, 'main.ts')], {
      cwd: '/',
      env: { PATH: process.env.PATH ?? '', TZ: 'UTC', MAKEFUN_BOT_DIR: badSub, MAKEFUN_OUTPUT_DIR: out1 },
      encoding: 'utf8',
    });
    assert.notEqual(badRun.status, 0, 'main.ts must reject non-crypto asset_class');
    chmodSync(join(badSub, 'PREDICTED.json'), 0o644);
    rmSync(badSub, { recursive: true, force: true });

    chmodSync(join(botSub, 'PREDICTED.json'), 0o644);
    rmSync(botSub, { recursive: true, force: true });
  } finally {
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

testBindNonceAndReceiptVerification();
testMppmAndSplitShield();
testSignalAndPortfolioSizing();
testAvatarAndFormattingHelpers();
testSandboxEntrypointDeterminism();
console.log('All unit and sandbox determinism tests passed.');
