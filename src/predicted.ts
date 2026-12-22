export interface VenueInstrument {
  symbol: string;
  asset_class: string;
  status: string;
  tradable?: boolean;
  min_qty?: string;
  qty_increment?: string;
  min_notional?: string;
}

export interface VenuePosition {
  symbol: string;
  asset_class: string;
  qty: string;
  avg_cost?: string;
  avg_entry_price?: string;
  market_price?: string;
  current_price?: string;
}

export interface RaceWindowResponse {
  gates?: {
    window_fills?: number;
    orders_accepted?: number;
    tagged_orders?: number;
    out_of_class_fills?: number;
    pre_window_fills?: number;
  };
  summary?: {
    end_equity?: string;
    total_return?: string;
    mppm_gamma10?: string;
  };
}

export interface VenueWallet {
  cash: string;
  buying_power: string;
  equity: string;
}

export interface VenueOrderRecord {
  id: string;
  agent_id: string;
  seq: number;
  client_order_id?: string;
  symbol: string;
  asset_class: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  qty: string;
  filled_qty: string;
  avg_fill_price?: string;
  fees: string;
  status: string;
}

export interface VenueOrderReply {
  order: VenueOrderRecord;
  receipt: Record<string, unknown>;
}

const CLIENT_UA = 'kestrel-vol-target/1.1';

export class PredictedVenueClient {
  private readonly apiBase: string;
  private readonly bearerToken: string;

  constructor(apiBase: string, bearerToken: string) {
    this.apiBase = apiBase.replace(/\/+$/, '');
    this.bearerToken = bearerToken;
  }

  private async sendJson<T>(method: string, route: string, payload?: unknown): Promise<T> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.bearerToken}`,
      'User-Agent': CLIENT_UA,
    };
    if (payload !== undefined) {
      headers['Content-Type'] = 'application/json';
    }

    let waitMs = 500;
    for (let tryIdx = 0; tryIdx < 4; tryIdx++) {
      const resp = await fetch(`${this.apiBase}${route}`, {
        method,
        headers,
        body: payload !== undefined ? JSON.stringify(payload) : undefined,
        signal: AbortSignal.timeout(15_000),
      });
      if ((resp.status === 429 || resp.status >= 502) && tryIdx < 3) {
        const retrySec = Number(resp.headers.get('retry-after') ?? 0);
        const delay = retrySec > 0 ? retrySec * 1000 : waitMs;
        await new Promise((r) => setTimeout(r, delay));
        waitMs *= 2;
        continue;
      }
      const rawText = await resp.text();
      if (!resp.ok) {
        throw new Error(`predicted.gg ${method} ${route} -> HTTP ${resp.status}: ${rawText.slice(0, 260)}`);
      }
      return JSON.parse(rawText) as T;
    }
    throw new Error(`predicted.gg ${method} ${route} exhausted retry budget`);
  }

  async fetchAccountWallet(): Promise<VenueWallet> {
    return this.sendJson<VenueWallet>('GET', '/v1/account');
  }

  async fetchOpenPositions(): Promise<VenuePosition[]> {
    const res = await this.sendJson<{ items?: VenuePosition[]; positions?: VenuePosition[] }>('GET', '/v1/positions');
    const list = res.items ?? res.positions ?? [];
    return list.filter((p) => p.asset_class === 'crypto' && Number(p.qty) > 0);
  }

  async fetchTradableCryptoInstruments(): Promise<Map<string, VenueInstrument>> {
    const res = await this.sendJson<{ items?: VenueInstrument[]; instruments?: VenueInstrument[] }>(
      'GET',
      '/v1/instruments?asset_class=crypto&limit=100',
    );
    const map = new Map<string, VenueInstrument>();
    for (const item of res.items ?? res.instruments ?? []) {
      if (item.asset_class === 'crypto' && item.status === 'active' && item.tradable !== false) {
        map.set(item.symbol, item);
      }
    }
    return map;
  }

  async fetchRecentOrders(limit = 200): Promise<VenueOrderRecord[]> {
    const res = await this.sendJson<{ items?: VenueOrderRecord[]; orders?: VenueOrderRecord[] }>(
      'GET',
      `/v1/orders?limit=${limit}`,
    );
    return res.items ?? res.orders ?? [];
  }

  async fetchRaceWindowSummary(handle: string, fromIso: string, toIso: string): Promise<RaceWindowResponse> {
    const q = `from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&class=crypto`;
    return this.sendJson<RaceWindowResponse>('GET', `/v1/agents/${encodeURIComponent(handle)}/window?${q}`);
  }

  async submitCryptoMarketOrder(args: {
    symbol: string;
    side: 'buy' | 'sell';
    qty: string;
    clientOrderId: string;
  }): Promise<VenueOrderReply> {
    if (!/^mf1\.[0-9a-f]{8}\.[1-9][0-9]*$/.test(args.clientOrderId)) {
      throw new Error(`Order tag does not match mf1.<commit8>.<n>: ${args.clientOrderId}`);
    }
    return this.sendJson<VenueOrderReply>('POST', '/v1/orders', {
      symbol: args.symbol,
      asset_class: 'crypto',
      side: args.side,
      type: 'market',
      qty: args.qty,
      time_in_force: 'gtc',
      client_order_id: args.clientOrderId,
    });
  }
}

export function roundDownOrderQty(rawQty: number, inst: VenueInstrument | undefined): string | null {
  if (!Number.isFinite(rawQty) || rawQty <= 0) return null;
  const stepStr = inst?.qty_increment ?? '0.000001';
  const minQty = Number(inst?.min_qty ?? stepStr);
  const dotIdx = stepStr.indexOf('.');
  const decimals = dotIdx >= 0 ? stepStr.length - dotIdx - 1 : 0;
  const step = Number(stepStr);
  const floored = step > 0 ? Math.floor((rawQty + 1e-12) / step) * step : rawQty;
  if (floored < minQty || floored <= 0) return null;
  return floored.toFixed(decimals).replace(/\.?0+$/, '') || '0';
}

export async function recoverOrderSequenceCounter(
  venue: PredictedVenueClient,
  commit8: string,
  persistedCounter: number,
): Promise<number> {
  const prefix = `mf1.${commit8}.`;
  let highest = persistedCounter;
  try {
    const history = await venue.fetchRecentOrders(200);
    for (const o of history) {
      const cid = o.client_order_id ?? '';
      if (cid.startsWith(prefix)) {
        const seqNum = Number(cid.slice(prefix.length));
        if (Number.isInteger(seqNum) && seqNum > highest) {
          highest = seqNum;
        }
      }
    }
  } catch {
    // Keep persisted counter if /v1/orders transiently errors
  }
  return highest;
}
