'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { downloadBase64Csv, recordAction, type ActKind } from '@/components/scoreboard/act';

interface ScoreboardRow {
  inventoryId: string;
  title: string;
  sku: string | null;
  lane: 'A_PROTECT' | 'C_KILL' | 'B_WATCH';
  abcClass: 'A' | 'B' | 'C';
  quantityOnHand: number;
  priceInr: number;
  unitCostInr: number | null;
  costSource: 'shopify' | 'csv' | 'missing';
  inrAtRisk: number | null;
  ageDays: number;
  velocityScore: number;
  daysOfCover: number | null;
  reasonLine: string;
  rankScore: number;
  actBlockedReason: 'missing_cost' | 'stale_data' | 'snoozed' | null;
  adminDeepLink?: string;
}

interface ScoreboardResponse {
  plan: 'free' | 'pro';
  recommendationsActive: boolean;
  freshnessMinutes: number;
  freshnessColor: 'green' | 'amber' | 'red';
  totals: { inrAtRiskProtect: number; inrAtRiskKill: number; missingCostCount: number };
  rows: ScoreboardRow[];
  nextCursor: string | null;
}

const LANE_LABEL: Record<ScoreboardRow['lane'], string> = {
  A_PROTECT: 'A · Protect',
  C_KILL: 'C · Kill / markdown',
  B_WATCH: 'B · Watch',
};

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 0 });

export default function ScoreboardBoard() {
  const [lane, setLane] = useState<'ALL' | 'A_PROTECT' | 'C_KILL' | 'B_WATCH'>('ALL');
  const [data, setData] = useState<ScoreboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [snoozingId, setSnoozingId] = useState<string | null>(null);
  const [snoozeReason, setSnoozeReason] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`/api/scoreboard?lane=${lane}&limit=50`);
      if (!response.ok) throw new Error('The board could not be loaded.');
      setData((await response.json()) as ScoreboardResponse);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The board could not be loaded.');
    } finally {
      setLoading(false);
    }
  }, [lane]);

  useEffect(() => { void load(); }, [load]);

  const act = async (row: ScoreboardRow, kind: ActKind) => {
    setBusy(true);
    setMessage('');
    try {
      const result = await recordAction({ inventoryId: row.inventoryId, kind });
      if (kind === 'deeplink_opened' && row.adminDeepLink) {
        window.open(row.adminDeepLink, '_blank', 'noopener,noreferrer');
      }
      if (kind === 'export_csv' && result.exportPayload.csvBase64) {
        downloadBase64Csv(result.exportPayload.csvBase64, 'flowpoint-board.csv');
      }
      if (kind === 'export_whatsapp' && result.exportPayload.whatsappText) {
        await navigator.clipboard.writeText(result.exportPayload.whatsappText).catch(() => undefined);
        setMessage('WhatsApp list copied to the clipboard.');
        return;
      }
      setMessage(kind === 'snooze' ? 'Snoozed. It will leave the board until the date passes.' : 'Action recorded.');
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Action failed.');
    } finally {
      setBusy(false);
    }
  };

  const snooze = async (row: ScoreboardRow) => {
    if (snoozeReason.trim().length < 5) {
      setMessage('Add a reason of at least 5 characters to snooze.');
      return;
    }
    setBusy(true);
    try {
      await recordAction({ inventoryId: row.inventoryId, kind: 'snooze', snoozeReason: snoozeReason.trim(), snoozeDays: 7 });
      setSnoozingId(null);
      setSnoozeReason('');
      setMessage('Snoozed for 7 days.');
      await load();
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Snooze failed.');
    } finally {
      setBusy(false);
    }
  };

  const rows = data?.rows ?? [];
  const blocked = (row: ScoreboardRow) => row.actBlockedReason !== null || data?.plan !== 'pro';

  return (
    <div>
      {data && (
        <div className="mb-5 flex flex-wrap items-center gap-4 border border-white/[0.08] bg-white/[0.02] px-4 py-3">
          <span className="flex items-center gap-2 font-data text-[11px] uppercase tracking-wider">
            <span className={`h-2 w-2 rounded-full ${data.freshnessColor === 'green' ? 'bg-emerald-400' : data.freshnessColor === 'amber' ? 'bg-amber-400' : 'bg-rose-400'}`} />
            {data.freshnessColor} · {data.freshnessMinutes} min
          </span>
          <span className="font-data text-[11px] text-[#8A92A3]">
            Cost value exposed — protect {inr.format(data.totals.inrAtRiskProtect)} · kill {inr.format(data.totals.inrAtRiskKill)} · missing cost {data.totals.missingCostCount}
          </span>
          <span className="ml-auto font-data text-[11px] uppercase tracking-wider text-[#8A92A3]">Plan: {data.plan}</span>
        </div>
      )}

      {!data?.recommendationsActive && data && (
        <p className="mb-5 border border-rose-400/40 bg-rose-400/10 px-4 py-3 text-sm text-rose-200">
          Recommendations are off because the sync data is stale or unhealthy. The board is still readable; Act is blocked.
        </p>
      )}

      <div className="mb-4 flex flex-wrap gap-2" role="tablist" aria-label="Scoreboard lanes">
        {(['ALL', 'A_PROTECT', 'C_KILL', 'B_WATCH'] as const).map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={lane === value}
            onClick={() => setLane(value)}
            className={`border px-3 py-1.5 font-data text-[11px] uppercase tracking-wider ${lane === value ? 'border-[#EC4699] text-[#EC4699]' : 'border-white/[0.12] text-[#8A92A3] hover:text-white'}`}
          >
            {value === 'ALL' ? 'All' : LANE_LABEL[value]}
          </button>
        ))}
        <button
          type="button"
          onClick={() => void load()}
          className="ml-auto border border-white/[0.12] px-3 py-1.5 font-data text-[11px] uppercase tracking-wider text-[#8A92A3] hover:text-white"
        >
          Refresh
        </button>
      </div>

      {message && <p className="mb-4 text-sm text-[#C6CBD6]" role="status">{message}</p>}
      {error && <p className="mb-4 border border-rose-400/40 bg-rose-400/10 px-4 py-3 text-sm text-rose-200">{error}</p>}
      {loading && <p className="py-10 text-center font-data text-xs uppercase tracking-wider text-[#8A92A3]">Loading board…</p>}

      {!loading && rows.length === 0 && (
        <div className="border border-white/[0.08] px-6 py-14 text-center">
          <p className="font-display text-lg font-semibold">Nothing flagged yet</p>
          <p className="mt-2 text-sm text-[#8A92A3]">
            Connect a Shopify store and let the first sync finish. New or unpriced variants are not shown as slow stock.
          </p>
          <Link href="/connect" className="mt-5 inline-block border border-[#EC4699] px-4 py-2 font-data text-[11px] uppercase tracking-wider text-[#EC4699]">
            Open Connect
          </Link>
        </div>
      )}

      {rows.length > 0 && (
        <div className="overflow-x-auto border border-white/[0.08]">
          <table className="w-full min-w-[820px] border-collapse font-data text-[12px]">
            <thead>
              <tr className="border-b border-white/[0.08] text-left text-[10px] uppercase tracking-wider text-[#6B7280]">
                <th className="px-4 py-3 font-medium">Lane</th>
                <th className="px-4 py-3 font-medium">Variant</th>
                <th className="px-4 py-3 text-right font-medium">On hand</th>
                <th className="px-4 py-3 text-right font-medium">Cover</th>
                <th className="px-4 py-3 text-right font-medium">Cost value</th>
                <th className="px-4 py-3 font-medium">Why</th>
                <th className="px-4 py-3 text-right font-medium">Act</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.inventoryId} className="border-b border-white/[0.06] align-top last:border-b-0">
                  <td className="whitespace-nowrap px-4 py-3">
                    <span className={row.lane === 'A_PROTECT' ? 'text-amber-300' : row.lane === 'C_KILL' ? 'text-rose-300' : 'text-[#8A92A3]'}>
                      {LANE_LABEL[row.lane]}
                    </span>
                    <span className="block text-[10px] text-[#6B7280]">class {row.abcClass} · cost {row.costSource}</span>
                  </td>
                  <td className="px-4 py-3">
                    <Link href={`/sku/${row.inventoryId}`} className="text-white hover:text-[#EC4699]">
                      {row.sku ?? row.title}
                    </Link>
                    <span className="block max-w-[220px] truncate text-[11px] text-[#8A92A3]">{row.title}</span>
                  </td>
                  <td className="px-4 py-3 text-right">{row.quantityOnHand}</td>
                  <td className="px-4 py-3 text-right">{row.daysOfCover === null ? '—' : `${Math.round(row.daysOfCover)} d`}</td>
                  <td className="px-4 py-3 text-right">{row.inrAtRisk === null ? '—' : inr.format(row.inrAtRisk)}</td>
                  <td className="max-w-[260px] px-4 py-3 text-[11px] leading-relaxed text-[#9AA2B1]">{row.reasonLine}</td>
                  <td className="whitespace-nowrap px-4 py-3 text-right">
                    {blocked(row) ? (
                      <span className="text-[11px] text-[#6B7280]">
                        {data?.plan !== 'pro' ? 'Pro' : row.actBlockedReason?.replaceAll('_', ' ')}
                      </span>
                    ) : snoozingId === row.inventoryId ? (
                      <span className="flex items-center justify-end gap-2">
                        <input
                          value={snoozeReason}
                          onChange={(event) => setSnoozeReason(event.target.value)}
                          placeholder="Reason (min 5 chars)"
                          aria-label="Snooze reason"
                          className="w-40 border border-white/[0.16] bg-transparent px-2 py-1 text-[11px] text-white placeholder:text-[#6B7280]"
                        />
                        <button type="button" disabled={busy} onClick={() => void snooze(row)} className="border border-[#EC4699] px-2 py-1 text-[11px] text-[#EC4699]">Snooze 7d</button>
                      </span>
                    ) : (
                      <span className="flex items-center justify-end gap-3">
                        <button type="button" disabled={busy} onClick={() => void act(row, 'deeplink_opened')} className="text-[#EC4699] hover:underline">Shopify</button>
                        <button type="button" disabled={busy} onClick={() => void act(row, 'export_csv')} className="hover:underline">CSV</button>
                        <button type="button" disabled={busy} onClick={() => void act(row, 'export_whatsapp')} className="hover:underline">WhatsApp</button>
                        <button type="button" disabled={busy} onClick={() => { setSnoozingId(row.inventoryId); setSnoozeReason(''); }} className="hover:underline">Snooze</button>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
