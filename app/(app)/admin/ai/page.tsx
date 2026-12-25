'use client';

import { useCallback, useEffect, useState } from 'react';

type Kind = 'knowledge' | 'order' | 'inventory' | 'feedback' | 'error';

interface Control {
  kind: string;
  refId: string;
  version: number;
  erasedAt: string | null;
  erasedBy: string | null;
  updatedAt: string | null;
}

export default function AdminAiPage() {
  const [controls, setControls] = useState<Control[]>([]);
  const [legacyCount, setLegacyCount] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [kind, setKind] = useState<Kind>('order');
  const [refId, setRefId] = useState('');
  const [busy, setBusy] = useState(false);
  const [evalResult, setEvalResult] = useState<{ version: string; passed: number; total: number; failures: Array<{ id: string; detail: string }> } | null>(null);

  const runEvals = async () => {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/admin/ai/evals');
      const body = await response.json().catch(() => ({}));
      if (!response.ok && !body.total) throw new Error(body.error || 'Evaluations could not run.');
      setEvalResult(body);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Evaluations could not run.');
    } finally {
      setBusy(false);
    }
  };

  const load = useCallback(async () => {
    setError('');
    try {
      const response = await fetch('/api/admin/ai/sources');
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'AI sources could not be loaded.');
      setControls(body.controls ?? []);
      setLegacyCount(body.legacyPrivateWithoutExpiry ?? null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'AI sources could not be loaded.');
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const post = async (payload: Record<string, unknown>, success: string) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const response = await fetch('/api/admin/ai/sources', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(body.error || 'Operation failed.');
      setMessage(success);
      await load();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Operation failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-5xl px-4 py-6 sm:px-6">
      <p className="font-data text-[11px] uppercase tracking-[0.22em] text-[#EC4699]">Administration</p>
      <h1 className="font-display mt-2 text-2xl font-semibold">AI memory sources &amp; erasure</h1>
      <p className="mb-6 mt-1 text-sm text-[#8A92A3]">
        Erasure writes a tombstone and deletes the source’s chunks in one transaction.
        Re-ingesting an erased source is refused, so deleted data cannot silently return.
      </p>

      {error && <p className="mb-5 border border-rose-400/40 bg-rose-400/10 px-4 py-3 text-sm text-rose-200">{error}</p>}
      {message && <p className="mb-5 text-sm text-[#C6CBD6]" role="status">{message}</p>}

      <section className="border border-white/[0.08] bg-white/[0.02] p-5">
        <h2 className="font-display font-semibold">Erase a source</h2>
        <form
          className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-end"
          onSubmit={(event) => {
            event.preventDefault();
            if (!window.confirm(`Erase ${kind} ${refId}? Its memory chunks will be deleted and re-ingestion refused.`)) return;
            void post({ action: 'erase', kind, refId: refId.trim() }, 'Source erased.');
          }}
        >
          <label className="font-data text-[11px] uppercase tracking-wider text-[#8A92A3]">
            Kind
            <select value={kind} onChange={(e) => setKind(e.target.value as Kind)} className="mt-1 block border border-white/[0.16] bg-transparent px-3 py-2 font-data text-sm text-white">
              {(['order', 'inventory', 'feedback', 'error', 'knowledge'] as Kind[]).map((k) => <option key={k} value={k}>{k}</option>)}
            </select>
          </label>
          <label className="flex-1 font-data text-[11px] uppercase tracking-wider text-[#8A92A3]">
            Reference ID
            <input required value={refId} onChange={(e) => setRefId(e.target.value)} placeholder="order-123" className="mt-1 block w-full border border-white/[0.16] bg-transparent px-3 py-2 font-data text-sm text-white placeholder:text-[#6B7280]" />
          </label>
          <button type="submit" disabled={busy} className="border border-rose-400/60 px-4 py-2 font-data text-[11px] font-semibold uppercase tracking-wider text-rose-300 disabled:opacity-50">
            Erase source
          </button>
        </form>
        <div className="mt-5 border-t border-white/[0.08] pt-4">
          <p className="text-sm text-[#8A92A3]">
            Legacy private chunks without expiry: <span className="font-data text-white">{legacyCount ?? '…'}</span>
          </p>
          <button
            type="button"
            disabled={busy || !legacyCount}
            onClick={() => void post({ action: 'expireLegacy' }, 'Legacy private memory expired.')}
            className="mt-3 border border-white/[0.16] px-4 py-2 font-data text-[11px] uppercase tracking-wider text-[#C6CBD6] disabled:opacity-40"
          >
            Expire legacy private memory
          </button>
        </div>
      </section>

      <section className="mt-6 border border-white/[0.08] bg-white/[0.02] p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="font-display font-semibold">AI evaluations (release gate)</h2>
            <p className="mt-1 text-sm text-[#8A92A3]">Versioned golden routing, tool-policy, redaction and adversarial fixtures. Deterministic — no model download.</p>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={() => void runEvals()}
            className="border border-[#EC4699] px-4 py-2 font-data text-[11px] font-semibold uppercase tracking-wider text-[#EC4699] disabled:opacity-50"
          >
            Run evaluations
          </button>
        </div>
        {evalResult && (
          <div className="mt-4">
            <p className="font-data text-sm text-white">
              {evalResult.version}: {evalResult.passed}/{evalResult.total} passed
              {evalResult.failures.length ? <span className="text-rose-300"> — {evalResult.failures.length} failing</span> : null}
            </p>
            {evalResult.failures.map((failure) => (
              <p key={failure.id} className="mt-1 font-data text-[11px] text-rose-300">{failure.id}: {failure.detail}</p>
            ))}
          </div>
        )}
      </section>

      <section className="mt-6">
        <h2 className="font-display font-semibold">Source controls</h2>
        {controls.length === 0 ? (
          <p className="mt-3 text-sm text-[#8A92A3]">No ingestion or erasure controls recorded yet.</p>
        ) : (
          <div className="mt-3 overflow-x-auto border border-white/[0.08]">
            <table className="w-full min-w-[640px] border-collapse font-data text-[12px]">
              <thead>
                <tr className="border-b border-white/[0.08] text-left text-[10px] uppercase tracking-wider text-[#6B7280]">
                  <th className="px-4 py-3 font-medium">Kind</th>
                  <th className="px-4 py-3 font-medium">Reference</th>
                  <th className="px-4 py-3 font-medium">Version</th>
                  <th className="px-4 py-3 font-medium">Erased</th>
                </tr>
              </thead>
              <tbody>
                {controls.map((c, i) => (
                  <tr key={`${c.kind}-${c.refId}-${i}`} className="border-b border-white/[0.06] last:border-b-0">
                    <td className="px-4 py-3 text-white">{c.kind}</td>
                    <td className="px-4 py-3 text-[#9AA2B1]">{c.refId}</td>
                    <td className="px-4 py-3">{c.version}</td>
                    <td className="px-4 py-3">{c.erasedAt ? <span className="text-rose-300">{new Date(c.erasedAt).toLocaleString('en-IN')}</span> : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
