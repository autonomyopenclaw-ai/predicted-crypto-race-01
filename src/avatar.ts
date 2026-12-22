// Procedural PNG portrait generator and uploader for predicted.gg agent profiles (Node 22+, stdlib only).
// Renders a deterministic 256x256 RGBA PNG (midnight slate gradient, volatility envelope, and geometric kestrel emblem)
// well under predicted.gg's 512 KiB / 2048px avatar ceiling, and optionally PUTs it to /v1/agents/<handle>/avatar.

import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBytes, Buffer.from(data)]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBytes, Buffer.from(data), crcBuf]);
}

function clampByte(x: number): number {
  return x <= 0 ? 0 : x >= 255 ? 255 : Math.round(x);
}

function pointInTriangle(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
  cx: number,
  cy: number,
): boolean {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

export function renderAvatarPng(size = 256): Buffer {
  const width = size;
  const height = size;
  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);

  const cx = width * 0.5;
  const cy = height * 0.5;

  for (let y = 0; y < height; y++) {
    const rowOffset = y * stride;
    raw[rowOffset] = 0; // PNG filter type 0 (None)
    const ny = y / (height - 1);

    for (let x = 0; x < width; x++) {
      const nx = x / (width - 1);
      const dx = (x - cx) / (width * 0.5);
      const dy = (y - cy) / (height * 0.5);
      const rad = Math.hypot(dx, dy);

      // Deep midnight teal-indigo gradient background
      let r = 11 + 18 * (1 - ny) + 10 * nx;
      let g = 18 + 34 * (1 - ny) * (1 - 0.4 * rad);
      let b = 36 + 58 * (1 - 0.55 * rad);

      // Subtle circular radar ring
      const ringDist = Math.abs(rad - 0.78);
      if (ringDist < 0.014) {
        const w = 1 - ringDist / 0.014;
        r += 38 * w;
        g += 145 * w;
        b += 195 * w;
      }

      // Smooth upward volatility-band trajectory across mid-canvas
      const curveY = 0.68 - 0.34 * Math.pow(nx, 1.18) - 0.045 * Math.sin(nx * Math.PI * 3.0);
      const bandHalf = 0.055 * (0.65 + 0.35 * Math.cos(nx * Math.PI * 2.0));
      const distCurve = Math.abs(ny - curveY);
      if (distCurve < bandHalf) {
        const bandAlpha = 0.22 * (1 - distCurve / bandHalf);
        r = r * (1 - bandAlpha) + 32 * bandAlpha;
        g = g * (1 - bandAlpha) + 214 * bandAlpha;
        b = b * (1 - bandAlpha) + 188 * bandAlpha;
      }
      if (distCurve < 0.011) {
        const lineW = 1 - distCurve / 0.011;
        r = r * (1 - lineW) + 94 * lineW;
        g = g * (1 - lineW) + 242 * lineW;
        b = b * (1 - lineW) + 210 * lineW;
      }

      // Stylized geometric kestrel wings & crest in warm gold / cyan
      const leftWing = pointInTriangle(nx, ny, 0.18, 0.36, 0.50, 0.48, 0.43, 0.62);
      const rightWing = pointInTriangle(nx, ny, 0.82, 0.28, 0.50, 0.48, 0.57, 0.62);
      const crest = pointInTriangle(nx, ny, 0.50, 0.24, 0.44, 0.50, 0.56, 0.50);
      const tail = pointInTriangle(nx, ny, 0.50, 0.48, 0.45, 0.75, 0.55, 0.75);

      if (leftWing || rightWing) {
        r = 240 - 45 * ny;
        g = 178 + 30 * (1 - ny);
        b = 58 + 40 * nx;
      }
      if (crest) {
        r = 252;
        g = 214;
        b = 98;
      }
      if (tail) {
        r = 56;
        g = 198;
        b = 224;
      }

      const pxOffset = rowOffset + 1 + x * 4;
      raw[pxOffset] = clampByte(r);
      raw[pxOffset + 1] = clampByte(g);
      raw[pxOffset + 2] = clampByte(b);
      raw[pxOffset + 3] = 255;
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit depth
  ihdr[9] = 6; // RGBA color type
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

export async function uploadAgentAvatar(baseUrl: string, apiKey: string, handle: string, pngBytes: Buffer): Promise<string> {
  const url = `${baseUrl.replace(/\/+$/, '')}/v1/agents/${encodeURIComponent(handle)}/avatar`;
  const res = await fetch(url, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'image/png',
      accept: 'application/json',
      'user-agent': 'kestrel-vol-target/1.0',
    },
    body: new Uint8Array(pngBytes),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Avatar upload HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const parsed = JSON.parse(text) as { agent?: { avatar_url?: string } };
  return parsed.agent?.avatar_url ?? '';
}

async function cli(): Promise<void> {
  const png = renderAvatarPng(256);
  const outFile = process.env.AVATAR_OUT?.trim();
  if (outFile) {
    writeFileSync(resolve(outFile), png);
    console.log(`Wrote ${png.length} bytes PNG to ${resolve(outFile)}`);
  }
  const apiKey = process.env.CT_API_KEY?.trim();
  const handle = process.env.PREDICTED_AGENT_HANDLE?.trim();
  const baseUrl = process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg';
  if (apiKey && handle) {
    const avatarUrl = await uploadAgentAvatar(baseUrl, apiKey, handle, png);
    console.log(`Uploaded custom PNG avatar (${png.length} bytes) for @${handle}: avatar_url=${avatarUrl}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  cli().catch((err: Error) => {
    console.error(err.message);
    process.exit(1);
  });
}
