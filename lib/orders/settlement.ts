export interface SettlementRequest {
  /** Stable idempotency key: retries after a timeout reuse it verbatim. */
  requestKey: string;
  creditId: string;
  orgId: string;
  orderId: string;
  amountMinor: number;
  currency: string;
  reference?: string;
}

export interface SettlementResult {
  reference: string;
  provider: string;
}

export interface SettlementAdapter {
  readonly name: string;
  settle(request: SettlementRequest): Promise<SettlementResult>;
}

type FetchFn = (url: string, init: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/**
 * Offline adapter used until an accounting/payment webhook is configured.
 * It records the settlement reference locally; it does NOT move money and
 * must never be described as a completed external refund.
 */
export class ManualSettlementAdapter implements SettlementAdapter {
  readonly name = 'manual';
  async settle(request: SettlementRequest): Promise<SettlementResult> {
    return {
      provider: this.name,
      reference: request.reference || `manual:${request.creditId}`,
    };
  }
}

/** HTTP adapter: posts the settlement with an Idempotency-Key header. */
export class HttpSettlementAdapter implements SettlementAdapter {
  readonly name = 'http';
  constructor(
    private readonly url: string,
    private readonly secret: string,
    private readonly fetchFn: FetchFn = fetch as FetchFn,
  ) {}
  async settle(request: SettlementRequest): Promise<SettlementResult> {
    const response = await this.fetchFn(this.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.secret}`,
        'idempotency-key': request.requestKey,
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`Settlement provider failed (${response.status})`);
    const body = (await response.json().catch(() => ({}))) as { reference?: unknown };
    return {
      provider: this.name,
      reference: typeof body.reference === 'string' && body.reference ? body.reference : request.reference || request.creditId,
    };
  }
}

export function resolveSettlementAdapter(fetchFn?: FetchFn): SettlementAdapter {
  const url = process.env.SETTLEMENT_WEBHOOK_URL?.trim();
  const secret = process.env.SETTLEMENT_WEBHOOK_SECRET?.trim();
  if (url && secret) return new HttpSettlementAdapter(url, secret, fetchFn);
  return new ManualSettlementAdapter();
}
