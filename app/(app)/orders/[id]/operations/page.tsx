'use client';
import { use, useEffect, useState } from 'react';

type Line = { productId?: string; name: string; quantity: number };
type Shipment = { _id: string; carrier: string; trackingNumber: string; status: string };
type ReturnCase = { _id: string; status: string; reason: string; lines: Array<{ productId: string; quantity: number; received: number }> };
type View = {
  order: { status: string; products: Line[] }; shipments: Shipment[]; returns: ReturnCase[];
  credits: Array<{ _id: string; amountMinor: number; currency: string; kind: string }>;
  shortages?: Array<{ _id: string; productId: string | null; shortUnits: number; reason: string }>;
  nextCursors?: { shipments?: string | null; returns?: string | null; credits?: string | null; shortages?: string | null };
  capabilities: { dispatch: boolean; allocate?: boolean; cancelUnfulfilled?: boolean; requestReturn: boolean; approveReturn: boolean };
};
async function read(response: Response) {
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Operation failed');
  return data;
}
export default function OrderOperationsPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return <Operations key={id} id={id} />;
}
function Operations({ id }: { id: string }) {
  const base = `/api/orders/${id}/operations`;
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [action, setAction] = useState('shipment.create');
  const [productId, setProductId] = useState('');
  const [quantity, setQuantity] = useState('1');
  const [carrier, setCarrier] = useState('');
  const [trackingNumber, setTracking] = useState('');
  const [targetId, setTargetId] = useState('');
  const [note, setNote] = useState('');
  const [disposition, setDisposition] = useState('restock');
  const [dropName, setDropName] = useState('');
  const [dropPhone, setDropPhone] = useState('');
  const [dropLine1, setDropLine1] = useState('');
  const [dropCity, setDropCity] = useState('');
  const [dropPin, setDropPin] = useState('');
  const [weightKg, setWeightKg] = useState('');
  const [feeBps, setFeeBps] = useState('');
  const [taxBps, setTaxBps] = useState('');
  const [pending, setPending] = useState(false);
  const [loadingSection, setLoadingSection] = useState('');
  const [intent, setIntent] = useState<{ key: string; body: string } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    fetch(base, { signal: controller.signal }).then(read).then(setView).catch(failure => {
      if (!controller.signal.aborted) setError(failure.message);
    });
    return () => controller.abort();
  }, [base]);
  async function loadMore(section: 'shipments' | 'returns' | 'credits' | 'shortages') {
    const cursor = view?.nextCursors?.[section];
    if (!cursor || loadingSection) return;
    setLoadingSection(section);
    setError('');
    try {
      const params = new URLSearchParams({ limit: '100', [`${section}Cursor`]: cursor });
      const next = await fetch(`${base}?${params}`).then(read) as View;
      setView((prev) => prev ? {
        ...prev,
        shipments: section === 'shipments' ? [...prev.shipments, ...next.shipments] : prev.shipments,
        returns: section === 'returns' ? [...prev.returns, ...next.returns] : prev.returns,
        credits: section === 'credits' ? [...prev.credits, ...next.credits] : prev.credits,
        shortages: section === 'shortages' ? [...(prev.shortages ?? []), ...(next.shortages ?? [])] : prev.shortages,
        nextCursors: { ...prev.nextCursors, [section]: next.nextCursors?.[section] ?? null },
      } : prev);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Failed to load more history.');
    } finally {
      setLoadingSection('');
    }
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const body = JSON.stringify({
      action, carrier, trackingNumber, note, shipmentId: targetId, returnId: targetId, creditId: targetId,
      restockingFeeBps: feeBps ? Number(feeBps) : undefined,
      taxBps: taxBps ? Number(taxBps) : undefined,
      lines: [{ productId, quantity: Number(quantity), disposition }],
      dropoff: action === 'shipment.create' && dropName.trim()
        ? { name: dropName, phone: dropPhone, line1: dropLine1, city: dropCity, postalCode: dropPin || undefined, country: 'IN' }
        : undefined,
      parcel: weightKg ? { weightKg: Number(weightKg) } : undefined,
    });
    const current = intent ?? { key: crypto.randomUUID(), body };
    setIntent(current); setPending(true); setError(''); setNotice('');
    try {
      await fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': current.key }, body: current.body }).then(read);
      setNotice('Operation confirmed. Credit memos are accounting records, not payment refunds.');
      try {
        setView(await fetch(base).then(read));
        setIntent(null);
      } catch { setError('Operation confirmed, but the view could not refresh. Retry safely using the same intent.'); }
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Result uncertain; retry the same intent.');
    } finally { setPending(false); }
  }
  if (!view) return <section className="p-6">{error ? <p role="alert">{error}</p> : <p role="status">Loading order operations…</p>}</section>;
  const needsLine = ['shipment.create', 'return.request', 'return.receive'].includes(action);
  const choices = [
    ...(view.capabilities.dispatch ? ['shipment.create', 'return.receive'] : []),
    ...(view.capabilities.allocate ? ['order.allocate'] : []),
    ...(view.capabilities.cancelUnfulfilled ? ['order.cancel_unfulfilled'] : []),
    ...(view.capabilities.requestReturn ? ['shipment.deliver', 'return.request', 'shipment.rotate_tracking_link'] : []),
    ...(view.capabilities.approveReturn ? ['return.authorize', 'return.reject', 'credit.settle'] : []),
  ];
  const moreButton = (section: 'shipments' | 'returns' | 'credits' | 'shortages', label: string) => (
    view.nextCursors?.[section] ? <p className="mt-2"><button type="button" disabled={loadingSection !== ''} onClick={() => void loadMore(section)} className="underline disabled:opacity-50">{loadingSection === section ? 'Loading…' : label}</button></p> : null
  );
  return <section className="mx-auto max-w-5xl space-y-5 p-4 md:p-8">
    <a href="/orders" className="text-sm underline">Back to orders</a>
    <h1 className="text-2xl font-semibold">Dispatch and authorized returns</h1>
    <p className="text-sm">Order status: {view.order.status}. Reserve stock in its ledger before dispatch.</p>
    <form onSubmit={submit} className="space-y-3 rounded-xl border border-border bg-card p-5">
      <fieldset disabled={pending || intent !== null} className="grid gap-3 md:grid-cols-2">
        <label>Operation<select value={choices.includes(action) ? action : ''} required onChange={event => setAction(event.target.value)}
          className="block w-full rounded border border-border bg-background p-2">
          <option value="" disabled>Choose operation</option>{choices.map(value => <option key={value}>{value}</option>)}
        </select></label>
        {needsLine && <>
          <label>Product<select value={productId} required onChange={event => setProductId(event.target.value)}
            className="block w-full rounded border border-border bg-background p-2">
            <option value="">Choose canonical product</option>
            {view.order.products.filter(line => line.productId).map((line, index) =>
              <option key={`${line.productId}-${index}`} value={line.productId}>{line.name} ({line.quantity} ordered)</option>)}
          </select></label>
          <label>Whole units<input type="number" min="1" max="100000" step="1" value={quantity} required
            onChange={event => setQuantity(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
        </>}
        {action === 'shipment.create' && <>
          <label>Carrier<input value={carrier} maxLength={80} required onChange={event => setCarrier(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
          <label>Tracking reference<input value={trackingNumber} maxLength={160} required onChange={event => setTracking(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
          <label>Recipient name<input value={dropName} maxLength={120} onChange={event => setDropName(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
          <label>Recipient phone<input value={dropPhone} maxLength={24} onChange={event => setDropPhone(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
          <label>Address line 1<input value={dropLine1} maxLength={200} onChange={event => setDropLine1(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
          <label>City<input value={dropCity} maxLength={80} onChange={event => setDropCity(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
          <label>PIN code<input value={dropPin} maxLength={12} inputMode="numeric" onChange={event => setDropPin(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
          <label>Weight (kg, optional)<input type="number" min="0" step="0.1" value={weightKg} onChange={event => setWeightKg(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
        </>}
        {action === 'shipment.rotate_tracking_link' && <p className="text-sm md:col-span-2">Issues a new public tracking link. The old link stops working; the new link is shown once — share it with the customer.</p>}
        {action === 'order.cancel_unfulfilled' && <p className="text-sm md:col-span-2">Cancels every unfulfilled unit on this order and releases its reservations. Shipped units are not touched.</p>}
        {!['shipment.create', 'return.request', 'order.allocate', 'order.cancel_unfulfilled', 'shipment.rotate_tracking_link'].includes(action) && <label>Shipment or return ID
          <input value={targetId} required onChange={event => setTargetId(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>}
        {action === 'return.receive' && <>
          <label>Inspection disposition<select value={disposition} onChange={event => setDisposition(event.target.value)}
            className="block w-full rounded border border-border bg-background p-2"><option value="restock">Resalable — restock</option><option value="damaged">Damaged — quarantine</option></select></label>
          <label>Restocking fee (basis points, optional)<input type="number" min="0" max="5000" step="1" value={feeBps} onChange={event => setFeeBps(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
          <label>Tax on net credit (basis points, optional)<input type="number" min="0" max="2800" step="1" value={taxBps} onChange={event => setTaxBps(event.target.value)} className="block w-full rounded border border-border bg-background p-2" /></label>
        </>}
        {action === 'credit.settle' && <p className="text-sm md:col-span-2">Settles the credit memo identified below through the configured settlement provider. A memo is not a payment refund until this confirms.</p>}
        <label className="md:col-span-2">Reason / inspection / delivery proof<input value={note} maxLength={500}
          required={action !== 'shipment.create'} onChange={event => setNote(event.target.value)}
          className="block w-full rounded border border-border bg-background p-2" /></label>
      </fieldset>
      {error && <p role="alert" className="text-sm text-red-500">{error}</p>}
      {notice && <p role="status" className="text-sm">{notice}</p>}
      <button disabled={pending || !choices.includes(action)} className="rounded bg-primary px-4 py-2 text-primary-foreground">
        {pending ? 'Processing…' : intent ? 'Retry same operation' : 'Submit operation'}
      </button>
      {intent && !pending && <button type="button" className="ml-3 underline" onClick={() => {
        if (window.confirm('Check the current operation state before starting a different intent. Continue?')) setIntent(null);
      }}>Start different intent</button>}
    </form>
    <section><h2 className="font-semibold">Stock shortages (backorders)</h2>
      {(view.shortages ?? []).length === 0
        ? <p className="mt-2 text-sm text-muted-foreground">No recorded shortages for this order.</p>
        : view.shortages!.map(shortage => <p key={shortage._id} className="mt-2 rounded border border-amber-500/40 p-3 text-sm">
          {shortage.productId ?? 'Unmapped product'}: {shortage.shortUnits} short · {shortage.reason.replaceAll('_', ' ')}
        </p>)}{moreButton('shortages', 'Load more shortages')}</section>
    <section><h2 className="font-semibold">Shipments — most recent first</h2>
      {view.shipments.map(shipment => <p key={shipment._id} className="mt-2 rounded border p-3 text-sm">
        {shipment._id} · {shipment.carrier} · {shipment.trackingNumber} · {shipment.status}
      </p>)}{moreButton('shipments', 'Load more shipments')}</section>
    <section><h2 className="font-semibold">Return cases — most recent first</h2>
      {view.returns.map(record => <div key={record._id} className="mt-2 rounded border p-3 text-sm">
        <p>{record._id} · {record.status} · {record.reason}</p>
        {record.lines.map(line => <p key={line.productId}>{line.productId}: {line.received}/{line.quantity} received</p>)}
      </div>)}{moreButton('returns', 'Load more return cases')}</section>
    <section><h2 className="font-semibold">Credit memos — most recent first</h2>
      {view.credits.map(credit => <p key={credit._id} className="mt-2 text-sm">{credit.kind}: {credit.amountMinor / 100} {credit.currency}</p>)}
      {moreButton('credits', 'Load more credit memos')}
    </section>
  </section>;
}
