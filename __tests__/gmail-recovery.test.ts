/** @jest-environment node */
import {
  GMAIL_INGESTION_BOUNDS,
  ingestionBudgetExceeded,
  isHistoryExpiredError,
  resyncAfterEpochSeconds,
} from '../lib/gmail/recovery';

describe('Gmail history expiry detection', () => {
  test('recognizes 404-shaped errors in Google client forms', () => {
    expect(isHistoryExpiredError({ code: 404 })).toBe(true);
    expect(isHistoryExpiredError({ status: 404 })).toBe(true);
    expect(isHistoryExpiredError({ response: { status: 404 } })).toBe(true);
    expect(isHistoryExpiredError(new Error('Invalid history event'))).toBe(true);
    expect(isHistoryExpiredError(new Error('History expired'))).toBe(true);
  });

  test('does not misclassify unrelated failures', () => {
    expect(isHistoryExpiredError(new Error('network timeout'))).toBe(false);
    expect(isHistoryExpiredError({ code: 500 })).toBe(false);
    expect(isHistoryExpiredError('404')).toBe(false);
    expect(isHistoryExpiredError(null)).toBe(false);
  });
});

describe('bounded resync window', () => {
  const now = new Date('2026-11-25T12:00:00.000Z');

  test('uses one day of overlap before a recent cursor', () => {
    const cursor = new Date(now.getTime() - 2 * 86_400_000);
    expect(resyncAfterEpochSeconds(cursor, now)).toBe(
      Math.floor((cursor.getTime() - 86_400_000) / 1000),
    );
  });

  test('never looks back beyond the resync window', () => {
    const cursor = new Date(now.getTime() - 30 * 86_400_000);
    expect(resyncAfterEpochSeconds(cursor, now)).toBe(
      Math.floor((now.getTime() - GMAIL_INGESTION_BOUNDS.resyncWindowDays * 86_400_000) / 1000),
    );
  });

  test('falls back to the full window without a cursor timestamp', () => {
    expect(resyncAfterEpochSeconds(null, now)).toBe(
      Math.floor((now.getTime() - 7 * 86_400_000) / 1000),
    );
    expect(resyncAfterEpochSeconds('not-a-date', now)).toBe(
      Math.floor((now.getTime() - 7 * 86_400_000) / 1000),
    );
  });
});

describe('ingestion budget', () => {
  test('stops on message count and on elapsed time', () => {
    expect(ingestionBudgetExceeded(0, GMAIL_INGESTION_BOUNDS.maxMessagesPerRun, 1000)).toBe(true);
    expect(ingestionBudgetExceeded(0, 1, GMAIL_INGESTION_BOUNDS.runBudgetMs)).toBe(true);
    expect(ingestionBudgetExceeded(0, 1, 1000)).toBe(false);
  });
});
