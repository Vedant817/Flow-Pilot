import { SHOPIFY_API_VERSION } from '@/lib/shopify/config';
import type { ShopifyHttp } from '@/lib/shopify/oauth';

export class ShopifyGraphQLError extends Error {
  constructor(message: string, public readonly status?: number) {
    super(message);
    this.name = 'ShopifyGraphQLError';
  }
}

export interface ShopifyVariant {
  id: string;
  title: string;
  sku?: string;
  priceInr: number;
  quantityOnHand: number;
  inventoryItemId?: string;
  unitCostInr?: number;
}

export interface ShopifyProduct {
  id: string;
  title: string;
  status?: string;
  variants: ShopifyVariant[];
}

export interface ShopifyOrderLine {
  shopifyVariantId: string;
  sku?: string;
  quantity: number;
  priceInr: number;
}

export interface ShopifyOrder {
  id: string;
  orderNumber?: string;
  processedAt: Date;
  financialStatus?: string;
  cancelledAt?: Date;
  lineItems: ShopifyOrderLine[];
}

interface PageInfo {
  hasNextPage?: boolean;
  endCursor?: string | null;
}

function errorMessage(status: number): string {
  if (status === 401 || status === 403) return 'Shopify authentication failed';
  if (status === 429) return 'Shopify rate limit reached';
  if (status >= 500) return 'Shopify server error';
  return `Shopify request failed (${status})`;
}

export async function shopifyGraphql<T>(
  http: ShopifyHttp,
  shopDomain: string,
  accessToken: string,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  const response = await http(
    `https://${shopDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-shopify-access-token': accessToken,
      },
      body: JSON.stringify({ query, variables }),
    },
  );
  if (!response.ok) throw new ShopifyGraphQLError(errorMessage(response.status), response.status);
  const payload = (await response.json()) as { data?: T; errors?: Array<{ message?: string }> };
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    throw new ShopifyGraphQLError(payload.errors[0]?.message?.slice(0, 200) || 'Shopify GraphQL error');
  }
  if (!payload.data) throw new ShopifyGraphQLError('Shopify GraphQL returned no data');
  return payload.data;
}

export function stripShopifyGid(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = value.match(/\/(\d+)$/);
  return match ? match[1] : value;
}

function money(value: string | number | null | undefined): number {
  const parsed = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

interface VariantNode {
  id: string;
  title?: string;
  sku?: string | null;
  price?: string;
  inventoryQuantity?: number;
  inventoryItem?: { id?: string; unitCost?: string | number | null } | null;
}

interface ProductNode {
  id: string;
  title: string;
  status?: string;
  variants?: { edges?: Array<{ node: VariantNode }> };
}

function toProduct(node: ProductNode): ShopifyProduct {
  return {
    id: stripShopifyGid(node.id) ?? node.id,
    title: node.title,
    status: node.status,
    variants: (node.variants?.edges ?? []).map(({ node: variant }) => ({
      id: stripShopifyGid(variant.id) ?? variant.id,
      title: variant.title ?? '',
      sku: variant.sku ?? undefined,
      priceInr: money(variant.price),
      quantityOnHand: Number.isFinite(variant.inventoryQuantity) ? Number(variant.inventoryQuantity) : 0,
      inventoryItemId: stripShopifyGid(variant.inventoryItem?.id ?? undefined) ?? undefined,
      unitCostInr: variant.inventoryItem?.unitCost == null
        ? undefined
        : money(variant.inventoryItem.unitCost),
    })),
  };
}

const PRODUCT_FIELDS = `
  id title status
  variants(first: 100) {
    edges { node { id title sku price inventoryQuantity inventoryItem { id unitCost } } }
  }`;

export async function fetchAllProducts(
  http: ShopifyHttp,
  shopDomain: string,
  accessToken: string,
  maxPages = 50,
): Promise<ShopifyProduct[]> {
  const products: ShopifyProduct[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const data: { products: { edges: Array<{ node: ProductNode }>; pageInfo?: PageInfo } } =
      await shopifyGraphql(
        http, shopDomain, accessToken,
        `query($cursor: String) { products(first: 50, after: $cursor) { edges { node { ${PRODUCT_FIELDS} } } pageInfo { hasNextPage endCursor } } }`,
        { cursor },
      );
    products.push(...data.products.edges.map((edge) => toProduct(edge.node)));
    const pageInfo = data.products.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    cursor = pageInfo.endCursor;
  }
  return products;
}

export async function fetchProductById(
  http: ShopifyHttp,
  shopDomain: string,
  accessToken: string,
  productId: string,
): Promise<ShopifyProduct | null> {
  const numeric = stripShopifyGid(productId) ?? productId;
  const gid = productId.startsWith('gid://') ? productId : `gid://shopify/Product/${numeric}`;
  const data = await shopifyGraphql<{ product: ProductNode | null }>(
    http, shopDomain, accessToken,
    `query($id: ID!) { product(id: $id) { ${PRODUCT_FIELDS} } }`,
    { id: gid },
  );
  return data.product ? toProduct(data.product) : null;
}

interface LineNode {
  sku?: string | null;
  quantity?: number;
  currentQuantity?: number;
  originalUnitPriceSet?: { shopMoney?: { amount?: string } } | null;
  variant?: { id?: string } | null;
}

interface OrderNode {
  id: string;
  name?: string;
  createdAt?: string;
  processedAt?: string | null;
  cancelledAt?: string | null;
  financialStatus?: string | null;
  lineItems?: { edges?: Array<{ node: LineNode }> };
}

function toOrder(node: OrderNode): ShopifyOrder {
  const processed = node.processedAt ?? node.createdAt;
  return {
    id: stripShopifyGid(node.id) ?? node.id,
    orderNumber: node.name,
    processedAt: processed ? new Date(processed) : new Date(),
    financialStatus: node.financialStatus ?? undefined,
    cancelledAt: node.cancelledAt ? new Date(node.cancelledAt) : undefined,
    lineItems: (node.lineItems?.edges ?? []).flatMap(({ node: line }) => {
      const variantId = stripShopifyGid(line.variant?.id ?? undefined);
      if (!variantId) return [];
      // Currently retained quantity drives velocity; ordered quantity overstates
      // demand after line edits/refunds.
      const quantity = Number.isFinite(line.currentQuantity)
        ? Number(line.currentQuantity)
        : Number(line.quantity ?? 0);
      return [{
        shopifyVariantId: variantId,
        sku: line.sku ?? undefined,
        quantity: Math.max(0, quantity),
        priceInr: money(line.originalUnitPriceSet?.shopMoney?.amount),
      }];
    }),
  };
}

const ORDER_FIELDS = `
  id name createdAt processedAt cancelledAt financialStatus
  lineItems(first: 100) {
    edges { node { sku quantity currentQuantity originalUnitPriceSet { shopMoney { amount } } variant { id } } }
  }`;

export async function fetchAllOrders(
  http: ShopifyHttp,
  shopDomain: string,
  accessToken: string,
  sinceIso: string,
  maxPages = 100,
): Promise<ShopifyOrder[]> {
  const orders: ShopifyOrder[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < maxPages; page++) {
    const data: { orders: { edges: Array<{ node: OrderNode }>; pageInfo?: PageInfo } } =
      await shopifyGraphql(
        http, shopDomain, accessToken,
        `query($cursor: String, $query: String!) { orders(first: 50, after: $cursor, query: $query, sortKey: CREATED_AT) { edges { node { ${ORDER_FIELDS} } } pageInfo { hasNextPage endCursor } } }`,
        { cursor, query: `created_at:>=${sinceIso}` },
      );
    orders.push(...data.orders.edges.map((edge) => toOrder(edge.node)));
    const pageInfo = data.orders.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) break;
    cursor = pageInfo.endCursor;
  }
  return orders;
}

export async function fetchOrderById(
  http: ShopifyHttp,
  shopDomain: string,
  accessToken: string,
  orderId: string,
): Promise<ShopifyOrder | null> {
  const numeric = stripShopifyGid(orderId) ?? orderId;
  const gid = orderId.startsWith('gid://') ? orderId : `gid://shopify/Order/${numeric}`;
  const data = await shopifyGraphql<{ order: OrderNode | null }>(
    http, shopDomain, accessToken,
    `query($id: ID!) { order(id: $id) { ${ORDER_FIELDS} } }`,
    { id: gid },
  );
  return data.order ? toOrder(data.order) : null;
}
