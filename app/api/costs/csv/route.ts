import { NextRequest, NextResponse } from 'next/server';
import dbConnect from '@/lib/mongodb';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { parseCostCsv } from '@/lib/costs/csv';
import { captureEvent } from '@/lib/analytics/posthog';

const WINDOW_MS = 60 * 60 * 1000;
const MAX_FILE_BYTES = 2 * 1024 * 1024;

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireCapability('tenant.costs.write');

    const contentType = req.headers.get('content-type') ?? '';
    if (!contentType.toLowerCase().includes('multipart/form-data')) {
      return NextResponse.json({ error: 'multipart/form-data is required' }, { status: 415 });
    }

    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      return NextResponse.json({ error: 'Invalid multipart payload' }, { status: 400 });
    }
    const file = form.get('file');
    if (!file || typeof file === 'string') {
      return NextResponse.json({ error: 'A CSV file is required' }, { status: 400 });
    }
    if (file.size > MAX_FILE_BYTES) {
      return NextResponse.json({ error: 'CSV file is too large' }, { status: 413 });
    }

    const parsed = parseCostCsv(await file.text());
    if (parsed.error) {
      return NextResponse.json({ error: parsed.error }, { status: 400 });
    }

    const conn = await dbConnect();
    const db = conn.connection.db!;

    // One upload per organization per hour, enforced atomically in Mongo.
    const windowStart = Math.floor(Date.now() / WINDOW_MS) * WINDOW_MS;
    const key = `cost_csv:${ctx.orgId}:${windowStart}`;
    const resetAt = new Date(windowStart + WINDOW_MS);
    const raw = await db.collection<{ count: number }>('rate_limit_buckets').findOneAndUpdate(
      { key } as never,
      {
        $inc: { count: 1 },
        $setOnInsert: { key, resetAt, createdAt: new Date() },
        $set: { updatedAt: new Date() },
      },
      { upsert: true, returnDocument: 'after' } as never
    );
    const bucket = raw as unknown as { value?: { count?: number } | null; count?: number } | null;
    const bucketCount = bucket?.value?.count ?? bucket?.count ?? 1;
    if (bucketCount > 1) {
      return NextResponse.json(
        { error: 'One cost upload per hour is allowed' },
        { status: 429, headers: { 'Retry-After': String(Math.ceil((resetAt.getTime() - Date.now()) / 1000)) } }
      );
    }

    const now = new Date();
    const result = await db.collection('flowpoint_inventory').bulkWrite(
      parsed.rows.map((row) => ({
        updateOne: {
          filter: { orgId: ctx.orgId, [parsed.keyField]: row.key },
          update: {
            $set: {
              unitCostInr: row.unitCostInr,
              costSource: 'csv',
              updatedAt: now,
            },
          },
        },
      })),
      { ordered: false }
    );
    const matchedCount = result.matchedCount ?? 0;

    await Promise.all([
      db.collection('action_events').insertOne({
        orgId: ctx.orgId,
        kind: 'cost_csv_uploaded',
        inrActedOn: 0,
        meta: {
          posthogEvent: 'cost_csv_uploaded',
          rowCount: parsed.rows.length,
          matchedCount,
        },
        actorUserId: ctx.userId,
        createdAt: now,
      }),
      db.collection('scoreboard_recompute_requests').insertOne({
        orgId: ctx.orgId,
        reason: 'cost_csv',
        status: 'pending',
        createdAt: now,
      }),
    ]);

    await captureEvent('cost_csv_uploaded', ctx.orgId, {
      rowCount: parsed.rows.length,
      matchedCount,
    });

    return NextResponse.json(
      {
        rowCount: parsed.rows.length,
        matchedCount,
        unmatchedCount: parsed.rows.length - matchedCount,
        keyField: parsed.keyField,
        recomputeQueued: true,
      },
      { status: 202 }
    );
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('POST /api/costs/csv failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Failed to import costs' }, { status: 500 });
  }
}
