'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { OrganizationSwitcher } from '@clerk/nextjs';
import { CAPABILITIES, type CapabilityId } from '@/lib/authorization';
import type { OnboardingStatus } from '@/lib/onboarding/status';

export default function OnboardingPage() {
  const [status, setStatus] = useState<OnboardingStatus | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    fetch('/api/onboarding/status')
      .then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || 'Setup status could not be loaded.');
        if (!cancelled) setStatus(body as OnboardingStatus);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Setup status could not be loaded.');
      });
    return () => { cancelled = true; };
  }, []);

  const capabilityRows = (Object.entries(CAPABILITIES) as Array<[CapabilityId, (typeof CAPABILITIES)[CapabilityId]]>)
    .filter(([, def]) => def.access === 'tenant' || def.access === 'admin')
    .sort(([a], [b]) => a.localeCompare(b));

  return (
    <div className="mx-auto max-w-4xl px-4 py-6 sm:px-6">
      <p className="font-data text-[11px] uppercase tracking-[0.22em] text-[#EC4699]">Workspace setup</p>
      <h1 className="font-display mt-2 text-2xl font-semibold">Get started</h1>
      <p className="mb-6 mt-1 text-sm text-[#8A92A3]">
        Your workspace, your data. Demo datasets are always labeled and never mix into
        your real inventory, orders or metrics.
      </p>

      {error && <p className="mb-5 border border-rose-400/40 bg-rose-400/10 px-4 py-3 text-sm text-rose-200">{error}</p>}
      {!status && !error && <p className="font-data text-xs uppercase tracking-wider text-[#8A92A3]">Checking setup…</p>}

      {status && (
        <ol className="space-y-3">
          {status.steps.map((step) => (
            <li key={step.id} className="flex items-start justify-between gap-4 border border-white/[0.08] bg-white/[0.02] px-4 py-3">
              <div>
                <p className="font-display font-semibold">
                  <span className={step.done ? 'text-emerald-300' : 'text-amber-300'}>{step.done ? 'Done' : 'Todo'}</span>
                  {' · '}{step.label}
                </p>
                <p className="mt-1 text-sm text-[#8A92A3]">{step.detail}</p>
              </div>
              {!step.done && (
                <Link href={step.href} className="shrink-0 border border-[#EC4699] px-3 py-1.5 font-data text-[11px] uppercase tracking-wider text-[#EC4699]">
                  Open
                </Link>
              )}
            </li>
          ))}
        </ol>
      )}

      <section className="mt-8 border border-white/[0.08] bg-white/[0.02] p-5">
        <h2 className="font-display font-semibold">Your workspace and team</h2>
        <p className="mt-2 text-sm text-[#8A92A3]">
          Switch workspaces or manage members and invitations in Clerk. Roles are assigned
          per member (admin, finance, commercial, inventory, warehouse, operator, viewer)
          and enforced on the server for every action — hiding a button is never the control.
        </p>
        <div className="mt-4">
          <OrganizationSwitcher hidePersonal={false} />
        </div>
      </section>

      <section className="mt-6 border border-white/[0.08] bg-white/[0.02] p-5">
        <h2 className="font-display font-semibold">What each role can do</h2>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-[560px] border-collapse font-data text-[12px]">
            <thead>
              <tr className="border-b border-white/[0.08] text-left text-[10px] uppercase tracking-wider text-[#6B7280]">
                <th className="py-2 pr-4 font-medium">Capability</th>
                <th className="py-2 pr-4 font-medium">Access</th>
                <th className="py-2 font-medium">Meaning</th>
              </tr>
            </thead>
            <tbody>
              {capabilityRows.map(([id, def]) => (
                <tr key={id} className="border-b border-white/[0.06] last:border-b-0">
                  <td className="py-2 pr-4 text-white">{id}</td>
                  <td className="py-2 pr-4 text-[#8A92A3]">{def.access}{def.permission ? ` · ${def.permission}` : ''}</td>
                  <td className="py-2 text-[#9AA2B1]">{def.description}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
