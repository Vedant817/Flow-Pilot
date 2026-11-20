export const OFF_SEARCH = 'https://world.openfoodfacts.org/api/v2/search';
export const OPEN_PRICES = 'https://prices.openfoodfacts.org/api/v1/prices';
export const FRANKFURTER_USD_INR = 'https://api.frankfurter.dev/v2/rate/USD/INR';
export const MANDI_RESOURCE = 'https://api.data.gov.in/resource/9ef84268-d588-465a-a308-a864a43d0070';
export const USER_AGENT = 'Flow-Pilot/1.0 (workspace reference sync)';

export const ATTRIBUTIONS = {
  openFoodFacts: 'Contains data from Open Food Facts, available under the Open Database License.',
  openPrices: 'Contains price data from Open Prices, available under the Open Database License.',
  frankfurter: 'Frankfurter blended FX rate for display only. Not a tax or invoice rate.',
  mandi: 'Agmarknet prices from data.gov.in. Not on-hand stock and not a purchase price for this workspace.',
} as const;

export interface ReferenceHttpResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type ReferenceHttp = (url: string, init?: RequestInit) => Promise<ReferenceHttpResponse>;

export interface ReferenceProduct {
  source: 'open-food-facts';
  barcode: string;
  name: string;
  brand?: string;
  categories: string[];
  quantity?: string;
  license: 'ODbL-1.0';
  sourceUrl: string;
  attribution: string;
}

export interface ReferencePrice {
  source: 'open-prices';
  productCode: string;
  name?: string;
  currency: 'INR';
  price: number;
  observedOn: string;
  place?: string;
  license: 'ODbL-1.0';
  attribution: string;
}

export interface ReferenceRate {
  source: 'frankfurter';
  pair: 'USDINR';
  rateDate: string;
  rate: number;
  attribution: string;
}

export interface ReferenceMandi {
  source: 'data-gov-in';
  state?: string;
  district?: string;
  market: string;
  commodity: string;
  variety?: string;
  grade?: string;
  arrivalDate: string;
  minPrice?: number;
  maxPrice?: number;
  modalPrice?: number;
  attribution: string;
}

export interface ReferencePage {
  products: ReferenceProduct[];
  prices: ReferencePrice[];
  rate: ReferenceRate | null;
  mandi: ReferenceMandi[];
  errors: string[];
  mandiSkipped?: string;
}

interface ReferenceCollection {
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: { upsert?: boolean },
  ): Promise<unknown>;
}

export interface ReferenceDb {
  collection(name: string): ReferenceCollection;
}

function text(value: unknown, max = 160): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  return String(value).trim().slice(0, max);
}

function categoriesOf(value: unknown): string[] {
  if (typeof value === 'string') return value.split(',').map((item) => item.trim()).filter(Boolean).slice(0, 8);
  if (!Array.isArray(value)) return [];
  return value.map((item) => text(item, 80)).filter(Boolean).slice(0, 8);
}

function money(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function day(value: unknown): string {
  const raw = text(value, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : '';
}

export function parseOffProducts(body: unknown): ReferenceProduct[] {
  const products = body && typeof body === 'object' ? (body as { products?: unknown }).products : null;
  if (!Array.isArray(products)) return [];
  const rows: ReferenceProduct[] = [];
  for (const row of products) {
    if (!row || typeof row !== 'object') continue;
    const record = row as { code?: unknown; product_name?: unknown; brands?: unknown; categories?: unknown; quantity?: unknown };
    const barcode = text(record.code, 14);
    const name = text(record.product_name);
    if (!/^\d{8,14}$/.test(barcode) || !name) continue;
    const brand = text(record.brands, 80);
    const quantity = text(record.quantity, 40);
    rows.push({
      source: 'open-food-facts',
      barcode,
      name,
      ...(brand ? { brand } : {}),
      categories: categoriesOf(record.categories),
      ...(quantity ? { quantity } : {}),
      license: 'ODbL-1.0',
      sourceUrl: `https://world.openfoodfacts.org/product/${barcode}`,
      attribution: ATTRIBUTIONS.openFoodFacts,
    });
    if (rows.length >= 20) break;
  }
  return rows;
}

export function parseOpenPrices(body: unknown): ReferencePrice[] {
  const items = body && typeof body === 'object' ? (body as { items?: unknown }).items : null;
  if (!Array.isArray(items)) return [];
  const rows: ReferencePrice[] = [];
  for (const row of items) {
    if (!row || typeof row !== 'object') continue;
    const record = row as {
      product_code?: unknown;
      price?: unknown;
      currency?: unknown;
      date?: unknown;
      product?: { product_name?: unknown };
      location?: { osm_address_city?: unknown; osm_name?: unknown };
    };
    const productCode = text(record.product_code, 14);
    const price = money(record.price);
    const observedOn = day(record.date);
    if (!/^\d{8,14}$/.test(productCode) || price === undefined || record.currency !== 'INR' || !observedOn) continue;
    const name = text(record.product?.product_name);
    const place = text(record.location?.osm_address_city || record.location?.osm_name, 80);
    rows.push({
      source: 'open-prices',
      productCode,
      ...(name ? { name } : {}),
      currency: 'INR',
      price,
      observedOn,
      ...(place ? { place } : {}),
      license: 'ODbL-1.0',
      attribution: ATTRIBUTIONS.openPrices,
    });
    if (rows.length >= 10) break;
  }
  return rows;
}

export function parseFrankfurterRate(body: unknown): ReferenceRate | null {
  if (!body || typeof body !== 'object') return null;
  const record = body as { date?: unknown; base?: unknown; quote?: unknown; rate?: unknown };
  const rate = money(record.rate);
  const rateDate = day(record.date);
  if (record.base !== 'USD' || record.quote !== 'INR' || rate === undefined || !rateDate) return null;
  return {
    source: 'frankfurter',
    pair: 'USDINR',
    rateDate,
    rate,
    attribution: ATTRIBUTIONS.frankfurter,
  };
}

export function parseMandiRecords(body: unknown): ReferenceMandi[] {
  const records = body && typeof body === 'object' ? (body as { records?: unknown }).records : null;
  if (!Array.isArray(records)) return [];
  const rows: ReferenceMandi[] = [];
  for (const row of records) {
    if (!row || typeof row !== 'object') continue;
    const record = row as Record<string, unknown>;
    const market = text(record.market, 80);
    const commodity = text(record.commodity, 80);
    const arrivalDate = day(record.arrival_date);
    if (!market || !commodity || !arrivalDate) continue;
    const state = text(record.state, 80);
    const district = text(record.district, 80);
    const variety = text(record.variety, 80);
    const grade = text(record.grade, 40);
    const minPrice = money(record.min_price);
    const maxPrice = money(record.max_price);
    const modalPrice = money(record.modal_price);
    rows.push({
      source: 'data-gov-in',
      ...(state ? { state } : {}),
      ...(district ? { district } : {}),
      market,
      commodity,
      ...(variety ? { variety } : {}),
      ...(grade ? { grade } : {}),
      arrivalDate,
      ...(minPrice !== undefined ? { minPrice } : {}),
      ...(maxPrice !== undefined ? { maxPrice } : {}),
      ...(modalPrice !== undefined ? { modalPrice } : {}),
      attribution: ATTRIBUTIONS.mandi,
    });
    if (rows.length >= 10) break;
  }
  return rows;
}

async function readJson(http: ReferenceHttp, url: string): Promise<{ ok: true; body: unknown } | { ok: false; status: number }> {
  const response = await http(url, {
    headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) return { ok: false, status: response.status };
  return { ok: true, body: await response.json() };
}

export async function fetchPublicReference(http: ReferenceHttp, mandiApiKey?: string): Promise<ReferencePage> {
  const off = new URL(OFF_SEARCH);
  off.searchParams.set('countries_tags_en', 'en:india');
  off.searchParams.set('fields', 'code,product_name,brands,categories,quantity');
  off.searchParams.set('page_size', '20');
  off.searchParams.set('page', '1');
  const prices = new URL(OPEN_PRICES);
  prices.searchParams.set('currency', 'INR');
  prices.searchParams.set('size', '10');

  const errors: string[] = [];
  const [offResult, priceResult, rateResult] = await Promise.all([
    readJson(http, off.toString()).catch(() => ({ ok: false as const, status: 0 })),
    readJson(http, prices.toString()).catch(() => ({ ok: false as const, status: 0 })),
    readJson(http, FRANKFURTER_USD_INR).catch(() => ({ ok: false as const, status: 0 })),
  ]);
  if (!offResult.ok) errors.push(`Open Food Facts HTTP ${offResult.status}`);
  if (!priceResult.ok) errors.push(`Open Prices HTTP ${priceResult.status}`);
  if (!rateResult.ok) errors.push(`Frankfurter HTTP ${rateResult.status}`);

  let mandi: ReferenceMandi[] = [];
  let mandiSkipped: string | undefined;
  const key = mandiApiKey?.trim();
  if (!key) {
    mandiSkipped = 'DATA_GOV_IN_API_KEY unset';
  } else {
    const mandiUrl = new URL(MANDI_RESOURCE);
    mandiUrl.searchParams.set('api-key', key);
    mandiUrl.searchParams.set('format', 'json');
    mandiUrl.searchParams.set('limit', '10');
    const mandiResult = await readJson(http, mandiUrl.toString()).catch(() => ({ ok: false as const, status: 0 }));
    if (!mandiResult.ok) errors.push(`data.gov.in HTTP ${mandiResult.status}`);
    else mandi = parseMandiRecords(mandiResult.body);
  }

  return {
    products: offResult.ok ? parseOffProducts(offResult.body) : [],
    prices: priceResult.ok ? parseOpenPrices(priceResult.body) : [],
    rate: rateResult.ok ? parseFrankfurterRate(rateResult.body) : null,
    mandi,
    errors,
    ...(mandiSkipped ? { mandiSkipped } : {}),
  };
}

export async function storePublicReference(
  db: ReferenceDb,
  orgId: string,
  page: ReferencePage,
  now = new Date(),
): Promise<{ products: number; prices: number; rate: number; mandi: number }> {
  const products = db.collection('reference_products');
  const prices = db.collection('reference_prices');
  const rates = db.collection('reference_fx');
  const mandi = db.collection('reference_mandi');
  for (const product of page.products) {
    await products.updateOne(
      { orgId, barcode: product.barcode },
      { $set: { ...product, orgId, syncedAt: now } },
      { upsert: true },
    );
  }
  for (const price of page.prices) {
    await prices.updateOne(
      { orgId, productCode: price.productCode, observedOn: price.observedOn },
      { $set: { ...price, orgId, syncedAt: now } },
      { upsert: true },
    );
  }
  if (page.rate) {
    await rates.updateOne(
      { orgId, pair: page.rate.pair, rateDate: page.rate.rateDate },
      { $set: { ...page.rate, orgId, syncedAt: now } },
      { upsert: true },
    );
  }
  for (const row of page.mandi) {
    await mandi.updateOne(
      { orgId, market: row.market, commodity: row.commodity, arrivalDate: row.arrivalDate },
      { $set: { ...row, orgId, syncedAt: now } },
      { upsert: true },
    );
  }
  return {
    products: page.products.length,
    prices: page.prices.length,
    rate: page.rate ? 1 : 0,
    mandi: page.mandi.length,
  };
}
