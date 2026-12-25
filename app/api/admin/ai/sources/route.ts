import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import {
  eraseSource,
  expireLegacyPrivateMemory,
  listSourceControls,
  type ErasureDb,
} from '@/lib/ai/erasure';
import type { MemoryKind } from '@/lib/ai/memory';
import { boundedString, readJsonObject, RequestValidationError } from '@/lib/validation/request';

const KINDS: MemoryKind[] = ['knowledge', 'order', 'inventory', 'feedback', 'error'];

export async function GET(_req: NextRequest) {
  void _req;
  try {
    const auth = await requireCapability('admin.operate');
    const conn = await dbConnect();
    const db = conn.connection.db! as unknown as ErasureDb;
    const [controls, legacyPrivate] = await Promise.all([
      listSourceControls(db, auth.orgId),
      db.collection('semantic_memory').countDocuments({
        orgId: auth.orgId,
        expiresAt: { $exists: false },
      }),
    ]);
    return NextResponse.json(
      {
        controls: controls.map((c) => ({
          kind: c.kind,
          refId: c.refId,
          version: c.version ?? 0,
          erasedAt: c.erasedAt ?? null,
          erasedBy: c.erasedBy ?? null,
          updatedAt: c.updatedAt ?? null,
        })),
        legacyPrivateWithoutExpiry: legacyPrivate,
      },
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  } catch (error) {
    if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('GET /api/admin/ai/sources failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Source list unavailable' }, { status: 503 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const auth = await requireCapability('admin.operate');
    const body = await readJsonObject(req, { maxBytes: 8_192 });
    const conn = await dbConnect();
    const db = conn.connection.db! as unknown as ErasureDb;

    if (body.action === 'expireLegacy') {
      const result = await expireLegacyPrivateMemory(db, auth.orgId);
      return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
    }
    if (body.action !== 'erase') {
      return NextResponse.json({ error: 'action must be erase or expireLegacy' }, { status: 400 });
    }
    const kind = boundedString(body.kind, 'kind', { required: true, max: 32 }) as MemoryKind;
    if (!KINDS.includes(kind)) {
      return NextResponse.json({ error: 'kind must be one of knowledge, order, inventory, feedback, error' }, { status: 400 });
    }
    const refId = boundedString(body.refId, 'refId', { required: true, max: 300 });
    const result = await eraseSource(db, {
      orgId: auth.orgId,
      kind,
      refId,
      actorUserId: auth.userId,
    });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof RequestValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('POST /api/admin/ai/sources failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Erasure failed' }, { status: 503 });
  }
}
