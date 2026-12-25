import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { verifyRetrievalIndexes } from '@/lib/ai/memory';

/** Provisioning status for hybrid retrieval indexes (admins only). */
export async function GET(_req: NextRequest) {
  void _req;
  try {
    await requireCapability('admin.operate');
    const indexes = await verifyRetrievalIndexes();
    return NextResponse.json(indexes, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('GET /api/admin/ai/index failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Index status unavailable' }, { status: 503 });
  }
}
