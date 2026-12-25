'use client';

import { useCallback, useEffect, useState } from 'react';

interface QueueOverview {
  counts: Record<string, number>;
  total: number;
  oldestPendingAt: string | null;
  oldestPendingAgeMs: number | null;
  failed: Array<{
    id: string;
    type: string;
    aggregateId: string;
    attempts: number;
    lastError: string | null;
    outcomes: Record<string, { status: string; error?: string }> | null;
    updatedAt: string | null;
  }>;
}

function ageText(ms: number | null): string {
  if (ms === null) return '—';
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return 'under a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h`;
  return `${Math.floor(hours / 24)} d`;
}

export default function OutboxAdminPage() {
  const [data, setData] = useState<QueueOverview | null>(null);
  const [error, setError] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState('');

  const load = useCallback(async () => {
    setError('');
    try {
      const response = await fetch('/api/admin/outbox');
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Queue overview could not be loaded.');
      setData(body as QueueOverview);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Queue overview could not be loaded.');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const retry = async (eventId: string) => {
    setBusyId(eventId);
    setMessage('');
    try {
      const response = await fetch('/api/admin/outbox', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'retry', eventId }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Retry failed.');
      setMessage('Event requeued. Already-finished consumers will be skipped.');
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Retry failed.');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
      <p className="font-data text-[11px] uppercase tracking-[0.22em] text-[#EC4699]">Administration</p>
      <h1 className="font-display mt-2 text-2xl font-semibold">Outbox queue</h1>
      <p className="mb-6 mt-1 text-sm text-[#8A92A3]">
        Durable order events waiting for their projections. A failed AI-memory step never
        blocks the sales rollup; retrying an event skips consumers that already finished.
      </p>

      {error && <p className="mb-5 border border-rose-400/40 bg-rose-400/10 px-4 py-3 text-sm text-rose-200">{error}</p>}
      {message && <p className="mb-5 text-sm text-[#C6CBD6]" role="status">{message}</p>}

      {!data && !error && <p className="font-data text-xs uppercase tracking-wider text-[#8A92A3]">Loading queue…</p>}

      {data && (
        <>
          <div className="mb-6 grid gap-3 sm:grid-cols-4">
            {(['pending', 'processing', 'failed', 'completed'] as const).map((status) => (
              <div key={status} className="border border-white/[0.08] bg-white/[0.02] px-4 py-3">
                <p className="font-data text-[10px] uppercase tracking-wider text-[#6B7280]">{status}</p>
                <p className="mt-1 font-data text-xl text-white">{data.counts[status] ?? 0}</p>
              </div>
            ))}
          </div>
          <p className="mb-6 font-data text-[11px] text-[#8A92A3]">
            Total {data.total} · oldest waiting {ageText(data.oldestPendingAgeMs)}
          </p>

          <h2 className="font-display font-semibold">Exhausted events</h2>
          {data.failed.length === 0 ? (
            <p className="mt-3 text-sm text-[#8A92A3]">No exhausted events. Nothing needs recovery.</p>
          ) : (
            <div className="mt-3 overflow-x-auto border border-white/[0.08]">
              <table className="w-full min-w-[720px] border-collapse font-data text-[12px]">
                <thead>
                  <tr className="border-b border-white/[0.08] text-left text-[10px] uppercase tracking-wider text-[#6B7280]">
                    <th className="px-4 py-3 font-medium">Event</th>
                    <th className="px-4 py-3 font-medium">Attempts</th>
                    <th className="px-4 py-3 font-medium">Consumers</th>
                    <th className="px-4 py-3 font-medium">Last error</th>
                    <th className="px-4 py-3 text-right font-medium">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.failed.map((event) => (
                    <tr key={event.id} className="border-b border-white/[0.06] last:border-b-0">
                      <td className="px-4 py-3 text-white">{event.type}<span className="block text-[10px] text-[#6B7280]">{event.aggregateId}</span></td>
                      <td className="px-4 py-3">{event.attempts}</td>
                      <td className="px-4 py-3 text-[#9AA2B1]">
                        {event.outcomes
                          ? Object.entries(event.outcomes).map(([name, o]) => `${name}: ${o.status}`).join(' · ')
                          : '—'}
                      </td>
                      <td className="max-w-[240px] truncate px-4 py-3 text-rose-300">{event.lastError ?? '—'}</td>
                      <td className="px-4 py-3 text-right">
                        <button
                          type="button"
                          disabled={busyId === event.id}
                          onClick={() => void retry(event.id)}
                          className="border border-[#EC4699] px-3 py-1 text-[11px] uppercase tracking-wider text-[#EC4699] disabled:opacity-50"
                        >
                          Retry
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <button
            type="button"
            onClick={() => void load()}
            className="mt-6 border border-white/[0.16] px-4 py-2 font-data text-[11px] uppercase tracking-wider text-[#8A92A3] hover:text-white"
          >
            Refresh
          </button>
        </>
      )}
    </div>
  );
}
