export interface OnboardingStep {
  id: string;
  label: string;
  done: boolean;
  href: string;
  detail: string;
}

export interface OnboardingStatus {
  orgId: string;
  ready: boolean;
  steps: OnboardingStep[];
  counts: { inventory: number; orders: number };
}

interface OnboardingCollection {
  countDocuments(filter: Record<string, unknown>): Promise<number>;
  findOne(filter: Record<string, unknown>): Promise<Record<string, unknown> | null>;
}

export interface OnboardingDb {
  collection(name: string): OnboardingCollection;
}

/**
 * Honest setup completeness: every step is derived from workspace data.
 * A failed read throws — counts are never fabricated as zero-by-default
 * success downstream; callers surface the outage instead.
 */
export async function getOnboardingStatus(db: OnboardingDb, orgId: string): Promise<OnboardingStatus> {
  const [inventory, orders, shop, gmail] = await Promise.all([
    db.collection('inventory').countDocuments({ orgId }),
    db.collection('orders').countDocuments({ orgId }),
    db.collection('shop_connections').findOne({ orgId, status: 'active' }),
    db.collection('integration_credentials').findOne({ orgId, provider: 'gmail' }),
  ]);

  const steps: OnboardingStep[] = [
    {
      id: 'catalog',
      label: 'Add catalog products',
      done: inventory > 0,
      href: '/inventory',
      detail: inventory > 0 ? `${inventory} items in this workspace` : 'Import or add your first inventory items',
    },
    {
      id: 'orders',
      label: 'Record or receive a first order',
      done: orders > 0,
      href: '/orders',
      detail: orders > 0 ? `${orders} orders recorded` : 'Orders arrive by email or manual entry',
    },
    {
      id: 'shopify',
      label: 'Connect Shopify (optional)',
      done: Boolean(shop),
      href: '/connect',
      detail: shop ? `Connected: ${String(shop.shopDomain ?? '')}` : 'Read-only sync for the Flow Point scoreboard',
    },
    {
      id: 'gmail',
      label: 'Connect Gmail intake (optional)',
      done: Boolean(gmail),
      href: '/email-drafts',
      detail: gmail ? 'Mailbox connected for order intake' : 'Email orders land as drafts for review',
    },
  ];

  return {
    orgId,
    ready: steps.every((step) => step.done),
    steps,
    counts: { inventory, orders },
  };
}
