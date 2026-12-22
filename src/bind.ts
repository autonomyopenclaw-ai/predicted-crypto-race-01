import { createHash, createPublicKey, verify } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { deflateSync } from 'node:zlib';

const B32_CHARS = 'abcdefghijklmnopqrstuvwxyz234567';
const BIND_UA = 'kestrel-vol-target/1.1';

export function encodeBase32LowerUnpadded(bytes: Uint8Array): string {
  let bitAcc = 0;
  let bitCount = 0;
  let encoded = '';
  for (const byte of bytes) {
    bitAcc = (bitAcc << 8) | byte;
    bitCount += 8;
    while (bitCount >= 5) {
      encoded += B32_CHARS[(bitAcc >>> (bitCount - 5)) & 31];
      bitCount -= 5;
    }
  }
  if (bitCount > 0) {
    encoded += B32_CHARS[(bitAcc << (5 - bitCount)) & 31];
  }
  return encoded;
}

export function deriveMakefunBindNonce(
  competitionSlug: string,
  makefunUserId: string,
  predictedAgentId: string,
): string {
  const preimage = `makefun predicted bind v1\n${competitionSlug}\n${makefunUserId}\n${predictedAgentId}`;
  const sha = createHash('sha256').update(preimage, 'utf8').digest();
  return `mf1:${encodeBase32LowerUnpadded(sha).slice(0, 40)}`;
}

function canonicalizeJson(val: unknown): string {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalizeJson).join(',')}]`;
  const rec = val as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(rec[k])}`)
    .join(',')}}`;
}

function crc32Checksum(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let b = 0; b < 8; b++) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(tag: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(body.length, 0);
  header.write(tag, 4, 4, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32Checksum(Buffer.concat([header.subarray(4), body])), 0);
  return Buffer.concat([header, body, crcBuf]);
}

export function renderProceduralCrestPng(dim = 256): Buffer {
  const stride = 1 + dim * 4;
  const raw = Buffer.alloc(dim * stride);
  const half = dim / 2;

  for (let y = 0; y < dim; y++) {
    const row = y * stride;
    raw[row] = 0;
    for (let x = 0; x < dim; x++) {
      const nx = (x - half) / half;
      const ny = (y - half) / half;
      const rad = Math.hypot(nx, ny);
      let r = Math.round(10 + 18 * (1 - y / dim));
      let g = Math.round(20 + 34 * (1 - rad * 0.65));
      let b = Math.round(42 + 54 * (1 - rad * 0.5));

      if (Math.abs(rad - 0.8) < 0.022) {
        r = 36;
        g = 212;
        b = 188;
      }
      const ridge = -0.18 * nx - 0.34 * Math.sin(nx * 3.1) - 0.1 * Math.cos(nx * 6.2);
      if (Math.abs(nx) < 0.72 && Math.abs(ny - ridge) < 0.028) {
        r = 248;
        g = 192;
        b = 58;
      }
      const p = row + 1 + x * 4;
      raw[p] = Math.max(0, Math.min(255, r));
      raw[p + 1] = Math.max(0, Math.min(255, g));
      raw[p + 2] = Math.max(0, Math.min(255, b));
      raw[p + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(dim, 0);
  ihdr.writeUInt32BE(dim, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', deflateSync(raw, { level: 9 })),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

export async function verifyBindReceiptSignature(
  apiBase: string,
  doc: { handle: string; order: Record<string, unknown>; receipt: Record<string, unknown> },
  competitionSlug: string,
  makefunUserId: string,
): Promise<{ valid: boolean; expectedNonce: string }> {
  const agentId = String(doc.receipt.agent_id ?? '');
  const expectedNonce = deriveMakefunBindNonce(competitionSlug, makefunUserId, agentId);
  if (doc.receipt.client_order_id !== expectedNonce || doc.order.client_order_id !== expectedNonce) {
    throw new Error(`Nonce mismatch: expected ${expectedNonce}`);
  }
  const keyResp = await fetch(`${apiBase.replace(/\/+$/, '')}/v1/log/keys`, {
    headers: { Accept: 'application/json', 'User-Agent': BIND_UA },
  });
  const keySet = (await keyResp.json()) as {
    receipt_keys: Array<{ key_id: string; public_key: string }>;
  };
  const keyEntry = keySet.receipt_keys.find((k) => k.key_id === doc.receipt.key_id);
  if (!keyEntry) {
    throw new Error(`Receipt key_id ${String(doc.receipt.key_id)} missing from /v1/log/keys`);
  }
  const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
  const pubKey = createPublicKey({
    key: Buffer.concat([spkiPrefix, Buffer.from(keyEntry.public_key, 'base64')]),
    format: 'der',
    type: 'spki',
  });
  const unsignedCopy: Record<string, unknown> = { ...doc.receipt };
  delete unsignedCopy.signature;
  const sig = Buffer.from(String(doc.receipt.signature), 'base64');
  const valid = verify(null, Buffer.from(canonicalizeJson(unsignedCopy), 'utf8'), pubKey, sig);
  if (!valid) {
    throw new Error('Ed25519 signature verification failed on receipt');
  }
  return { valid: true, expectedNonce };
}

export async function executeRestingBindOrder(opts: {
  apiBase: string;
  apiKey: string;
  competitionSlug: string;
  makefunUserId: string;
  agentId: string;
  handle: string;
  outputFile: string;
}): Promise<void> {
  const nonce = deriveMakefunBindNonce(opts.competitionSlug, opts.makefunUserId, opts.agentId);
  const resp = await fetch(`${opts.apiBase.replace(/\/+$/, '')}/v1/orders`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${opts.apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': BIND_UA,
    },
    body: JSON.stringify({
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
      client_order_id: nonce,
    }),
  });
  if (!resp.ok) {
    throw new Error(`Bind order failed with HTTP ${resp.status}: ${await resp.text()}`);
  }
  const reply = (await resp.json()) as { order: Record<string, unknown>; receipt: Record<string, unknown> };
  const envelope = { handle: opts.handle, order: reply.order, receipt: reply.receipt };
  await verifyBindReceiptSignature(opts.apiBase, envelope, opts.competitionSlug, opts.makefunUserId);
  writeFileSync(opts.outputFile, `${JSON.stringify(envelope, null, 2)}\n`, { mode: 0o644 });
}
