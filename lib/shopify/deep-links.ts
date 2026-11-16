/** Shopify Admin deep links (spec §7.4). No first-party absolute API URLs. */
export function buildAdminProductUrl(
  shopDomain: string,
  shopifyProductId: string
): string {
  const store = shopDomain.replace(/\.myshopify\.com$/i, '').trim();
  return `https://admin.shopify.com/store/${encodeURIComponent(store)}/products/${encodeURIComponent(shopifyProductId)}`;
}
