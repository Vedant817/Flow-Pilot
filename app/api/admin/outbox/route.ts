import { NextRequest, NextResponse } from 'next/server';
import { readOptionalJsonObject } from '@/lib/validation/request';
import { ObjectId } from 'mongodb';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import dbConnect from '@/lib/mongodb';

export const runtime = 'nodejs';

export async function GET(request: NextRequest) {
  try {
    const auth = await requireCapability('service.outbox', request);
    const conn = await dbConnect();
    const col = conn.connection.db!.collection('outbox_events');

    const [statusRows, oldestPending, failed, total] = await Promise.all([
      col.aggregate([
        { $match: { orgId: auth.orgId } },
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]).toArray(),
      col.findOne(
        { orgId: auth.orgId, status: { $in: ['pending', 'processing'] } },
        { sort: { createdAt: 1 } },
      ),
      col.find({ orgId: auth.orgId, status: 'failed' })
        .sort({ updatedAt: -1 })
        .limit(20)
        .toArray(),
      col.countDocuments({ orgId: auth.orgId }),
    ]);

    const counts: Record<string, number> = {};
    for (const row of statusRows as Array<{ _id: string; count: number }>) {
      counts[String(row._id)] = Number(row.count);
    }

    return NextResponse.json({
      counts,
      total,
      oldestPendingAt: oldestPending?.createdAt ?? null,
      oldestPendingAgeMs: oldestPending?.createdAt
        ? Math.max(0, Date.now() - new Date(oldestPending.createdAt).getTime())
        : null,
      failed: (failed as Array<Record<string, unknown>>).map((doc) => ({
        id: String(doc._id),
        type: doc.type,
        aggregateId: doc.aggregateId,
        attempts: doc.attempts,
        lastError: doc.lastError ?? null,
        outcomes: doc.outcomes ?? null,
        updatedAt: doc.updatedAt ?? null,
      })),
    });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('GET /api/admin/outbox failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Queue overview failed' }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const auth = await requireCapability('service.outbox', request);
    const body = await readOptionalJsonObject(request, { maxBytes: 16_384 });
    if (body?.action !== 'retry' || typeof body?.eventId !== 'string' || !ObjectId.isValid(body.eventId)) {
      return NextResponse.json({ error: 'A retry action with a valid eventId is required' }, { status: 400 });
    }

    const conn = await dbConnect();
    const db = conn.connection.db!;
    const col = db.collection('outbox_events');
    const event = await col.findOne({ orgId: auth.orgId, _id: new ObjectId(body.eventId) });
    if (!event) {
      return NextResponse.json({ error: 'Outbox event not found' }, { status: 404 });
    }
    if (event.status === 'completed') {
      return NextResponse.json({ error: 'Completed events cannot be retried' }, { status: 409 });
    }

    const now = new Date();
    await col.updateOne(
      { orgId: auth.orgId, _id: new ObjectId(body.eventId) },
      {
        $set: { status: 'pending', attempts: 0, availableAt: now, updatedAt: now },
        $unset: { lockedUntil: '', leaseOwner: '', lastError: '' },
      },
    );
    await db.collection('outbox_admin_audit').insertOne({
      orgId: auth.orgId,
      actorUserId: auth.userId,
      action: 'retry',
      eventId: body.eventId,
      previousStatus: event.status,
      at: now,
    } as never);

    return NextResponse.json({ retried: true, eventId: body.eventId });
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('POST /api/admin/outbox failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Retry failed' }, { status: 500 });
  }
}
