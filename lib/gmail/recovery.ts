/**
 * Gmail history-expiry recovery bounds and detection.
 *
 * Gmail retains history only for a limited window. When the stored cursor
 * ages out, history.list fails with 404 ("Invalid history event"); retrying
 * the same cursor forever would stall ingestion, and jumping straight to the
 * notification id would silently lose the gap. Instead the webhook records
 * an incident and performs a bounded, deduplicated resync over a recent
 * window (see app/api/webhook/gmail/route.ts).
 */
export const GMAIL_INGESTION_BOUNDS = {
  maxHistoryPages: 20,
  maxResyncPages: 5,
  maxMessagesPerRun: 500,
  runBudgetMs: 240_000,
  resyncWindowDays: 7,
  /** Overlap before the cursor timestamp so boundary mail is re-seen (deduped). */
  resyncOverlapMs: 86_400_000,
} as const;

function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const candidate = error as Record<string, unknown>;
  if (typeof candidate.code === 'number') return candidate.code;
  if (typeof candidate.status === 'number') return candidate.status;
  const response = candidate.response as Record<string, unknown> | undefined;
  if (typeof response?.status === 'number') return response.status;
  return undefined;
}

export function isHistoryExpiredError(error: unknown): boolean {
  if (statusOf(error) === 404) return true;
  const message = error instanceof Error ? error.message : '';
  return /invalid history|history (?:event )?(?:expired|unavailable|not found|too old)/i.test(message);
}

/**
 * Epoch-seconds lower bound for the bounded resync listing: one day before
 * the cursor last advanced (overlap is deduped downstream), but never more
 * than the resync window into the past.
 */
export function resyncAfterEpochSeconds(
  cursorUpdatedAt: Date | string | null | undefined,
  now: Date,
): number {
  const windowStart = now.getTime() - GMAIL_INGESTION_BOUNDS.resyncWindowDays * 86_400_000;
  const cursorTime = cursorUpdatedAt ? new Date(cursorUpdatedAt).getTime() : Number.NaN;
  const overlapStart = Number.isFinite(cursorTime)
    ? cursorTime - GMAIL_INGESTION_BOUNDS.resyncOverlapMs
    : windowStart;
  return Math.floor(Math.max(windowStart, overlapStart) / 1000);
}

export function ingestionBudgetExceeded(
  startedAtMs: number,
  processedCount: number,
  nowMs: number,
): boolean {
  return (
    processedCount >= GMAIL_INGESTION_BOUNDS.maxMessagesPerRun ||
    nowMs - startedAtMs >= GMAIL_INGESTION_BOUNDS.runBudgetMs
  );
}
