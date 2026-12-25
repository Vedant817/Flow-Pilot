'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';

interface ScoreboardPeek {
  plan: 'free' | 'pro';
  totals: { missingCostCount: number };
}

function BillingButton({ action, label }: { action: 'checkout' | 'portal'; label: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const go = async () => {
    setBusy(true);
    setError('');
    try {
      const response = await fetch(`/api/billing/${action}`, { method: 'POST' });
      const body = (await response.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!response.ok || !body.url) throw new Error(body.error || 'Billing could not be opened.');
      window.location.href = body.url;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Billing could not be opened.');
      setBusy(false);
    }
  };
  return (
    <span>
      <button
        type="button"
        disabled={busy}
        onClick={() => void go()}
        className="border border-[#EC4699] px-4 py-2 font-data text-[11px] font-semibold uppercase tracking-wider text-[#EC4699] disabled:opacity-50"
      >
        {label}
      </button>
      {error && <span className="ml-3 text-sm text-rose-300">{error}</span>}
    </span>
  );
}

export default function SettingsPage() {
  const [plan, setPlan] = useState<'free' | 'pro' | null>(null);
  const [missingCost, setMissingCost] = useState<number | null>(null);
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    fetch('/api/scoreboard?limit=1')
      .then(async (response) => {
        if (!response.ok) return;
        const body = (await response.json()) as ScoreboardPeek;
        if (!cancelled) { setPlan(body.plan); setMissingCost(body.totals.missingCostCount); }
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  const upload = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!file) { setError('Choose a CSV file first.'); return; }
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const form = new FormData();
      form.set('file', file);
      const response = await fetch('/api/costs/csv', { method: 'POST', body: form });
      const body = (await response.json().catch(() => ({}))) as {
        error?: string; rowCount?: number; matchedCount?: number; unmatchedCount?: number;
      };
      if (!response.ok) throw new Error(body.error || 'Upload failed.');
      setMessage(`Imported ${body.matchedCount ?? 0} of ${body.rowCount ?? 0} costs. ${body.unmatchedCount ?? 0} rows matched nothing in this workspace. The board recomputes in the background.`);
      setFile(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Upload failed.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
      <p className="font-data text-[11px] uppercase tracking-[0.22em] text-[#EC4699]">Flow Point</p>
      <h1 className="font-display mt-2 text-2xl font-semibold">Settings</h1>

      <section className="mt-6 border border-white/[0.08] bg-white/[0.02] p-5">
        <h2 className="font-display font-semibold">Plan</h2>
        <p className="mt-2 font-data text-sm text-[#C6CBD6]">
          {plan === null ? 'Checking…' : plan === 'pro' ? 'Pro — Act unlocked (Shopify deep link and CSV/WhatsApp export).' : 'Free — scoreboard up to 10 rows, no Act fields. Cost upload stays free.'}
        </p>
        {plan === 'free' && <p className="mt-2 text-sm text-[#8A92A3]">Pro is ₹5,000–10,000/month and unlocks Act.</p>}
        <div className="mt-4 flex flex-wrap gap-3">
          <BillingButton action="checkout" label="Upgrade to Pro" />
          <BillingButton action="portal" label="Manage billing" />
        </div>
        <p className="mt-4">
          <Link href="/connect" className="font-data text-[11px] uppercase tracking-wider text-[#EC4699]">Manage Shopify connection →</Link>
        </p>
      </section>

      <section className="mt-6 border border-white/[0.08] bg-white/[0.02] p-5">
        <h2 className="font-display font-semibold">Unit costs (CSV)</h2>
        <p className="mt-2 text-sm leading-relaxed text-[#8A92A3]">
          Upload <span className="font-data">sku,unit_cost_inr</span> or{' '}
          <span className="font-data">shopify_variant_id,unit_cost_inr</span>. One upload per hour,
          up to 10,000 rows. Without a cost, rupee figures stay blank — the selling price is
          never substituted.
          {missingCost !== null && ` Currently ${missingCost} variants have no cost.`}
        </p>
        <form onSubmit={upload} className="mt-4 flex flex-col gap-3 sm:flex-row sm:items-center">
          <label className="sr-only" htmlFor="cost-file">Cost CSV file</label>
          <input
            id="cost-file"
            type="file"
            accept=".csv,text/csv"
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
            className="font-data text-xs text-[#C6CBD6]"
          />
          <button
            type="submit"
            disabled={busy || !file}
            className="border border-[#EC4699] px-4 py-2 font-data text-[11px] font-semibold uppercase tracking-wider text-[#EC4699] disabled:opacity-40"
          >
            Upload costs
          </button>
        </form>
        {message && <p className="mt-4 text-sm text-emerald-200" role="status">{message}</p>}
        {error && <p className="mt-4 text-sm text-rose-300">{error}</p>}
      </section>
    </div>
  );
}
