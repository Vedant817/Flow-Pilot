import mongoose from 'mongoose';
import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { StockConflict } from '@/lib/inventory/ledger';
import { archiveSku } from '@/lib/orders/operations';
import { resolveIdempotencyKey, IdempotencyError } from '@/lib/orders/idempotency';
import { readJsonObject, RequestValidationError } from '@/lib/validation/request';

export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const auth = await requireCapability('tenant.inventory.write');
    const { id } = await params;
    if (!mongoose.isValidObjectId(id)) throw new StockConflict('Invalid product ID', 400);
    const body = await readJsonObject(request, { maxBytes: 4_096 });
    const key = resolveIdempotencyKey(request.headers.get('idempotency-key'), body.idempotencyKey);
    const result = await archiveSku(
      { orgId: auth.orgId, userId: auth.userId, role: auth.role },
      id,
      { reason: String(body.reason ?? ''), key },
    );
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof AuthorizationError || error instanceof StockConflict || error instanceof IdempotencyError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof RequestValidationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
    console.error('SKU archive failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'SKU archive unavailable' }, { status: 503 });
  }
}
