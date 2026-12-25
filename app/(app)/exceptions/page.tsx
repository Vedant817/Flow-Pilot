'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';

interface ExceptionItem {
  id: string;
  dedupeKey: string;
  queue: string;
  kind: string;
  title: string;
  severity: string;
  status: string;
  ownerUserId: string | null;
  sourcePath: string;
  nextAction: string;
  ageMs: number;
  resolutions: Array<{ byUserId: string; action: string; note?: string; at: string }>;
}

interface QueueResponse {
  queues: string[];
  items: ExceptionItem[];
}

function ageText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

const SEVERITY_CLASS: Record<string, string> = {
  critical: 'border-rose-400/50 text-rose-300',
  high: 'border-amber-400/50 text-amber-300',
  medium: 'border-sky-400/40 text-sky-300',
  low: 'border-white/[0.14] text-[#8A92A3]',
};

export default function ExceptionsPage() {
  const [data, setData] = useState<QueueResponse | null>(null);
  const [queue, setQueue] = useState<string>('');
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busyKey, setBusyKey] = useState<string | null>(null);

  const load = useCallback(async (selected: string) => {
    setError('');
    try {
      const qs = selected ? `?queue=${encodeURIComponent(selected)}` : '';
      const response = await fetch(`/api/exceptions${qs}`);
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Exceptions could not be loaded.');
      setData(body as QueueResponse);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Exceptions could not be loaded.');
    }
  }, []);

  useEffect(() => { void load(queue); }, [load, queue]);

  const act = async (item: ExceptionItem, action: 'acknowledge' | 'resolve' | 'dismiss') => {
    const note = action === 'acknowledge'
      ? undefined
      : window.prompt(action === 'resolve' ? 'Resolution note (required)' : 'Dismissal note (optional)') ?? undefined;
    if (action === 'resolve' && !note?.trim()) return;
    setBusyKey(item.id);
    setMessage('');
    try {
      const response = await fetch('/api/exceptions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dedupeKey: item.dedupeKey, action, note }),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Update failed.');
      setMessage(`Marked ${action}d.`);
      await load(queue);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Update failed.');
    } finally {
      setBusyKey(null);
    }
  };

  if (!data && !error) {
    return <p className="px-6 py-10 font-data text-xs uppercase tracking-wider text-[#8A92A3]">Loading queues…</p>;
  }

  return (
    <div className="mx-auto max-w-6xl px-4 py-6 sm:px-6">
      <p className="font-data text-[11px] uppercase tracking-[0.22em] text-[#EC4699]">Operations</p>
      <h1 className="font-display mt-2 text-2xl font-semibold">Exception queues</h1>
      <p className="mb-6 mt-1 text-sm text-[#8A92A3]">
        Only the queues your role owns are shown. Items arrive from shortages, late orders,
        approvals, stalled jobs and integration errors — each with an owner, age and next action.
      </p>

      {error && <p className="mb-5 border border-rose-400/40 bg-rose-400/10 px-4 py-3 text-sm text-rose-200">{error}</p>}
      {message && <p className="mb-5 text-sm text-[#C6CBD6]" role="status">{message}</p>}

      {data && (
        <>
          <div className="mb-5 flex flex-wrap gap-2" role="tablist" aria-label="Queues">
            <button
              type="button"
              role="tab"
              aria-selected={queue === ''}
              onClick={() => setQueue('')}
              className={`border px-3 py-1.5 font-data text-[11px] uppercase tracking-wider ${queue === '' ? 'border-[#EC4699] text-[#EC4699]' : 'border-white/[0.12] text-[#8A92A3] hover:text-white'}`}
            >
              All mine
            </button>
            {data.queues.map((q) => (
              <button
                key={q}
                type="button"
                role="tab"
                aria-selected={queue === q}
                onClick={() => setQueue(q)}
                className={`border px-3 py-1.5 font-data text-[11px] uppercase tracking-wider ${queue === q ? 'border-[#EC4699] text-[#EC4699]' : 'border-white/[0.12] text-[#8A92A3] hover:text-white'}`}
              >
                {q}
              </button>
            ))}
          </div>

          {data.items.length === 0 ? (
            <div className="border border-white/[0.08] px-6 py-12 text-center">
              <p className="font-display text-lg font-semibold">Queues are clear</p>
              <p className="mt-2 text-sm text-[#8A92A3]">No open exceptions for your role right now.</p>
            </div>
          ) : (
            <div className="overflow-x-auto border border-white/[0.08]">
              <table className="w-full min-w-[860px] border-collapse font-data text-[12px]">
                <thead>
                  <tr className="border-b border-white/[0.08] text-left text-[10px] uppercase tracking-wider text-[#6B7280]">
                    <th className="px-4 py-3 font-medium">Severity</th>
                    <th className="px-4 py-3 font-medium">Exception</th>
                    <th className="px-4 py-3 font-medium">Age</th>
                    <th className="px-4 py-3 font-medium">Owner</th>
                    <th className="px-4 py-3 font-medium">Next action</th>
                    <th className="px-4 py-3 text-right font-medium">Act</th>
                  </tr>
                </thead>
                <tbody>
                  {data.items.map((item) => (
                    <tr key={item.id} className="border-b border-white/[0.06] align-top last:border-b-0">
                      <td className="whitespace-nowrap px-4 py-3">
                        <span className={`border px-2 py-0.5 text-[10px] uppercase tracking-wider ${SEVERITY_CLASS[item.severity] ?? SEVERITY_CLASS.low}`}>
                          {item.severity}
                        </span>
                        <span className="block pt-1 text-[10px] text-[#6B7280]">{item.queue} · {item.status}</span>
                      </td>
                      <td className="px-4 py-3">
                        <Link href={item.sourcePath} className="text-white hover:text-[#EC4699]">{item.title}</Link>
                        <span className="block text-[10px] text-[#6B7280]">{item.kind}</span>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">{ageText(item.ageMs)}</td>
                      <td className="px-4 py-3 text-[#9AA2B1]">{item.ownerUserId ?? 'unassigned'}</td>
                      <td className="max-w-[240px] px-4 py-3 text-[11px] leading-relaxed text-[#9AA2B1]">{item.nextAction}</td>
                      <td className="whitespace-nowrap px-4 py-3 text-right">
                        <span className="flex items-center justify-end gap-3">
                          <button type="button" disabled={busyKey === item.id} onClick={() => void act(item, 'acknowledge')} className="hover:underline">Own it</button>
                          <button type="button" disabled={busyKey === item.id} onClick={() => void act(item, 'resolve')} className="text-emerald-300 hover:underline">Resolve</button>
                          <button type="button" disabled={busyKey === item.id} onClick={() => void act(item, 'dismiss')} className="text-[#8A92A3] hover:underline">Dismiss</button>
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
