import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import { inspectSource, type ErasureDb } from '@/lib/ai/erasure';
import type { MemoryKind } from '@/lib/ai/memory';

const KINDS: MemoryKind[] = ['knowledge', 'order', 'inventory', 'feedback', 'error'];

/**
 * Inspect one memory source (admins only). Erased sources answer 410 Gone
 * with the tombstone time; live sources return chunk metadata, never
 * embeddings.
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ kind: string; refId: string }> },
) {
  try {
    const auth = await requireCapability('admin.operate');
    const { kind, refId } = await params;
    if (!(KINDS as string[]).includes(kind) || !refId || refId.length > 300) {
      return NextResponse.json({ error: 'Invalid source kind or reference' }, { status: 400 });
    }
    const conn = await dbConnect();
    const result = await inspectSource(
      conn.connection.db! as unknown as ErasureDb,
      auth.orgId,
      kind as MemoryKind,
      refId,
    );
    if (result.erasedAt) {
      return NextResponse.json(
        { erased: true, erasedAt: result.erasedAt },
        { status: 410, headers: { 'Cache-Control': 'private, no-store' } },
      );
    }
    return NextResponse.json(
      { erased: false, chunks: result.chunks },
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  } catch (error) {
    if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('GET AI source inspection failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Source inspection unavailable' }, { status: 503 });
  }
}
