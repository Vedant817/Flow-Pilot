import { NextRequest, NextResponse } from 'next/server';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';
import {
  actOnException,
  ExceptionAccessError,
  listExceptions,
  queuesForRole,
  type ExceptionsDb,
} from '@/lib/exceptions/queue';
import { boundedString, readJsonObject, RequestValidationError } from '@/lib/validation/request';
import type { ExceptionQueue } from '@/models/Exception';

const QUEUES: ExceptionQueue[] = ['warehouse', 'inventory', 'finance', 'admin'];

export async function GET(request: NextRequest) {
  try {
    const auth = await requireCapability('tenant.exceptions.read');
    const requested = request.nextUrl.searchParams.get('queue');
    const queue = requested && (QUEUES as string[]).includes(requested)
      ? (requested as ExceptionQueue)
      : undefined;
    const conn = await dbConnect();
    const result = await listExceptions(conn.connection.db! as unknown as ExceptionsDb, auth.orgId, auth.role, { queue });
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof ExceptionAccessError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('GET /api/exceptions failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Exceptions unavailable' }, { status: 503 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireCapability('tenant.exceptions.write');
    const body = await readJsonObject(request, { maxBytes: 8_192 });
    const dedupeKey = boundedString(body.dedupeKey, 'dedupeKey', { required: true, max: 300 });
    const action = body.action;
    if (action !== 'acknowledge' && action !== 'resolve' && action !== 'dismiss') {
      return NextResponse.json({ error: 'action must be acknowledge, resolve or dismiss' }, { status: 400 });
    }
    const note = body.note == null ? undefined : boundedString(body.note, 'note', { max: 500 });
    const conn = await dbConnect();
    const result = await actOnException(
      conn.connection.db! as unknown as ExceptionsDb,
      auth.orgId,
      { userId: auth.userId, role: auth.role },
      { dedupeKey, action, note },
    );
    if (queuesForRole(auth.role).length === 0) {
      return NextResponse.json({ error: 'No exception queue is available for this role' }, { status: 403 });
    }
    return NextResponse.json(result, { headers: { 'Cache-Control': 'private, no-store' } });
  } catch (error) {
    if (error instanceof AuthorizationError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof ExceptionAccessError) return NextResponse.json({ error: error.message }, { status: error.status });
    if (error instanceof RequestValidationError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('POST /api/exceptions failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Exception update failed' }, { status: 503 });
  }
}
