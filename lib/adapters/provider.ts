import { createHash } from 'node:crypto';
import { assertSafeAdapterEndpoint, signAdapterRequest } from './security';

export class AdapterProviderError extends Error {
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  constructor(message: string, opts: { retryable?: boolean; retryAfterMs?: number } = {}) {
    super(message);
    this.name = new.target.name;
    this.retryable = opts.retryable ?? true;
    this.retryAfterMs = opts.retryAfterMs;
  }
}

export class ProviderTimeoutError extends AdapterProviderError {}
export class ProviderRateLimitError extends AdapterProviderError {
  constructor(message = 'Adapter provider rate limited the request', retryAfterMs = 30_000) {
    super(message, { retryable: true, retryAfterMs });
  }
}

export interface AdapterPushRequest {
  idempotencyKey: string;
  objectType: string;
  payload: Record<string, unknown>;
  checkpoint?: Record<string, unknown>;
  attempt: number;
}

export interface AdapterPushResult {
  externalId?: string;
  providerCursor?: string;
  /** For batch payloads: external ids the provider has durably accepted. */
  completedExternalIds?: string[];
  checkpoint?: Record<string, unknown>;
}

export interface AdapterProvider {
  readonly name: string;
  push(request: AdapterPushRequest): Promise<AdapterPushResult>;
}

type FetchLike = (url: string, init: RequestInit) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

/**
 * Generic HTTP adapter provider. Sends the job idempotency key verbatim,
 * signs the body with the workspace API secret, and relies on the provider
 * honouring the key for timeout-after-success retries.
 */
export class HttpAdapterProvider implements AdapterProvider {
  readonly name: string;
  constructor(
    private readonly args: {
      providerId: string;
      endpointUrl: string;
      apiSecret: string;
      fetchFn?: FetchLike;
      timeoutMs?: number;
    },
  ) {
    this.name = args.providerId;
  }

  async push(request: AdapterPushRequest): Promise<AdapterPushResult> {
    const endpoint = await assertSafeAdapterEndpoint(this.args.endpointUrl);
    const body = JSON.stringify({
      idempotencyKey: request.idempotencyKey,
      objectType: request.objectType,
      payload: request.payload,
      ...(request.checkpoint ? { checkpoint: request.checkpoint } : {}),
    });
    const fetchFn = this.args.fetchFn ?? fetch;
    let response;
    try {
      response = await fetchFn(endpoint.toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${this.args.apiSecret}`,
          'idempotency-key': request.idempotencyKey,
          'x-adapter-signature': signAdapterRequest(this.args.apiSecret, body),
        },
        body,
        signal: AbortSignal.timeout(this.args.timeoutMs ?? 15_000),
      });
    } catch (error) {
      if (error instanceof Error && error.name === 'TimeoutError') {
        throw new ProviderTimeoutError('Adapter provider timed out');
      }
      throw new ProviderTimeoutError('Adapter provider request failed');
    }
    if (response.status === 429) {
      throw new ProviderRateLimitError('Adapter provider rate limited the request');
    }
    if (!response.ok) {
      throw new AdapterProviderError(`Adapter provider failed (${response.status})`, {
        retryable: response.status >= 500,
      });
    }
    const parsed = await response.json().catch(() => ({})) as Record<string, unknown>;
    return {
      ...(typeof parsed.externalId === 'string' ? { externalId: parsed.externalId } : {}),
      ...(typeof parsed.providerCursor === 'string' ? { providerCursor: parsed.providerCursor } : {}),
      ...(Array.isArray(parsed.completedExternalIds)
        ? { completedExternalIds: parsed.completedExternalIds.filter((v): v is string => typeof v === 'string') }
        : {}),
      ...(parsed.checkpoint && typeof parsed.checkpoint === 'object' && !Array.isArray(parsed.checkpoint)
        ? { checkpoint: parsed.checkpoint as Record<string, unknown> }
        : {}),
    };
  }
}

export type FakeProviderMode = 'ok' | 'timeout-after-success' | 'rate-limit-once' | 'partial-batch-once';

/**
 * Contract-test fake provider. Records durably accepted idempotency keys so
 * timeout-after-success retries return the original result without minting a
 * second external effect.
 */
export class FakeAdapterProvider implements AdapterProvider {
  readonly name: string;
  readonly accepted = new Map<string, AdapterPushResult>();
  readonly calls: AdapterPushRequest[] = [];
  private rateLimitedKeys = new Set<string>();
  private partialKeys = new Set<string>();
  private timedOutKeys = new Set<string>();

  constructor(
    providerId = 'fake',
    private readonly mode: FakeProviderMode = 'ok',
  ) {
    this.name = providerId;
  }

  get externalEffectCount(): number {
    return this.accepted.size;
  }

  async push(request: AdapterPushRequest): Promise<AdapterPushResult> {
    this.calls.push(request);
    const existing = this.accepted.get(request.idempotencyKey);
    if (existing) return existing;

    if (this.mode === 'rate-limit-once' && !this.rateLimitedKeys.has(request.idempotencyKey)) {
      this.rateLimitedKeys.add(request.idempotencyKey);
      throw new ProviderRateLimitError('Fake provider rate limit', 30_000);
    }

    const payloadItems = Array.isArray(request.payload.items)
      ? request.payload.items as Array<Record<string, unknown>>
      : null;
    if (payloadItems && this.mode === 'partial-batch-once' && !this.partialKeys.has(request.idempotencyKey)) {
      this.partialKeys.add(request.idempotencyKey);
      const half = payloadItems.slice(0, Math.ceil(payloadItems.length / 2));
      const completedExternalIds = half
        .map((item) => item.externalId)
        .filter((value): value is string => typeof value === 'string');
      const result: AdapterPushResult = {
        completedExternalIds,
        checkpoint: { completedExternalIds },
      };
      this.accepted.set(`${request.idempotencyKey}:checkpoint`, result);
      return result;
    }

    const digest = createHash('sha256').update(request.idempotencyKey).digest('hex').slice(0, 16);
    const result: AdapterPushResult = payloadItems
      ? {
          completedExternalIds: payloadItems
            .map((item) => item.externalId)
            .filter((value): value is string => typeof value === 'string'),
          checkpoint: { completedExternalIds: payloadItems.map((item) => String(item.externalId ?? '')) },
        }
      : { externalId: `ext-${digest}` };
    this.accepted.set(request.idempotencyKey, result);

    if (this.mode === 'timeout-after-success' && !this.timedOutKeys.has(request.idempotencyKey)) {
      this.timedOutKeys.add(request.idempotencyKey);
      throw new ProviderTimeoutError('Fake provider timed out after recording success');
    }
    return result;
  }
}
