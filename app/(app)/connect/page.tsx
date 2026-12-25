'use client';

import { Suspense, useEffect, useState } from 'react';
import { useSearchParams } from 'next/navigation';

interface SyncStatus {
  connected: boolean;
  shopDomain: string | null;
  status: string;
  lastSyncAt: string | null;
  freshnessMinutes: number | null;
  freshnessColor: 'green' | 'amber' | 'red';
  recommendationsActive: boolean;
  productCount: number;
  inventoryCount: number;
}

function ConnectForm() {
  const searchParams = useSearchParams();
  const statusParam = searchParams.get('status');
  const [shop, setShop] = useState('');
  const [sync, setSync] = useState<SyncStatus | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/sync/status')
      .then(async (response) => {
        if (!response.ok) throw new Error('Sync status could not be loaded.');
        const body = (await response.json()) as SyncStatus;
        if (!cancelled) setSync(body);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Sync status could not be loaded.');
      });
    return () => { cancelled = true; };
  }, []);

  const connect = (event: React.FormEvent) => {
    event.preventDefault();
    const domain = shop.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(domain)) {
      setError('Enter a shop domain like acme.myshopify.com');
      return;
    }
    setBusy(true);
    const formEl = document.createElement('form');
    formEl.method = 'get';
    formEl.action = '/api/shopify/install';
    const shopInput = document.createElement('input');
    shopInput.type = 'hidden';
    shopInput.name = 'shop';
    shopInput.value = domain;
    formEl.appendChild(shopInput);
    document.body.appendChild(formEl);
    formEl.submit();
    formEl.remove();
  };

  const disconnect = async () => {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/api/shopify/disconnect', { method: 'POST' });
      if (!response.ok) throw new Error('Disconnect failed.');
      setSync(null);
      window.location.reload();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Disconnect failed.');
      setBusy(false);
    }
  };

  return (
    <div className="min-h-full px-4 py-6 sm:px-6">
      <div className="mx-auto max-w-3xl">
        <p className="font-data text-[11px] uppercase tracking-[0.22em] text-[#EC4699]">Flow Point</p>
        <h1 className="font-display mt-2 text-2xl font-semibold">Connect Shopify</h1>
        <p className="mb-6 mt-1 text-sm text-[#8A92A3]">
          Read-only scopes: products, inventory, orders and locations. The token is encrypted
          and scoped to this workspace.
        </p>

        {statusParam === 'ok' && (
          <p className="mb-5 border border-emerald-400/40 bg-emerald-400/10 px-4 py-3 text-sm text-emerald-200" role="status">
            Shop connected. The first sync runs in the background — watch freshness move to green.
          </p>
        )}
        {statusParam === 'error' && (
          <p className="mb-5 border border-rose-400/40 bg-rose-400/10 px-4 py-3 text-sm text-rose-200">
            Connection failed. Check the shop domain and that you approve the read-only scopes.
          </p>
        )}
        {error && <p className="mb-5 border border-rose-400/40 bg-rose-400/10 px-4 py-3 text-sm text-rose-200">{error}</p>}

        <section className="border border-white/[0.08] bg-white/[0.02] p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 className="font-display font-semibold">Connection</h2>
            <span className="font-data text-[11px] uppercase tracking-wider text-[#8A92A3]">
              {sync === null ? 'Checking…' : sync.connected ? `Connected · ${sync.shopDomain}` : 'Not connected'}
            </span>
          </div>
          {sync?.connected && (
            <dl className="mt-4 grid gap-3 font-data text-[12px] text-[#C6CBD6] sm:grid-cols-3">
              <div><dt className="text-[#6B7280]">Products</dt><dd className="mt-1 text-white">{sync.productCount}</dd></div>
              <div><dt className="text-[#6B7280]">Variants</dt><dd className="mt-1 text-white">{sync.inventoryCount}</dd></div>
              <div><dt className="text-[#6B7280]">Freshness</dt><dd className="mt-1 text-white">{sync.freshnessMinutes ?? '—'} min ({sync.freshnessColor})</dd></div>
            </dl>
          )}

          {!sync?.connected ? (
            <form onSubmit={connect} className="mt-5 flex flex-col gap-3 sm:flex-row">
              <label className="sr-only" htmlFor="shop-domain">Shopify shop domain</label>
              <input
                id="shop-domain"
                value={shop}
                onChange={(event) => setShop(event.target.value)}
                placeholder="acme.myshopify.com"
                className="min-w-0 flex-1 border border-white/[0.16] bg-transparent px-3 py-2.5 font-data text-sm text-white placeholder:text-[#6B7280]"
              />
              <button
                type="submit"
                disabled={busy}
                className="bg-[#EC4699] px-5 py-2.5 font-data text-[11px] font-semibold uppercase tracking-wider text-[#0A0B0F] disabled:opacity-50"
              >
                Connect shop
              </button>
            </form>
          ) : (
            <button
              type="button"
              onClick={() => void disconnect()}
              disabled={busy}
              className="mt-5 border border-rose-400/50 px-4 py-2 font-data text-[11px] uppercase tracking-wider text-rose-300 disabled:opacity-50"
            >
              Disconnect shop
            </button>
          )}
        </section>
      </div>
    </div>
  );
}

export default function ConnectPage() {
  return (
    <Suspense fallback={<p className="px-6 py-10 font-data text-xs uppercase tracking-wider text-[#8A92A3]">Loading…</p>}>
      <ConnectForm />
    </Suspense>
  );
}
