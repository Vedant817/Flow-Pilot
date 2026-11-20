/** @jest-environment node */
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { rateLimitAsync } from '@/lib/rate-limit';
import {
  fetchPublicReference,
  parseFrankfurterRate,
  parseMandiRecords,
  parseOffProducts,
  parseOpenPrices,
  storePublicReference,
  USER_AGENT,
} from '@/lib/reference/public-data';
import { GET, POST } from '@/app/api/reference/catalog/route';

jest.mock('@/lib/auth', () => ({
  requireCapability: jest.fn(),
  AuthorizationError: class extends Error {
    constructor(message: string, public status: number) { super(message); }
  },
}));
jest.mock('@/lib/mongodb', () => {
  const dbConnect = jest.fn();
  return { __esModule: true, default: dbConnect, dbConnect };
});
jest.mock('@/lib/rate-limit', () => ({ rateLimitAsync: jest.fn() }));

const offBody = {
  products: [{ code: '8901719134845', product_name: 'Parle-G Biscuit', brands: 'Parle', categories: 'Dry biscuits', quantity: '45gm' }],
};
const priceBody = {
  items: [{
    product_code: '8902901222456',
    price: 117,
    currency: 'INR',
    date: '2024-01-24',
    owner: 'hidden@example.test',
    product: { product_name: 'Cardomon' },
    location: { osm_address_city: 'Hyderabad' },
  }],
};
const rateBody = { date: '2026-11-20', base: 'USD', quote: 'INR', rate: 93.26 };
const mandiBody = {
  records: [{
    state: 'Haryana', district: 'Rewari', market: 'Kosli', commodity: 'Cauliflower',
    arrival_date: '2026-11-20', min_price: '800', max_price: '1200', modal_price: '1000',
  }],
};

test('parsers keep public reference fields and drop the price owner', () => {
  const [product] = parseOffProducts(offBody);
  expect(product).toMatchObject({ barcode: '8901719134845', name: 'Parle-G Biscuit', brand: 'Parle', license: 'ODbL-1.0' });
  expect(product.categories).toEqual(['Dry biscuits']);
  const [price] = parseOpenPrices(priceBody);
  expect(price).toMatchObject({ productCode: '8902901222456', price: 117, place: 'Hyderabad' });
  expect(JSON.stringify(price)).not.toContain('hidden@example.test');
  expect(parseFrankfurterRate(rateBody)).toMatchObject({ pair: 'USDINR', rate: 93.26, rateDate: '2026-11-20' });
  expect(parseMandiRecords(mandiBody)[0]).toMatchObject({ market: 'Kosli', commodity: 'Cauliflower', modalPrice: 1000 });
  expect(parseFrankfurterRate({ date: '2026-11-20', base: 'EUR', quote: 'INR', rate: 1 })).toBeNull();
});

test('sync asks for one small page and skips mandi without a key', async () => {
  const http = jest.fn(async (url: string, init?: RequestInit) => {
    expect(init?.headers).toMatchObject({ 'User-Agent': USER_AGENT });
    const href = String(url);
    if (href.includes('openfoodfacts.org/api/v2/search')) {
      expect(href).toContain('page_size=20');
      expect(href).toContain('countries_tags_en=en%3Aindia');
      return { ok: true, status: 200, json: async () => offBody };
    }
    if (href.includes('prices.openfoodfacts.org')) return { ok: true, status: 200, json: async () => priceBody };
    if (href.includes('frankfurter.dev')) return { ok: true, status: 200, json: async () => rateBody };
    throw new Error(`unexpected ${href}`);
  });
  const page = await fetchPublicReference(http);
  expect(page.mandiSkipped).toBe('DATA_GOV_IN_API_KEY unset');
  expect(page.products).toHaveLength(1);
  expect(http).toHaveBeenCalledTimes(3);

  const writes: string[] = [];
  const db = {
    collection(name: string) {
      if (name === 'inventory' || name === 'orders') throw new Error(`refused ${name}`);
      return {
        updateOne: async () => { writes.push(name); },
      };
    },
  };
  const stored = await storePublicReference(db, 'org_a', page, new Date('2026-11-20T00:00:00Z'));
  expect(stored).toEqual({ products: 1, prices: 1, rate: 1, mandi: 0 });
  expect(writes).toEqual(['reference_products', 'reference_prices', 'reference_fx']);
});

test('catalog sync is admin-only and stores the fetched page', async () => {
  (requireCapability as jest.Mock).mockImplementation(async (capability: string) => {
    if (capability === 'admin.operate') throw new AuthorizationError('Forbidden', 403);
    return { orgId: 'org_a', userId: 'user_a', role: 'warehouse' };
  });
  expect((await POST(new Request('https://app.example/api/reference/catalog', { method: 'POST' }) as never)).status).toBe(403);

  (requireCapability as jest.Mock).mockResolvedValue({ orgId: 'org_a', userId: 'admin_a', role: 'admin' });
  (rateLimitAsync as jest.Mock).mockResolvedValue({ ok: true, remaining: 3, retryAfterSec: 0 });
  const updateOne = jest.fn(async () => ({ acknowledged: true }));
  (dbConnect as jest.Mock).mockResolvedValue({
    connection: { db: { collection: () => ({ updateOne }) } },
  });
  global.fetch = jest.fn(async (url: string) => {
    const href = String(url);
    const body = href.includes('/api/v2/search') ? offBody
      : href.includes('prices.openfoodfacts') ? priceBody
      : href.includes('frankfurter') ? rateBody
      : null;
    if (!body) throw new Error(href);
    return { ok: true, status: 200, json: async () => body };
  }) as unknown as typeof fetch;

  const response = await POST(new Request('https://app.example/api/reference/catalog', { method: 'POST' }) as never);
  expect(response.status).toBe(200);
  const payload = await response.json();
  expect(payload.stored.products).toBe(1);
  expect(JSON.stringify(payload)).not.toContain('hidden@example.test');
  expect(updateOne).toHaveBeenCalled();
});

test('catalog read does not call the public APIs', async () => {
  (requireCapability as jest.Mock).mockImplementation(async (capability: string) => {
    if (capability === 'admin.operate') throw new AuthorizationError('Forbidden', 403);
    return { orgId: 'org_a', userId: 'user_a', role: 'warehouse' };
  });
  const toArray = jest.fn(async () => []);
  const cursor = { sort: () => ({ limit: () => ({ toArray }) }) };
  (dbConnect as jest.Mock).mockResolvedValue({
    connection: { db: { collection: () => ({ find: () => cursor }) } },
  });
  global.fetch = jest.fn();
  const response = await GET();
  expect(response.status).toBe(200);
  const payload = await response.json();
  expect(payload.canSync).toBe(false);
  expect(payload.note).toContain('not this workspace inventory');
  expect(global.fetch).not.toHaveBeenCalled();
});
