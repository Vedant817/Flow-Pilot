import { StockConflict } from '@/lib/inventory/ledger';

export interface DropoffAddress {
  name: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  state?: string;
  postalCode?: string;
  country: string;
}

const PHONE = /^\+?[0-9][0-9\s-]{6,19}$/;
const IN_POSTAL = /^[1-9][0-9]{5}$/;

function text(value: unknown, field: string, max: number, required = true): string {
  if (typeof value !== 'string' || !value.trim()) {
    if (required) throw new StockConflict(`Delivery address ${field} is required`, 400);
    return '';
  }
  const trimmed = value.trim();
  if (trimmed.length > max) throw new StockConflict(`Delivery address ${field} is too long`, 400);
  return trimmed;
}

/**
 * Validate and normalize a private delivery address. Addresses are stored on
 * the shipment for operations only and are never exposed by public tracking.
 */
export function validateDropoffAddress(input: unknown): DropoffAddress {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new StockConflict('A validated delivery address is required', 400);
  }
  const raw = input as Record<string, unknown>;
  const country = text(raw.country ?? 'IN', 'country', 8).toUpperCase();
  const phone = text(raw.phone, 'phone', 24);
  if (!PHONE.test(phone)) throw new StockConflict('Delivery phone number is invalid', 400);
  const postalCode = raw.postalCode == null || raw.postalCode === ''
    ? undefined
    : text(raw.postalCode, 'postal code', 12);
  if (country === 'IN' && postalCode && !IN_POSTAL.test(postalCode)) {
    throw new StockConflict('Indian PIN code must be 6 digits', 400);
  }
  return {
    name: text(raw.name, 'recipient name', 120),
    phone: phone.replace(/[^\d+]/g, ''),
    line1: text(raw.line1, 'address line 1', 200),
    line2: text(raw.line2, 'address line 2', 200, false) || undefined,
    city: text(raw.city, 'city', 80),
    state: text(raw.state, 'state', 80, false) || undefined,
    postalCode,
    country,
  };
}

export interface ParcelMetadata {
  weightKg?: number;
  unitCount?: number;
  lengthCm?: number;
  widthCm?: number;
  heightCm?: number;
}

export function validateParcel(input: unknown): ParcelMetadata {
  if (input == null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new StockConflict('Parcel metadata must be an object', 400);
  }
  const raw = input as Record<string, unknown>;
  const number = (value: unknown, field: string, max: number) => {
    if (value == null) return undefined;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed > max) {
      throw new StockConflict(`Parcel ${field} is invalid`, 400);
    }
    return parsed;
  };
  const unitCount = raw.unitCount == null ? undefined : Number(raw.unitCount);
  if (unitCount !== undefined && (!Number.isSafeInteger(unitCount) || unitCount < 1 || unitCount > 10_000)) {
    throw new StockConflict('Parcel unit count is invalid', 400);
  }
  return {
    weightKg: number(raw.weightKg, 'weight', 1000),
    unitCount,
    lengthCm: number(raw.lengthCm, 'length', 1000),
    widthCm: number(raw.widthCm, 'width', 1000),
    heightCm: number(raw.heightCm, 'height', 1000),
  };
}
