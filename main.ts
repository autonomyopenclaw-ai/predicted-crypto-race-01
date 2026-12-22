import { chmodSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface BindEnvelope {
  handle: string;
  order: {
    id: string;
    agent_id: string;
    symbol: string;
    asset_class: string;
    client_order_id?: string;
  };
  receipt: {
    version: number;
    agent_id: string;
    order_id: string;
    client_order_id?: string;
    body_hash?: string;
    commitment?: string;
    key_id: string;
    signature: string;
  };
}

const MAX_ENVELOPE_BYTES = 16 * 1024;
const HANDLE_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const AGENT_RE = /^agt_[a-z2-7]{26}$/;
const ORDER_RE = /^ord_[a-z2-7]{26}$/;
const NONCE_RE = /^mf1:[a-z2-7]{40}$/;
const HEX64_RE = /^[0-9a-f]{64}$/;

export function verifyBindEnvelopeBytes(rawBuf: Buffer): BindEnvelope {
  if (rawBuf.byteLength === 0 || rawBuf.byteLength > MAX_ENVELOPE_BYTES) {
    throw new Error(`PREDICTED.json size ${rawBuf.byteLength} outside 1..${MAX_ENVELOPE_BYTES}`);
  }
  const parsed = JSON.parse(rawBuf.toString('utf8')) as BindEnvelope;
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('PREDICTED.json root must be an object');
  }
  if (!HANDLE_RE.test(parsed.handle ?? '')) {
    throw new Error(`Invalid agent handle: ${String(parsed.handle)}`);
  }
  const { order, receipt } = parsed;
  if (!order || !receipt) {
    throw new Error('PREDICTED.json must include order and receipt objects');
  }
  if (!AGENT_RE.test(order.agent_id) || order.agent_id !== receipt.agent_id) {
    throw new Error('Mismatched or malformed agent_id across order and receipt');
  }
  if (!ORDER_RE.test(order.id) || order.id !== receipt.order_id) {
    throw new Error('Mismatched or malformed order_id across order and receipt');
  }
  if (order.asset_class !== 'crypto') {
    throw new Error(`Bind order asset_class must be crypto, got ${String(order.asset_class)}`);
  }
  const nonce = receipt.client_order_id ?? '';
  if (!NONCE_RE.test(nonce) || order.client_order_id !== nonce) {
    throw new Error('Missing or mismatched mf1:<base32> client_order_id bind nonce');
  }
  const sigBytes = Buffer.from(receipt.signature ?? '', 'base64');
  if (
    receipt.version !== 1 ||
    !receipt.key_id ||
    sigBytes.byteLength !== 64 ||
    !HEX64_RE.test(receipt.body_hash ?? '') ||
    !HEX64_RE.test(receipt.commitment ?? '')
  ) {
    throw new Error('Invalid Ed25519 receipt hashes, metadata, or signature length');
  }
  return parsed;
}

export function emitSandboxBindArtifact(): void {
  const sourceDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
  const targetDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  const inputFile = resolve(sourceDir, 'PREDICTED.json');
  const outputFile = resolve(targetDir, 'PREDICTED.json');

  const stat = statSync(inputFile);
  if (!stat.isFile()) {
    throw new Error(`Expected regular file at ${inputFile}`);
  }
  const payload = readFileSync(inputFile);
  verifyBindEnvelopeBytes(payload);

  mkdirSync(targetDir, { recursive: true });
  writeFileSync(outputFile, payload, { mode: 0o644 });
  chmodSync(outputFile, 0o644);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  emitSandboxBindArtifact();
}
