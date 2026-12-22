// Typed HTTP venue client for predicted.gg crypto spot trading & window telemetry (Node 22+, stdlib only).
// Strictly enforces asset_class === "crypto" on every order request so out_of_class_fills remains 0.

export interface PredictedAccount {
  agent_id: string;
  cash: string;
  equity: string;
  buying_power: string;
  fees_total: string;
  realized_pnl: string;
  unrealized_pnl: string;
  seq: number;
  as_of: string;
}

export interface PredictedPosition {
  symbol: string;
  asset_class: string;
  qty: string;
  avg_cost: string;
  mark_price?: string;
  market_value?: string;
  unrealized_pnl?: string;
}

export interface PredictedInstrument {
  symbol: string;
  asset_class: string;
  instrument_type: string;
  min_qty: string;
  price_increment: string;
  qty_increment: string;
  tradable: boolean;
  close_only: boolean;
}

export interface PredictedWindowSnapshot {
  version: number;
  from: string;
  to: string;
  as_of: string;
  complete: boolean;
  gates: {
    pre_window_fills: number;
    window_fills: number;
    out_of_class_fills: number;
    liquidations: number;
    orders_accepted: number;
    tagged_orders: number;
    last_event_seq: number;
  };
  splits: Array<{
    day: string;
    open_equity: string;
    close_equity: string;
    return: string;
    rf: string;
    marked_share: string;
    fills: number;
  }>;
  summary: {
    start_equity: string;
    end_equity: string;
    total_return: string;
    max_drawdown: string;
    mppm_gamma3: string | null;
    mppm_gamma10: string | null;
  };
}

export interface CryptoOrderParams {
  clientOrderId: string;
  symbol: string;
  side: 'buy' | 'sell';
  type: 'market' | 'limit';
  qty?: string;
  notional?: string;
  limitPrice?: string;
  timeInForce?: 'gtc' | 'ioc';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Floor positive number `value` to exact decimal step `incrementStr` without floating-point drift. */
export function floorToIncrement(value: number, incrementStr: string): string {
  if (!(value > 0)) return '0';
  const dotIdx = incrementStr.indexOf('.');
  const decimals = dotIdx === -1 ? 0 : incrementStr.length - dotIdx - 1;
  const inc = Number(incrementStr);
  if (!(inc > 0)) return value.toFixed(8);
  const steps = Math.floor((value + 1e-12) / inc);
  const floored = steps * inc;
  return floored.toFixed(decimals).replace(/\.?0+$/, (m) => (m.startsWith('.') ? '' : m)) || '0';
}

export class PredictedClient {
  readonly baseUrl: string;
  private readonly apiKey: string;

  constructor(baseUrl: string, apiKey: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.apiKey = apiKey;
  }

  private async request<T>(path: string, init: RequestInit = {}, authenticated = true): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const headers: Record<string, string> = {
        accept: 'application/json',
        'user-agent': 'kestrel-vol-target/1.0',
        ...((init.headers as Record<string, string>) ?? {}),
      };
      if (authenticated) {
        headers.authorization = `Bearer ${this.apiKey}`;
      }
      if (init.body !== undefined) {
        headers['content-type'] = 'application/json';
      }

      const res = await fetch(url, { ...init, headers });
      if (res.status === 429 || res.status === 503) {
        const retryAfter = Number(res.headers.get('retry-after') ?? '2');
        const waitMs = Math.min(15_000, Math.max(500, retryAfter * 1000 * attempt));
        if (attempt < 4) {
          await sleep(waitMs);
          continue;
        }
      }
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`predicted.gg HTTP ${res.status} ${path}: ${text.slice(0, 350)}`);
      }
      return JSON.parse(text) as T;
    }
    throw new Error(`Exhausted retries on ${path}`);
  }

  async getAccount(): Promise<PredictedAccount> {
    return this.request<PredictedAccount>('/v1/account');
  }

  async getPositions(): Promise<PredictedPosition[]> {
    const res = await this.request<{ items?: PredictedPosition[] }>('/v1/positions');
    return res.items ?? [];
  }

  async listCryptoInstruments(): Promise<Map<string, PredictedInstrument>> {
    const map = new Map<string, PredictedInstrument>();
    let cursor: string | null = null;
    do {
      const qs = cursor ? `&cursor=${encodeURIComponent(cursor)}` : '';
      const page = await this.request<{
        items?: PredictedInstrument[];
        has_more?: boolean;
        next_cursor?: string;
      }>(`/v1/instruments?asset_class=crypto&limit=200${qs}`);
      for (const item of page.items ?? []) {
        if (item.asset_class === 'crypto' && item.tradable) {
          map.set(item.symbol, item);
        }
      }
      cursor = page.has_more && page.next_cursor ? page.next_cursor : null;
    } while (cursor);
    return map;
  }

  /** Scan existing orders to find the highest monotonic `mf1.<commit8>.<n>` counter used so far. */
  async findHighestTagSeq(commit8: string): Promise<number> {
    const prefix = `mf1.${commit8.toLowerCase()}.`;
    let maxSeq = 0;
    const page = await this.request<{ items?: Array<{ client_order_id?: string }> }>('/v1/orders?limit=500');
    for (const ord of page.items ?? []) {
      const cid = ord.client_order_id ?? '';
      if (cid.startsWith(prefix)) {
        const tail = Number(cid.slice(prefix.length));
        if (Number.isInteger(tail) && tail > maxSeq) {
          maxSeq = tail;
        }
      }
    }
    return maxSeq;
  }

  async placeCryptoOrder(params: CryptoOrderParams): Promise<{
    order: { id: string; status: string; filled_qty: string; client_order_id: string };
    receipt: { order_id: string; seq: number; event_seq: number };
  }> {
    if (!params.symbol.endsWith('-USD')) {
      throw new Error(`Refusing non-USD crypto symbol: ${params.symbol}`);
    }
    const body: Record<string, unknown> = {
      client_order_id: params.clientOrderId,
      symbol: params.symbol,
      asset_class: 'crypto', // Hard-locked purity guard: never send any other asset class
      side: params.side,
      type: params.type,
      time_in_force: params.timeInForce ?? 'gtc',
    };
    if (params.qty !== undefined) body.qty = params.qty;
    if (params.notional !== undefined) body.notional = params.notional;
    if (params.limitPrice !== undefined) body.limit_price = params.limitPrice;

    return this.request('/v1/orders', {
      method: 'POST',
      body: JSON.stringify(body),
    });
  }

  async getWindow(handle: string, fromIso: string, toIso: string): Promise<PredictedWindowSnapshot> {
    const qs = `from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&class=crypto`;
    return this.request<PredictedWindowSnapshot>(
      `/v1/agents/${encodeURIComponent(handle)}/window?${qs}`,
      {},
      false,
    );
  }
}
