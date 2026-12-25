import { randomUUID } from 'crypto';

export interface AiTraceEvent {
  traceId: string;
  at: string;
  orgId: string;
  intent?: string;
  routeTier?: 'lexical' | 'embedding' | 'fallback';
  toolIds: string[];
  toolPolicy: Record<string, 'allowed' | 'denied'>;
  sourceIds: string[];
  generationMode?: string;
  validationRejected?: boolean;
  validationReasons?: string[];
  modelRevision?: string;
  promptVersion?: string;
  totalMs: number;
  fallback?: string;
  failureClass?: string;
}

type TraceFetch = (url: string, init: RequestInit) => Promise<{ ok: boolean; status: number }>;

/**
 * Structured trace emission. Only allowlisted operational fields are ever
 * serialized — never the query, answer text, or any customer content.
 * Delivery is best-effort: tracing must never break or delay the answer.
 */
export async function emitAiTrace(
  event: Omit<AiTraceEvent, 'traceId' | 'at'> & { traceId?: string },
  fetchFn: TraceFetch = fetch as TraceFetch,
): Promise<void> {
  const trace: AiTraceEvent = {
    ...event,
    traceId: event.traceId ?? randomUUID(),
    at: new Date().toISOString(),
  };
  const url = process.env.AI_TRACE_WEBHOOK_URL?.trim();
  if (url) {
    try {
      await fetchFn(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(process.env.AI_TRACE_WEBHOOK_SECRET
            ? { authorization: `Bearer ${process.env.AI_TRACE_WEBHOOK_SECRET}` }
            : {}),
        },
        body: JSON.stringify(trace),
        signal: AbortSignal.timeout(2_000),
      });
      return;
    } catch {
      // Fall through to console; tracing failure is never user-visible.
    }
  }
  try {
    console.info(JSON.stringify({ aiTrace: trace }));
  } catch {
    // ignore
  }
}
