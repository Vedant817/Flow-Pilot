'use client';

import { use, useEffect, useState } from 'react';
import Link from 'next/link';
import { downloadBase64Csv, recordAction } from '@/components/scoreboard/act';

interface SkuRow {
  inventoryId: string;
  title: string;
  sku: string | null;
  lane: string;
  abcClass: string;
  quantityOnHand: number;
  priceInr: number;
  unitCostInr: number | null;
  costSource: string;
  inrAtRisk: number | null;
  ageDays: number;
  velocityScore: number;
  turnoverRatio: number;
  demandTrend: string;
  seasonalPattern: boolean;
  daysOfCover: number | null;
  reasonLine: string;
  actBlockedReason: string | null;
  adminDeepLink?: string;
}

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });

export default function SkuPage({ params }: { params: Promise<{ inventoryId: string }> }) {
  const { inventoryId } = use(params);
  const [row, setRow] = useState<SkuRow | null>(null);
  const [plan, setPlan] = useState<'free' | 'pro' | null>(null);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch(`/api/scoreboard/${inventoryId}`)
      .then(async (response) => {
        const body = (await response.json().catch(() => ({}))) as { row?: SkuRow; plan?: 'free' | 'pro'; error?: string };
        if (!response.ok || !body.row) throw new Error(body.error || 'Item not found');
        if (!cancelled) { setRow(body.row); setPlan(body.plan ?? 'free'); }
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Item could not be loaded.');
      });
    return () => { cancelled = true; };
  }, [inventoryId]);

  const act = async (kind: 'deeplink_opened' | 'export_csv' | 'export_whatsapp') => {
    if (!row) return;
    setBusy(true);
    setMessage('');
    try {
      const result = await recordAction({ inventoryId: row.inventoryId, kind });
      if (kind === 'deeplink_opened' && row.adminDeepLink) window.open(row.adminDeepLink, '_blank', 'noopener,noreferrer');
      if (kind === 'export_csv' && result.exportPayload.csvBase64) downloadBase64Csv(result.exportPayload.csvBase64, 'flowpoint-sku.csv');
      if (kind === 'export_whatsapp' && result.exportPayload.whatsappText) {
        await navigator.clipboard.writeText(result.exportPayload.whatsappText).catch(() => undefined);
        setMessage('WhatsApp list copied to the clipboard.');
        return;
      }
      setMessage('Action recorded.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  if (error) {
    return (
      <div className="mx-auto max-w-3xl px-6 py-10">
        <Link href="/today" className="font-data text-[11px] uppercase tracking-wider text-[#8A92A3]">← Today&apos;s board</Link>
        <p className="mt-6 border border-rose-400/40 bg-rose-400/10 px-4 py-3 text-sm text-rose-200">{error}</p>
      </div>
    );
  }
  if (!row) return <p className="px-6 py-10 font-data text-xs uppercase tracking-wider text-[#8A92A3]">Loading item…</p>;

  const canAct = plan === 'pro' && row.actBlockedReason === null;
  const metrics: Array<[string, string]> = [
    ['Lane / class', `${row.lane} · ${row.abcClass}`],
    ['On hand', String(row.quantityOnHand)],
    ['Days of cover', row.daysOfCover === null ? '—' : String(Math.round(row.daysOfCover))],
    ['Velocity', `${row.velocityScore} units/mo`],
    ['Days since sale', String(row.ageDays)],
    ['Turnover', row.turnoverRatio.toFixed(2)],
    ['Demand trend', row.demandTrend],
    ['Seasonal', row.seasonalPattern ? 'yes' : 'no'],
    ['Selling price', inr.format(row.priceInr)],
    ['Unit cost', row.unitCostInr === null ? 'missing' : `${inr.format(row.unitCostInr)} (${row.costSource})`],
    ['Cost value exposed', row.inrAtRisk === null ? '—' : inr.format(row.inrAtRisk)],
  ];

  return (
    <div className="mx-auto max-w-3xl px-4 py-6 sm:px-6">
      <Link href="/today" className="font-data text-[11px] uppercase tracking-wider text-[#8A92A3] hover:text-white">← Today&apos;s board</Link>
      <h1 className="font-display mt-4 text-2xl font-semibold">{row.sku ?? row.title}</h1>
      <p className="mt-1 text-sm text-[#8A92A3]">{row.title}</p>
      <p className="mt-4 border border-white/[0.08] bg-white/[0.02] px-4 py-3 text-sm text-[#C6CBD6]">{row.reasonLine}</p>

      <dl className="mt-6 grid gap-px border border-white/[0.08] bg-white/[0.08] sm:grid-cols-2">
        {metrics.map(([label, value]) => (
          <div key={label} className="bg-[#0E1015] px-4 py-3">
            <dt className="font-data text-[10px] uppercase tracking-wider text-[#6B7280]">{label}</dt>
            <dd className="mt-1 font-data text-sm text-white">{value}</dd>
          </div>
        ))}
      </dl>

      {message && <p className="mt-5 text-sm text-[#C6CBD6]" role="status">{message}</p>}
      <div className="mt-6 flex flex-wrap gap-3">
        {canAct ? (
          <>
            <button type="button" disabled={busy} onClick={() => void act('deeplink_opened')} className="bg-[#EC4699] px-4 py-2.5 font-data text-[11px] font-semibold uppercase tracking-wider text-[#0A0B0F] disabled:opacity-50">Open in Shopify</button>
            <button type="button" disabled={busy} onClick={() => void act('export_csv')} className="border border-white/[0.16] px-4 py-2.5 font-data text-[11px] uppercase tracking-wider disabled:opacity-50">Export CSV</button>
            <button type="button" disabled={busy} onClick={() => void act('export_whatsapp')} className="border border-white/[0.16] px-4 py-2.5 font-data text-[11px] uppercase tracking-wider disabled:opacity-50">Copy WhatsApp list</button>
          </>
        ) : (
          <p className="text-sm text-[#8A92A3]">
            {plan !== 'pro'
              ? 'Act is a Pro feature. Upload costs free from Settings; upgrade to open Shopify or export.'
              : `Act blocked: ${(row.actBlockedReason ?? '').replaceAll('_', ' ')}.`}
          </p>
        )}
      </div>
    </div>
  );
}
