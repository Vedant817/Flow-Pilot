import { routeLexicalIntent } from '../lib/ai/intent';

test.each([
  ['What needs attention today?', 'attention'],
  ['Which products are trending?', 'top_products'],
  ['What needs restocking?', 'low_stock'],
  ['Is demand growing or shrinking?', 'revenue_trend'],
  ['Explain our deadstock risk', 'low_stock'],
  ['Show the public catalog', 'reference_catalog'],
  ['Am I eligible for the monsoon scheme?', 'scheme_lookup'],
])('routes %s without embeddings', (query, intent) => {
  expect(routeLexicalIntent(query)).toBe(intent);
});

test('an unmatched question stays on the embedding router', () => {
  expect(routeLexicalIntent('tell me a joke about warehouses')).toBeNull();
});
