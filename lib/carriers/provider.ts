import { createHash } from 'crypto';
import type { DropoffAddress, ParcelMetadata } from './address';

export interface LabelRequest {
  /** Provider idempotency key — retries after a timeout reuse it verbatim. */
  requestKey: string;
  shipmentId: string;
  carrier: string;
  trackingNumber: string;
  dropoff?: DropoffAddress;
  parcel?: ParcelMetadata;
}

export interface LabelResult {
  provider: string;
  labelId: string;
  trackingNumber: string;
  labelUrl?: string;
}

export interface CarrierProvider {
  readonly name: string;
  createLabel(request: LabelRequest): Promise<LabelResult>;
}

type FetchFn = (url: string, init: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/**
 * Deterministic offline provider used when no carrier API is configured:
 * the same requestKey always yields the same label, so a timeout retry can
 * never mint a second label for one dispatch.
 */
export class ManualCarrierProvider implements CarrierProvider {
  readonly name = 'manual';
  async createLabel(request: LabelRequest): Promise<LabelResult> {
    const digest = createHash('sha256').update(request.requestKey).digest('hex').slice(0, 16).toUpperCase();
    return {
      provider: this.name,
      labelId: `MANUAL-${digest}`,
      trackingNumber: request.trackingNumber,
    };
  }
}

/** HTTP carrier adapter: sends the request key as an idempotency header. */
export class HttpCarrierProvider implements CarrierProvider {
  readonly name = 'http';
  constructor(
    private readonly baseUrl: string,
    private readonly apiKey: string,
    private readonly fetchFn: FetchFn = fetch as FetchFn,
  ) {}

  async createLabel(request: LabelRequest): Promise<LabelResult> {
    const response = await this.fetchFn(`${this.baseUrl.replace(/\/$/, '')}/labels`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
        'idempotency-key': request.requestKey,
      },
      body: JSON.stringify({
        requestKey: request.requestKey,
        shipmentId: request.shipmentId,
        carrier: request.carrier,
        trackingNumber: request.trackingNumber,
        dropoff: request.dropoff,
        parcel: request.parcel,
      }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      throw new Error(`Carrier label request failed (${response.status})`);
    }
    const body = (await response.json()) as { labelId?: unknown; trackingNumber?: unknown; labelUrl?: unknown };
    if (typeof body.labelId !== 'string' || !body.labelId) {
      throw new Error('Carrier label response is missing labelId');
    }
    return {
      provider: this.name,
      labelId: body.labelId,
      trackingNumber: typeof body.trackingNumber === 'string' && body.trackingNumber
        ? body.trackingNumber
        : request.trackingNumber,
      labelUrl: typeof body.labelUrl === 'string' ? body.labelUrl : undefined,
    };
  }
}

export function resolveCarrierProvider(fetchFn?: FetchFn): CarrierProvider {
  const baseUrl = process.env.CARRIER_API_BASE_URL?.trim();
  const apiKey = process.env.CARRIER_API_KEY?.trim();
  if (baseUrl && apiKey) return new HttpCarrierProvider(baseUrl, apiKey, fetchFn);
  return new ManualCarrierProvider();
}
