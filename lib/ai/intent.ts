export type CopilotIntent =
  | 'orders_overview'
  | 'revenue_trend'
  | 'top_products'
  | 'low_stock'
  | 'customer_lookup'
  | 'inventory_value'
  | 'dealer_network'
  | 'scheme_lookup'
  | 'attention'
  | 'reference_catalog'
  | 'general';

const PATTERNS: Array<[Exclude<CopilotIntent, 'general'>, RegExp]> = [
  ['attention', /\b(needs attention|morning brief|exception queue|what should we do today)\b/i],
  ['reference_catalog', /\b(open food facts|public catalog|barcode lookup|mandi price|shelf price)\b/i],
  ['scheme_lookup', /\b(scheme eligibility|eligible for|coupon code|promotion code|my coupon)\b/i],
  ['low_stock', /\b(restock(?:ing)?|low stock|stockouts?|running out|running low|reorders?|deadstock)\b/i],
  ['top_products', /\b(trending|best[- ]selling|top products|fastest moving)\b/i],
  ['revenue_trend', /\b(demand growing|demand shrinking|sales trend|revenue this|week over week)\b/i],
  ['dealer_network', /\b(dealer network|territor(?:y|ies)|overdue accounts|credit exposure)\b/i],
  ['orders_overview', /\b(how many orders|order status|orders today|orders this week)\b/i],
  ['inventory_value', /\b(inventory value|stock worth|capital tied)\b/i],
];

/** First matching phrase wins. A miss returns null so the embedding router can run. */
export function routeLexicalIntent(query: string): CopilotIntent | null {
  for (const [intent, pattern] of PATTERNS) {
    if (pattern.test(query)) return intent;
  }
  return null;
}
