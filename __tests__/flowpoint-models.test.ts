/** @jest-environment node */
// The root manual mock for the mongodb driver is for route tests; these model
// tests need the real driver so Mongoose can build schemas and indexes.
jest.unmock('mongodb');
import { ShopConnection } from '../models/ShopConnection';
import { FlowInventory } from '../models/FlowInventory';
import { FlowOrder } from '../models/FlowOrder';
import { ActionEvent } from '../models/ActionEvent';
import { OrgBilling } from '../models/OrgBilling';
import { SyncCursor } from '../models/SyncCursor';
import { WebhookReceipt } from '../models/WebhookReceipt';

describe('Flow Point Phase 0 models', () => {
  test('every tenant model requires orgId', () => {
    const invalid = [
      new ShopConnection({}),
      new FlowInventory({}),
      new FlowOrder({}),
      new ActionEvent({}),
      new OrgBilling({}),
      new SyncCursor({}),
    ];
    for (const doc of invalid) {
      expect(doc.validateSync()?.errors.orgId).toBeDefined();
    }
  });

  test('Flow Point collections do not overwrite the existing distributor models', () => {
    expect(FlowInventory.collection.name).toBe('flowpoint_inventory');
    expect(FlowOrder.collection.name).toBe('flowpoint_orders');
    expect(ShopConnection.collection.name).toBe('shop_connections');
    expect(ActionEvent.collection.name).toBe('action_events');
  });

  test('inventory indexes are tenant-scoped and unique per variant', () => {
    const indexes = FlowInventory.schema.indexes();
    expect(indexes).toContainEqual([
      { orgId: 1, shopifyVariantId: 1 },
      expect.objectContaining({ unique: true }),
    ]);
    expect(indexes).toContainEqual([{ orgId: 1, lane: 1, rankScore: -1 }, expect.any(Object)]);
    expect(indexes).toContainEqual([{ orgId: 1, costSource: 1 }, expect.any(Object)]);
  });

  test('inventory never defaults cost to the selling price', () => {
    const doc = new FlowInventory({
      orgId: 'org_a',
      shopDomain: 'acme.myshopify.com',
      shopifyProductId: 'p1',
      shopifyVariantId: 'v1',
      title: 'Tee',
      priceInr: 999,
    });
    expect(doc.validateSync()).toBeUndefined();
    expect(doc.costSource).toBe('missing');
    expect(doc.unitCostInr).toBeUndefined();
    expect(doc.inrAtRisk).toBeNull();
  });

  test('the forbidden "done" action kind is rejected', () => {
    const doc = new ActionEvent({
      orgId: 'org_a',
      kind: 'done',
      actorUserId: 'user-a',
      inrActedOn: 0,
    });
    expect(doc.validateSync()?.errors.kind).toBeDefined();
  });

  test('Shopify orders carry no customer PII fields', () => {
    const doc = new FlowOrder({
      orgId: 'org_a',
      shopDomain: 'acme.myshopify.com',
      shopifyOrderId: '1001',
      processedAt: new Date(),
      lineItems: [{ shopifyVariantId: 'v1', quantity: 2, priceInr: 999 }],
    });
    expect(doc.validateSync()).toBeUndefined();
    expect(Object.keys(doc.toObject())).not.toEqual(
      expect.arrayContaining(['email', 'phone', 'customerName'])
    );
  });

  test('webhook receipts deduplicate by shop and webhook id', () => {
    expect(WebhookReceipt.schema.indexes()).toContainEqual([
      { shopDomain: 1, webhookId: 1 },
      expect.objectContaining({ unique: true }),
    ]);
    expect(SyncCursor.schema.indexes()).toContainEqual([
      { orgId: 1, shopDomain: 1, resource: 1 },
      expect.objectContaining({ unique: true }),
    ]);
  });
});
