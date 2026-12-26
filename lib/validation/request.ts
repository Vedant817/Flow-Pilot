import type { NextRequest } from 'next/server';
import type { Document } from 'mongodb';

export class RequestValidationError extends Error {
  constructor(message: string, public readonly status: 400 | 413) {
    super(message);
    this.name = 'RequestValidationError';
  }
}

export type JsonObject = Document;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse a JSON request body with a hard size bound. Oversized payloads fail
 * with 413 before parsing; non-object bodies (arrays, scalars) fail with 400.
 * Malformed inputs must never become writes.
 */
export async function readJsonObject(
  request: NextRequest,
  options?: { maxBytes?: number },
): Promise<JsonObject> {
  const maxBytes = options?.maxBytes ?? 65_536;
  const declared = Number(request.headers?.get?.('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new RequestValidationError('Request body is too large', 413);
  }
  let parsed: unknown;
  if (typeof request.arrayBuffer === 'function') {
    // Enforce the bound on actual bytes, not only the declared header.
    const buffer = await request.arrayBuffer().catch(() => null);
    if (buffer === null) {
      throw new RequestValidationError('Request body must be valid JSON', 400);
    }
    if (buffer.byteLength > maxBytes) {
      throw new RequestValidationError('Request body is too large', 413);
    }
    try {
      parsed = JSON.parse(new TextDecoder().decode(buffer));
    } catch {
      throw new RequestValidationError('Request body must be valid JSON', 400);
    }
  } else {
    try {
      parsed = await request.json();
    } catch {
      throw new RequestValidationError('Request body must be valid JSON', 400);
    }
  }
  if (!isPlainObject(parsed)) {
    throw new RequestValidationError('Request body must be a JSON object', 400);
  }
  return parsed;
}

/**
 * Optional-body variant for cron/service endpoints that legitimately receive
 * empty bodies: malformed/empty bodies fall back to {}, but the size bound
 * still fails closed with 413.
 */
export async function readOptionalJsonObject(
  request: NextRequest,
  options?: { maxBytes?: number },
): Promise<JsonObject> {
  try {
    return await readJsonObject(request, options);
  } catch (error) {
    if (error instanceof RequestValidationError && error.status === 413) throw error;
    return {};
  }
}

export function boundedString(
  value: unknown,
  field: string,
  options?: { min?: number; max?: number; required?: boolean },
): string {
  const required = options?.required ?? false;
  if (typeof value !== 'string') {
    if (required) throw new RequestValidationError(`${field} must be a string`, 400);
    if (value == null) return '';
    throw new RequestValidationError(`${field} must be a string`, 400);
  }
  const trimmed = value.trim();
  if (required && trimmed.length === 0) {
    throw new RequestValidationError(`${field} is required`, 400);
  }
  const max = options?.max ?? 1000;
  if (trimmed.length > max) {
    throw new RequestValidationError(`${field} exceeds ${max} characters`, 400);
  }
  const min = options?.min ?? 0;
  if (trimmed.length < min) {
    throw new RequestValidationError(`${field} must be at least ${min} characters`, 400);
  }
  return trimmed;
}

export function boundedNumber(
  value: unknown,
  field: string,
  options?: { min?: number; max?: number; required?: boolean },
): number {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (value == null || value === '' || !Number.isFinite(numeric)) {
    if (options?.required) throw new RequestValidationError(`${field} must be a number`, 400);
    return 0;
  }
  if (options?.min != null && numeric < options.min) {
    throw new RequestValidationError(`${field} must be at least ${options.min}`, 400);
  }
  if (options?.max != null && numeric > options.max) {
    throw new RequestValidationError(`${field} exceeds ${options.max}`, 400);
  }
  return numeric;
}
