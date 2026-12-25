export const ADAPTER_DTO_VERSION = 1 as const;

export class AdapterValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = 'AdapterValidationError';
  }
}

export class AdapterSchemaError extends AdapterValidationError {
  constructor(message: string) {
    super(message);
    this.name = 'AdapterSchemaError';
  }
}

export type AdapterObjectType =
  | 'product' | 'stock' | 'order' | 'shipment' | 'return' | 'credit_memo';

export interface MoneyDto {
  amountMinor: number;
  currency: string;
}

export interface Lineage {
  providerId: string;
  workspaceId: string;
  schemaVersion: number;
  externalId: string;
  receivedAt: string;
  conversions: string[];
}

export type AdapterUnit = 'each' | 'dozen' | 'g' | 'kg' | 'ml' | 'l' | 'box' | 'case';

interface QuantityParts {
  quantity: number;
  unit: AdapterUnit;
  baseQuantity: number;
  baseUnit: string;
}

export interface ProductDto extends QuantityParts {
  objectType: 'product';
  externalId: string;
  sku?: string;
  name: string;
  price?: MoneyDto;
  updatedAt: string;
  lineage: Lineage;
}

export interface StockDto extends QuantityParts {
  objectType: 'stock';
  externalId: string;
  sku?: string;
  warehouseExternalId?: string;
  recordedAt: string;
  lineage: Lineage;
}

export interface OrderLineDto extends QuantityParts {
  externalId: string;
  productExternalId: string;
  sku?: string;
  lineValue?: MoneyDto;
}

export interface OrderDto {
  objectType: 'order';
  externalId: string;
  customerExternalId?: string;
  customerEmail?: string;
  lines: OrderLineDto[];
  total?: MoneyDto;
  placedAt: string;
  lineage: Lineage;
}

export type ShipmentStatus =
  | 'label_created' | 'shipped' | 'out_for_delivery' | 'attempted'
  | 'exception' | 'returned_to_sender' | 'delivered';

export interface ShipmentDto {
  objectType: 'shipment';
  externalId: string;
  orderExternalId: string;
  carrier: string;
  trackingNumber: string;
  status: ShipmentStatus;
  shippedAt: string;
  lineage: Lineage;
}

export interface ReturnDto extends QuantityParts {
  objectType: 'return';
  externalId: string;
  orderExternalId: string;
  productExternalId: string;
  reason: string;
  status: 'requested' | 'authorized' | 'rejected' | 'received';
  requestedAt: string;
  lineage: Lineage;
}

export interface CreditMemoDto {
  objectType: 'credit_memo';
  externalId: string;
  orderExternalId: string;
  amount: MoneyDto;
  kind: string;
  issuedAt: string;
  reference?: string;
  lineage: Lineage;
}

export type AdapterDto =
  | ProductDto | StockDto | OrderDto | ShipmentDto | ReturnDto | CreditMemoDto;

export interface DtoContext {
  providerId: string;
  workspaceId: string;
  receivedAt?: Date;
}

type Raw = Record<string, unknown>;

function record(value: unknown, field: string): Raw {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new AdapterValidationError(`${field} must be an object`);
  }
  return value as Raw;
}

function reqString(raw: Raw, field: string, max = 200): string {
  const value = raw[field];
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\u0000-\u001f]/.test(value)) {
    throw new AdapterValidationError(`${field} must be a short non-empty string`);
  }
  return value.trim();
}

function optString(raw: Raw, field: string, max = 200): string | undefined {
  const value = raw[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || value.length > max) {
    throw new AdapterValidationError(`${field} must be a string up to ${max} characters`);
  }
  return value.trim() || undefined;
}

function schemaVersion(raw: Raw): number {
  const value = raw.schemaVersion;
  if (value === undefined || value === null) return 1;
  if (value !== 1) throw new AdapterSchemaError(`Unsupported adapter DTO schema version: ${String(value)}`);
  return 1;
}

function lineage(ctx: DtoContext, externalId: string, conversions: string[]): Lineage {
  return {
    providerId: ctx.providerId,
    workspaceId: ctx.workspaceId,
    schemaVersion: 1,
    externalId,
    receivedAt: (ctx.receivedAt ?? new Date()).toISOString(),
    conversions,
  };
}

/** Base-unit factors. Canonical stock commands count `each`; weights/volumes keep their base unit. */
const UNIT_TO_BASE: Record<Exclude<AdapterUnit, 'box' | 'case'>, { baseUnit: string; factor: number }> = {
  each: { baseUnit: 'each', factor: 1 },
  dozen: { baseUnit: 'each', factor: 12 },
  g: { baseUnit: 'g', factor: 1 },
  kg: { baseUnit: 'g', factor: 1000 },
  ml: { baseUnit: 'ml', factor: 1 },
  l: { baseUnit: 'ml', factor: 1000 },
};

const BASE_TO_UNIT: Record<string, AdapterUnit> = {
  each: 'each',
  g: 'g',
  ml: 'ml',
};

export function baseUnitFor(unit: AdapterUnit): string {
  if (unit === 'box' || unit === 'case') return 'each';
  return UNIT_TO_BASE[unit].baseUnit;
}

export function convertQuantity(args: {
  quantity: number;
  from: AdapterUnit;
  to: AdapterUnit;
  packSize?: number;
}): number {
  const { quantity, from, to, packSize } = args;
  if (!Number.isFinite(quantity) || quantity < 0) {
    throw new AdapterValidationError('quantity must be a finite non-negative number');
  }
  const toBase = (value: number, unit: AdapterUnit): number => {
    if (unit === 'box' || unit === 'case') {
      if (!packSize || !Number.isSafeInteger(packSize) || packSize <= 0) {
        throw new AdapterValidationError('box/case quantities require a packSize conversion');
      }
      if (!Number.isSafeInteger(value)) throw new AdapterValidationError('box/case quantity must be a whole number');
      return value * packSize;
    }
    return value * UNIT_TO_BASE[unit].factor;
  };
  const fromBase = (value: number, unit: AdapterUnit): number => {
    if (unit === 'box' || unit === 'case') {
      if (!packSize || !Number.isSafeInteger(packSize) || packSize <= 0) {
        throw new AdapterValidationError('box/case quantities require a packSize conversion');
      }
      if (value % packSize !== 0) throw new AdapterValidationError('quantity does not divide evenly into packs');
      return value / packSize;
    }
    const factor = UNIT_TO_BASE[unit].factor;
    return value / factor;
  };
  if (baseUnitFor(from) !== baseUnitFor(to)) {
    throw new AdapterValidationError(`Cannot convert ${from} to ${to}`);
  }
  return fromBase(toBase(quantity, from), to);
}

function parseQuantity(raw: Raw, ctx: DtoContext, conversions: string[]): QuantityParts {
  const quantity = raw.quantity;
  if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity < 0) {
    throw new AdapterValidationError('quantity must be a finite non-negative number');
  }
  const unitValue = typeof raw.unit === 'string' ? raw.unit.toLowerCase() : '';
  const validUnits: AdapterUnit[] = ['each', 'dozen', 'g', 'kg', 'ml', 'l', 'box', 'case'];
  if (!validUnits.includes(unitValue as AdapterUnit)) {
    throw new AdapterValidationError('unit is not supported');
  }
  const unit = unitValue as AdapterUnit;
  const packSize = raw.packSize;
  if (packSize !== undefined && (!Number.isSafeInteger(packSize) || (packSize as number) <= 0)) {
    throw new AdapterValidationError('packSize must be a positive integer');
  }
  const baseQuantity = convertQuantity({
    quantity,
    from: unit,
    to: (BASE_TO_UNIT[baseUnitFor(unit)] ?? 'each') as AdapterUnit,
    packSize: packSize as number | undefined,
  });
  if (!Number.isFinite(baseQuantity) || baseQuantity < 0) {
    throw new AdapterValidationError('quantity conversion produced an invalid value');
  }
  if (unit !== baseUnitFor(unit)) conversions.push(`${quantity} ${unit} -> ${baseQuantity} ${baseUnitFor(unit)}`);
  return { quantity, unit, baseQuantity, baseUnit: baseUnitFor(unit) };
}

export function parseMoney(value: unknown, field: string): MoneyDto {
  const raw = record(value, field);
  const amountMinor = raw.amountMinor;
  if (!Number.isSafeInteger(amountMinor) || (amountMinor as number) < 0) {
    throw new AdapterValidationError(`${field}.amountMinor must be a non-negative integer`);
  }
  const currency = raw.currency;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    throw new AdapterValidationError(`${field}.currency must be an ISO 4217 code`);
  }
  return { amountMinor: amountMinor as number, currency };
}

/**
 * Convert minor units between currencies only with an explicit FX rate.
 * The rate and result are recorded by callers in DTO lineage conversions.
 */
export function convertMoney(
  money: MoneyDto,
  toCurrency: string,
  fxRate?: number,
): MoneyDto {
  if (!/^[A-Z]{3}$/.test(toCurrency)) throw new AdapterValidationError('target currency must be an ISO 4217 code');
  if (money.currency === toCurrency) return { ...money };
  if (!fxRate || !Number.isFinite(fxRate) || fxRate <= 0) {
    throw new AdapterValidationError(`FX rate required to convert ${money.currency} to ${toCurrency}`);
  }
  const amountMinor = Math.round(money.amountMinor * fxRate);
  if (!Number.isSafeInteger(amountMinor)) throw new AdapterValidationError('converted amount is out of range');
  return { amountMinor, currency: toCurrency };
}

function zonedTimePartsToUtc(
  parts: { year: number; month: number; day: number; hour: number; minute: number; second: number },
  timeZone: string,
): number {
  const guess = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  const asUtc = (date: Date) => {
    const seen: Record<string, number> = {};
    for (const part of formatter.formatToParts(date)) {
      if (part.type !== 'literal') seen[part.type] = Number(part.value);
    }
    return Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, seen.second);
  };
  let utc = guess;
  for (let i = 0; i < 2; i += 1) {
    const offset = asUtc(new Date(utc)) - utc;
    utc = guess - offset;
  }
  return utc;
}

/**
 * Normalize an ISO instant to UTC. Offset-bearing values convert directly;
 * naive local date-times require an explicit IANA `timeZone` so adapters can
 * never smuggle silently-shifted timestamps into canonical commands.
 */
export function normalizeInstant(value: unknown, field: string, timeZone?: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AdapterValidationError(`${field} must be an ISO date-time string`);
  }
  const text = value.trim();
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(text)) {
    const date = new Date(text);
    if (Number.isNaN(date.getTime())) throw new AdapterValidationError(`${field} is not a valid date-time`);
    return date.toISOString();
  }
  const naive = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (!naive) throw new AdapterValidationError(`${field} must include a UTC offset or an explicit timezone`);
  if (!timeZone) throw new AdapterValidationError(`${field} is timezone-naive; supply a timezone`);
  try {
    const ms = zonedTimePartsToUtc({
      year: Number(naive[1]), month: Number(naive[2]), day: Number(naive[3]),
      hour: Number(naive[4]), minute: Number(naive[5]), second: Number(naive[6] ?? '0'),
    }, timeZone);
    return new Date(ms).toISOString();
  } catch (error) {
    if (error instanceof AdapterValidationError) throw error;
    throw new AdapterValidationError(`${field} timezone is not recognized`);
  }
}

function parseLine(rawField: unknown, ctx: DtoContext, conversions: string[]): OrderLineDto {
  const raw = record(rawField, 'line');
  const quantity = parseQuantity(raw, ctx, conversions);
  return {
    externalId: reqString(raw, 'externalId'),
    productExternalId: reqString(raw, 'productExternalId'),
    ...(optString(raw, 'sku') ? { sku: optString(raw, 'sku') } : {}),
    ...quantity,
    ...(raw.lineValue !== undefined ? { lineValue: parseMoney(raw.lineValue, 'line.lineValue') } : {}),
  };
}

export function parseAdapterDto(objectType: AdapterObjectType, input: unknown, ctx: DtoContext): AdapterDto {
  const raw = record(input, 'dto');
  schemaVersion(raw);
  const conversions: string[] = [];
  const timeZone = optString(raw, 'timezone', 64);

  switch (objectType) {
    case 'product': {
      const externalId = reqString(raw, 'externalId');
      return {
        objectType, externalId,
        ...(optString(raw, 'sku') ? { sku: optString(raw, 'sku') } : {}),
        name: reqString(raw, 'name', 300),
        ...parseQuantity(raw, ctx, conversions),
        ...(raw.price !== undefined ? { price: parseMoney(raw.price, 'price') } : {}),
        updatedAt: normalizeInstant(raw.updatedAt ?? raw.recordedAt, 'updatedAt', timeZone),
        lineage: lineage(ctx, externalId, conversions),
      };
    }
    case 'stock': {
      const externalId = reqString(raw, 'externalId');
      return {
        objectType, externalId,
        ...(optString(raw, 'sku') ? { sku: optString(raw, 'sku') } : {}),
        ...(optString(raw, 'warehouseExternalId') ? { warehouseExternalId: optString(raw, 'warehouseExternalId') } : {}),
        ...parseQuantity(raw, ctx, conversions),
        recordedAt: normalizeInstant(raw.recordedAt ?? raw.updatedAt, 'recordedAt', timeZone),
        lineage: lineage(ctx, externalId, conversions),
      };
    }
    case 'order': {
      const externalId = reqString(raw, 'externalId');
      if (!Array.isArray(raw.lines) || raw.lines.length === 0 || raw.lines.length > 500) {
        throw new AdapterValidationError('order.lines must contain 1-500 lines');
      }
      const email = optString(raw, 'customerEmail', 254);
      if (email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new AdapterValidationError('customerEmail is invalid');
      }
      return {
        objectType, externalId,
        ...(optString(raw, 'customerExternalId') ? { customerExternalId: optString(raw, 'customerExternalId') } : {}),
        ...(email ? { customerEmail: email.toLowerCase() } : {}),
        lines: raw.lines.map((line) => parseLine(line, ctx, conversions)),
        ...(raw.total !== undefined ? { total: parseMoney(raw.total, 'total') } : {}),
        placedAt: normalizeInstant(raw.placedAt ?? raw.orderedAt, 'placedAt', timeZone),
        lineage: lineage(ctx, externalId, conversions),
      };
    }
    case 'shipment': {
      const externalId = reqString(raw, 'externalId');
      const status = raw.status;
      const valid: ShipmentStatus[] = [
        'label_created', 'shipped', 'out_for_delivery', 'attempted',
        'exception', 'returned_to_sender', 'delivered',
      ];
      if (!valid.includes(status as ShipmentStatus)) {
        throw new AdapterValidationError('shipment.status is not supported');
      }
      return {
        objectType, externalId,
        orderExternalId: reqString(raw, 'orderExternalId'),
        carrier: reqString(raw, 'carrier', 80),
        trackingNumber: reqString(raw, 'trackingNumber', 160),
        status: status as ShipmentStatus,
        shippedAt: normalizeInstant(raw.shippedAt, 'shippedAt', timeZone),
        lineage: lineage(ctx, externalId, conversions),
      };
    }
    case 'return': {
      const externalId = reqString(raw, 'externalId');
      const status = raw.status;
      if (!['requested', 'authorized', 'rejected', 'received'].includes(String(status))) {
        throw new AdapterValidationError('return.status is not supported');
      }
      return {
        objectType, externalId,
        orderExternalId: reqString(raw, 'orderExternalId'),
        productExternalId: reqString(raw, 'productExternalId'),
        ...parseQuantity(raw, ctx, conversions),
        reason: reqString(raw, 'reason', 500),
        status: status as ReturnDto['status'],
        requestedAt: normalizeInstant(raw.requestedAt, 'requestedAt', timeZone),
        lineage: lineage(ctx, externalId, conversions),
      };
    }
    case 'credit_memo': {
      const externalId = reqString(raw, 'externalId');
      return {
        objectType, externalId,
        orderExternalId: reqString(raw, 'orderExternalId'),
        amount: parseMoney(raw.amount, 'amount'),
        kind: reqString(raw, 'kind', 80),
        issuedAt: normalizeInstant(raw.issuedAt, 'issuedAt', timeZone),
        ...(optString(raw, 'reference', 200) ? { reference: optString(raw, 'reference', 200) } : {}),
        lineage: lineage(ctx, externalId, conversions),
      };
    }
  }
}
