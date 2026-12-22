// Offline deterministic program/v1 sandbox entrypoint for predicted-crypto-race-01 (Node 22, stdlib only).
// Reads PREDICTED.json from the read-only repository mount (/bot) and writes byte-identical /output/PREDICTED.json
// with world-readable 0644 permissions (avoiding copyFileSync preserving 0444 read-only mode).

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF_DIR = dirname(fileURLToPath(import.meta.url));
const BOT_DIR = process.env.MAKEFUN_BOT_DIR?.trim() || SELF_DIR;
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR?.trim() || '/output';

const BIND_NONCE_RE = /^mf1:[a-z2-7]{40}$/;

function validateBindPayload(rawText: string): void {
  if (Buffer.byteLength(rawText, 'utf8') > 16384) {
    throw new Error('PREDICTED.json exceeds 16,384 byte ceiling');
  }
  const doc = JSON.parse(rawText) as {
    handle?: unknown;
    order?: { client_order_id?: unknown; asset_class?: unknown };
    receipt?: { client_order_id?: unknown; agent_id?: unknown; signature?: unknown };
  };
  if (typeof doc.handle !== 'string' || doc.handle.length === 0 || doc.handle.length > 32) {
    throw new Error('PREDICTED.json missing valid agent handle');
  }
  if (doc.order?.asset_class !== 'crypto') {
    throw new Error('PREDICTED.json bind order must target asset_class="crypto"');
  }
  const orderCid = doc.order?.client_order_id;
  const receiptCid = doc.receipt?.client_order_id;
  if (typeof orderCid !== 'string' || !BIND_NONCE_RE.test(orderCid) || orderCid !== receiptCid) {
    throw new Error('PREDICTED.json client_order_id does not carry matching deterministic mf1: bind nonce');
  }
  if (typeof doc.receipt?.agent_id !== 'string' || !/^agt_[a-z2-7]{26}$/.test(doc.receipt.agent_id)) {
    throw new Error('PREDICTED.json missing valid receipt.agent_id');
  }
  if (typeof doc.receipt?.signature !== 'string' || doc.receipt.signature.length < 32) {
    throw new Error('PREDICTED.json missing signed receipt signature');
  }
}

function runSandboxCopy(): void {
  const srcPath = join(BOT_DIR, 'PREDICTED.json');
  const destPath = join(OUTPUT_DIR, 'PREDICTED.json');
  const raw = readFileSync(srcPath, 'utf8');
  validateBindPayload(raw);

  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(destPath, raw, { encoding: 'utf8', mode: 0o644 });
  chmodSync(destPath, 0o644);
}

runSandboxCopy();
