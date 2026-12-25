import { createHash } from 'node:crypto';
import { executeStockCommand, type StockCommand } from '@/lib/inventory/commands';
import { createShipment, requestReturn, type OperationActor } from '@/lib/orders/operations';
import dbConnect from '@/lib/mongodb';
import { Inventory } from '@/models/Inventory';
import { AdapterValidationError, type StockDto, type ShipmentDto, type ReturnDto } from './dto';
import { resolveMapping, upsertMapping, type AdapterMappingDb } from './mappings';

export interface CanonicalAdapterHandlers {
  getOnHandQuantity(orgId: string, productId: string): Promise<number>;
  executeStockCommand(command: StockCommand): Promise<unknown>;
  createShipment(actor: OperationActor, orderId: string, input: {
    lines: Array<{ productId: string; quantity: number }>;
    carrier: string;
    trackingNumber: string;
    key: string;
  }): Promise<unknown>;
  requestReturn(actor: OperationActor, orderId: string, input: {
    lines: Array<{ productId: string; quantity: number }>;
    reason: string;
    key: string;
  }): Promise<unknown>;
}

function adapterActor(providerId: string, orgId: string): OperationActor {
  return { orgId, userId: `adapter:${providerId}`, role: 'admin' };
}

function deterministicKey(prefix: string, ...parts: string[]): string {
  const digest = createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 32);
  return `${prefix}:${digest}`.slice(0, 128);
}

/** Default handlers wired to the canonical commands — never direct table writes. */
export function createCanonicalAdapterHandlers(): CanonicalAdapterHandlers {
  return {
    async getOnHandQuantity(orgId, productId) {
      await dbConnect();
      const item = await Inventory.findOne({ _id: productId, orgId }).lean() as { quantity?: unknown } | null;
      if (!item || !Number.isSafeInteger(item.quantity)) {
        throw new AdapterValidationError('Mapped inventory item not found for adapter stock import');
      }
      return item.quantity as number;
    },
    executeStockCommand: (command) => executeStockCommand(command),
    createShipment: (actor, orderId, input) => createShipment(actor, orderId, input),
    requestReturn: (actor, orderId, input) => requestReturn(actor, orderId, input),
  };
}

/**
 * Apply a provider stock observation through the canonical adjustment
 * command. The delta is computed from the current on-hand balance; equal
 * observations are a no-op. Non-`each` base units are rejected because the
 * canonical ledger counts discrete units.
 */
export async function applyStockDto(
  db: AdapterMappingDb,
  handlers: CanonicalAdapterHandlers,
  args: { orgId: string; providerId: string; dto: StockDto; sequence?: number },
): Promise<{ applied: boolean; delta: number }> {
  const { dto } = args;
  if (dto.baseUnit !== 'each' || !Number.isSafeInteger(dto.baseQuantity)) {
    throw new AdapterValidationError('Adapter stock quantities must convert to whole each units');
  }
  const mapping = await resolveMapping(db, {
    orgId: args.orgId,
    providerId: args.providerId,
    objectType: 'product',
    externalId: dto.externalId,
  });
  if (!mapping?.localId) {
    throw new AdapterValidationError('No inventory mapping exists for this adapter product');
  }
  const current = await handlers.getOnHandQuantity(args.orgId, mapping.localId);
  const delta = dto.baseQuantity - current;
  if (delta === 0) return { applied: false, delta: 0 };
  await handlers.executeStockCommand({
    orgId: args.orgId,
    actorId: `adapter:${args.providerId}`,
    productId: mapping.localId,
    kind: 'adjustment',
    units: delta,
    reason: `Adapter stock observation ${dto.externalId}`,
    eventKey: deterministicKey('adapter-stock', args.providerId, dto.externalId, String(args.sequence ?? dto.recordedAt)),
  });
  return { applied: true, delta };
}

export async function applyShipmentDto(
  db: AdapterMappingDb,
  handlers: CanonicalAdapterHandlers,
  args: { orgId: string; providerId: string; dto: ShipmentDto; lines: Array<{ productExternalId: string; quantity: number }> },
): Promise<unknown> {
  const orderMapping = await resolveMapping(db, {
    orgId: args.orgId,
    providerId: args.providerId,
    objectType: 'order',
    externalId: args.dto.orderExternalId,
  });
  if (!orderMapping?.localId) {
    throw new AdapterValidationError('No local order mapping exists for this adapter shipment');
  }
  const lines: Array<{ productId: string; quantity: number }> = [];
  for (const line of args.lines) {
    const productMapping = await resolveMapping(db, {
      orgId: args.orgId,
      providerId: args.providerId,
      objectType: 'product',
      externalId: line.productExternalId,
    });
    if (!productMapping?.localId) {
      throw new AdapterValidationError('No inventory mapping exists for an adapter shipment line');
    }
    lines.push({ productId: productMapping.localId, quantity: line.quantity });
  }
  const result = await handlers.createShipment(adapterActor(args.providerId, args.orgId), orderMapping.localId, {
    lines,
    carrier: args.dto.carrier,
    trackingNumber: args.dto.trackingNumber,
    key: deterministicKey('adapter-ship', args.providerId, args.dto.externalId),
  });
  await upsertMapping(db, {
    orgId: args.orgId,
    providerId: args.providerId,
    objectType: 'shipment',
    externalId: args.dto.externalId,
    localOrderId: orderMapping.localId,
  });
  return result;
}

export async function applyReturnDto(
  db: AdapterMappingDb,
  handlers: CanonicalAdapterHandlers,
  args: { orgId: string; providerId: string; dto: ReturnDto },
): Promise<unknown> {
  const { dto } = args;
  if (dto.baseUnit !== 'each' || !Number.isSafeInteger(dto.baseQuantity)) {
    throw new AdapterValidationError('Adapter return quantities must convert to whole each units');
  }
  const orderMapping = await resolveMapping(db, {
    orgId: args.orgId,
    providerId: args.providerId,
    objectType: 'order',
    externalId: dto.orderExternalId,
  });
  const productMapping = await resolveMapping(db, {
    orgId: args.orgId,
    providerId: args.providerId,
    objectType: 'product',
    externalId: dto.productExternalId,
  });
  if (!orderMapping?.localId || !productMapping?.localId) {
    throw new AdapterValidationError('Order/product mappings are required for an adapter return');
  }
  return handlers.requestReturn(adapterActor(args.providerId, args.orgId), orderMapping.localId, {
    lines: [{ productId: productMapping.localId, quantity: dto.baseQuantity }],
    reason: dto.reason,
    key: deterministicKey('adapter-return', args.providerId, dto.externalId),
  });
}
