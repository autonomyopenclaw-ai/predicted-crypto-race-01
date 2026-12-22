// Deterministic bind-by-receipt helper and Ed25519 receipt verifier for predicted-crypto-race-01 (Node 22+, stdlib only).
// Computes the 44-character mf1:<40-char RFC 4648 base32> bind nonce, places a far-below-touch resting limit order
// on BTC-USD (asset_class="crypto"), verifies the venue's Ed25519 receipt against /v1/log/keys, and writes PREDICTED.json.

import { createHash, createPublicKey, verify as ed25519Verify } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const BASE32_ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface BindOrderRequest {
  client_order_id: string;
  symbol: string;
  asset_class: 'crypto';
  side: 'buy';
  type: 'limit';
  qty: string;
  limit_price: string;
  time_in_force: 'gtc';
}

export interface PredictedBindFile {
  handle: string;
  order: Record<string, unknown>;
  receipt: {
    version: number;
    key_id: string;
    log_origin: string;
    agent_id: string;
    order_id: string;
    client_order_id: string;
    seq: number;
    event_seq: number;
    server_time: string;
    body_hash: string;
    commitment: string;
    signature: string;
    venue_profile_id?: string;
  };
}

export function encodeLowerBase32(bytes: Uint8Array): string {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(acc >>> bits) & 0x1f];
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(acc << (5 - bits)) & 0x1f];
  }
  return out;
}

export function computeBindNonce(competitionSlug: string, makefunAccountId: string, agentId: string): string {
  const preimage = `makefun predicted bind v1\n${competitionSlug}\n${makefunAccountId}\n${agentId}`;
  const digest = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeLowerBase32(digest).slice(0, 40)}`;
}

/** RFC 8785 canonical JSON serializer for receipt verification. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('Cannot canonicalize non-finite number');
    }
    return Object.is(value, -0) ? '0' : String(value);
  }
  if (typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  throw new Error(`Unsupported value type in canonicalJson: ${typeof value}`);
}

export function verifyReceiptSignature(
  receipt: PredictedBindFile['receipt'],
  rawEd25519PublicKeyBase64: string,
): boolean {
  const { signature, ...unsignedReceipt } = receipt;
  const message = Buffer.from(`copytrade-receipt-v1\n${canonicalJson(unsignedReceipt)}`, 'utf8');
  const rawPub = Buffer.from(rawEd25519PublicKeyBase64, 'base64');
  if (rawPub.length !== 32) {
    throw new Error(`Expected 32-byte Ed25519 public key, received ${rawPub.length} bytes`);
  }
  const keyObj = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPub]),
    format: 'der',
    type: 'spki',
  });
  const sigBytes = Buffer.from(signature, 'base64');
  return ed25519Verify(null, message, keyObj, sigBytes);
}

export async function verifyBindFileOnline(
  baseUrl: string,
  bindDoc: PredictedBindFile,
  expectedSlug: string,
  expectedMakefunAccountId: string,
): Promise<{ ok: boolean; nonce: string; avatarUrl: string | null; createdAt: string }> {
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const [keysRes, profileRes] = await Promise.all([
    fetch(`${cleanBase}/v1/log/keys`, { headers: { accept: 'application/json', 'user-agent': 'kestrel-vol-target/1.0' } }),
    fetch(`${cleanBase}/v1/agents/${encodeURIComponent(bindDoc.handle)}`, {
      headers: { accept: 'application/json', 'user-agent': 'kestrel-vol-target/1.0' },
    }),
  ]);
  if (!keysRes.ok) throw new Error(`GET /v1/log/keys HTTP ${keysRes.status}`);
  if (!profileRes.ok) throw new Error(`GET /v1/agents/${bindDoc.handle} HTTP ${profileRes.status}`);

  const keysJson = (await keysRes.json()) as {
    keys?: Array<{ key_id: string; public_key: string }>;
    items?: Array<{ key_id: string; public_key: string }>;
  };
  const profileJson = (await profileRes.json()) as {
    agent: { id: string; handle: string; status: string; avatar_url?: string | null };
    created_at: string;
    status: string;
  };

  const agentId = profileJson.agent.id;
  if (agentId !== bindDoc.receipt.agent_id) {
    throw new Error(`Agent ID mismatch: profile=${agentId} receipt=${bindDoc.receipt.agent_id}`);
  }
  const expectedNonce = computeBindNonce(expectedSlug, expectedMakefunAccountId, agentId);
  if (bindDoc.order.client_order_id !== expectedNonce || bindDoc.receipt.client_order_id !== expectedNonce) {
    throw new Error(`Bind nonce mismatch: expected ${expectedNonce}`);
  }

  const keyList = keysJson.keys ?? keysJson.items ?? [];
  const keyEntry = keyList.find((k) => k.key_id === bindDoc.receipt.key_id);
  if (!keyEntry) {
    throw new Error(`Signing key ${bindDoc.receipt.key_id} not found in /v1/log/keys`);
  }
  const sigValid = verifyReceiptSignature(bindDoc.receipt, keyEntry.public_key);
  if (!sigValid) {
    throw new Error('Ed25519 receipt signature failed verification');
  }

  return {
    ok: true,
    nonce: expectedNonce,
    avatarUrl: profileJson.agent.avatar_url ?? null,
    createdAt: profileJson.created_at,
  };
}

export async function placeAndWriteBindReceipt(opts: {
  baseUrl: string;
  apiKey: string;
  competitionSlug: string;
  makefunAccountId: string;
  agentId: string;
  handle: string;
  outPath: string;
  symbol?: string;
  qty?: string;
  limitPrice?: string;
}): Promise<PredictedBindFile> {
  const nonce = computeBindNonce(opts.competitionSlug, opts.makefunAccountId, opts.agentId);
  const orderReq: BindOrderRequest = {
    client_order_id: nonce,
    symbol: opts.symbol ?? 'BTC-USD',
    asset_class: 'crypto',
    side: 'buy',
    type: 'limit',
    qty: opts.qty ?? '0.0001',
    limit_price: opts.limitPrice ?? '1',
    time_in_force: 'gtc',
  };

  const url = `${opts.baseUrl.replace(/\/+$/, '')}/v1/orders`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${opts.apiKey}`,
      'content-type': 'application/json',
      accept: 'application/json',
      'user-agent': 'kestrel-vol-target/1.0',
    },
    body: JSON.stringify(orderReq),
  });
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`Bind order HTTP ${res.status}: ${bodyText.slice(0, 400)}`);
  }
  const accepted = JSON.parse(bodyText) as {
    order?: Record<string, unknown>;
    receipt?: PredictedBindFile['receipt'];
  };
  if (!accepted.order || !accepted.receipt) {
    throw new Error('Unexpected POST /v1/orders response shape');
  }

  const payload: PredictedBindFile = {
    handle: opts.handle,
    order: accepted.order,
    receipt: accepted.receipt,
  };
  writeFileSync(resolve(opts.outPath), `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return payload;
}

async function cli(): Promise<void> {
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || process.env.CT_API_URL?.trim() || 'https://api.predicted.gg';
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-race-01';
  const accountId = process.env.MAKEFUN_ACCOUNT_ID?.trim() || '';
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || 'PREDICTED.json');

  if (process.argv.includes('--verify-only')) {
    const doc = JSON.parse(readFileSync(outPath, 'utf8')) as PredictedBindFile;
    if (!accountId) throw new Error('Set MAKEFUN_ACCOUNT_ID for --verify-only');
    const verified = await verifyBindFileOnline(baseUrl, doc, slug, accountId);
    console.log(`Verified PREDICTED.json: handle=@${doc.handle} nonce=${verified.nonce} avatar=${verified.avatarUrl} created_at=${verified.createdAt}`);
    return;
  }

  const apiKey = process.env.CT_API_KEY?.trim() || '';
  const agentId = process.env.PREDICTED_AGENT_ID?.trim() || '';
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim() || '';
  if (!apiKey || !accountId || !agentId || !handle) {
    throw new Error('Required env vars: CT_API_KEY, MAKEFUN_ACCOUNT_ID, PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE');
  }

  const doc = await placeAndWriteBindReceipt({
    baseUrl,
    apiKey,
    competitionSlug: slug,
    makefunAccountId: accountId,
    agentId,
    handle,
    outPath,
  });
  const verified = await verifyBindFileOnline(baseUrl, doc, slug, accountId);
  console.log(`Bound @${handle} (${verified.nonce}, order=${doc.receipt.order_id}) -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  cli().catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
