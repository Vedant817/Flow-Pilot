import { NextRequest, NextResponse } from 'next/server';
import { ObjectId } from 'mongodb';
import dbConnect from '@/lib/mongodb';
import { AuthorizationError, requireCapability } from '@/lib/auth';
import { readJsonObject, RequestValidationError } from '@/lib/validation/request';
import { SCOREBOARD } from '@/lib/scoreboard/constants';
import { isRecommendationsActive } from '@/lib/scoreboard/rank';
import { buildCsvExport, buildWhatsappExport, type ExportRow } from '@/lib/scoreboard/export';
import type { ActionKind, ScoreboardLane } from '@/types/tenant';
import { captureEvent } from '@/lib/analytics/posthog';

const ACT_KINDS = new Set<ActionKind>([
  'deeplink_opened',
  'export_csv',
  'export_whatsapp',
  'snooze',
]);

interface ActionBody {
  inventoryId?: string;
  kind?: string;
  snoozeReason?: string;
  snoozeDays?: number;
  exportScope?: 'row' | 'lane' | 'board';
}

export async function POST(req: NextRequest) {
  try {
    const ctx = await requireCapability('tenant.scoreboard.act');
    let body: ActionBody;
    try {
      body = await readJsonObject(req, { maxBytes: 16_384 }) as unknown as ActionBody;
    } catch (e: unknown) {
      if (e instanceof RequestValidationError) {
        return NextResponse.json({ error: e.message }, { status: e.status });
      }
      return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
    }

    if (!body.kind || !ACT_KINDS.has(body.kind as ActionKind)) {
      return NextResponse.json({ error: 'Unsupported action kind' }, { status: 400 });
    }
    const kind = body.kind as ActionKind;

    if (kind === 'snooze') {
      const reason = (body.snoozeReason ?? '').trim();
      if (reason.length < 5) {
        return NextResponse.json(
          { error: 'snoozeReason must be at least 5 characters' },
          { status: 400 }
        );
      }
    }
    if (typeof body.inventoryId !== 'string' || !body.inventoryId) {
      return NextResponse.json({ error: 'inventoryId is required' }, { status: 400 });
    }
    let inventoryObjectId: ObjectId;
    try {
      inventoryObjectId = new ObjectId(body.inventoryId);
    } catch {
      return NextResponse.json({ error: 'Invalid inventoryId' }, { status: 400 });
    }

    const conn = await dbConnect();
    const db = conn.connection.db!;
    const billing = await db.collection('org_billing').findOne({ orgId: ctx.orgId });
    const isPro =
      billing?.plan === 'pro' &&
      (billing.status === 'active' || billing.status === undefined);
    if (!isPro) {
      return NextResponse.json(
        { error: 'Act requires a Pro subscription', code: 'pro_required' },
        { status: 402 }
      );
    }

    const inventory = await db
      .collection('flowpoint_inventory')
      .findOne({ _id: inventoryObjectId, orgId: ctx.orgId });
    if (!inventory) {
      return NextResponse.json({ error: 'Inventory item not found' }, { status: 404 });
    }

    const connection = await db
      .collection('shop_connections')
      .findOne({ orgId: ctx.orgId, status: 'active' });
    const lastSyncAt = connection?.lastSyncAt as Date | undefined;
    const freshnessMinutes = lastSyncAt
      ? Math.max(0, Math.floor((Date.now() - new Date(lastSyncAt).getTime()) / 60_000))
      : 86_400;
    if (!isRecommendationsActive((connection?.lastSyncStatus as 'healthy' | 'degraded' | 'unhealthy' | 'never') ?? 'never', freshnessMinutes)) {
      return NextResponse.json(
        { error: 'Data is stale — action blocked', actBlockedReason: 'stale_data' },
        { status: 422 }
      );
    }
    if (inventory.costSource === 'missing') {
      return NextResponse.json(
        { error: 'Cost missing — upload CSV to unlock Act', actBlockedReason: 'missing_cost' },
        { status: 422 }
      );
    }
    if (
      kind !== 'snooze' &&
      inventory.snoozedUntil &&
      new Date(inventory.snoozedUntil) > new Date()
    ) {
      return NextResponse.json(
        { error: 'Item is snoozed', actBlockedReason: 'snoozed' },
        { status: 422 }
      );
    }

    const inrActedOn = kind === 'snooze' ? 0 : (inventory.inrAtRisk ?? 0);
    const now = new Date();
    const priorActs = kind === 'snooze'
      ? 1
      : await db.collection('action_events').countDocuments({
          orgId: ctx.orgId,
          kind: { $in: ['deeplink_opened', 'export_csv', 'export_whatsapp'] },
        });
    const result = await db.collection('action_events').insertOne({
      orgId: ctx.orgId,
      shopDomain: inventory.shopDomain,
      inventoryId: String(inventory._id),
      shopifyVariantId: inventory.shopifyVariantId,
      kind,
      inrActedOn,
      lane: inventory.lane as ScoreboardLane,
      meta: {
        // Instrumentation for the north-star metric; no external analytics
        // dependency is configured in this environment.
        posthogEvent:
          kind === 'snooze' ? 'act_snoozed' :
          kind === 'deeplink_opened' ? 'act_deeplink_clicked' : 'act_export_fired',
        exportScope: body.exportScope ?? 'row',
        actorRole: ctx.role,
      },
      actorUserId: ctx.userId,
      createdAt: now,
    });

    const analyticsEvent =
      kind === 'snooze' ? 'act_snoozed' :
      kind === 'deeplink_opened' ? 'act_deeplink_clicked' : 'act_export_fired';
    await captureEvent(analyticsEvent, ctx.orgId, {
      inventoryId: String(inventory._id),
      shopifyVariantId: inventory.shopifyVariantId,
      lane: inventory.lane,
      inrAtRisk: inventory.inrAtRisk ?? null,
      inrActedOn,
      kind,
      exportScope: body.exportScope ?? 'row',
    });
    if (priorActs === 0 && connection?.installedAt) {
      const hoursToAct = Math.max(0, (now.getTime() - new Date(connection.installedAt).getTime()) / 3_600_000);
      if (hoursToAct <= 7 * 24) {
        await captureEvent('connect_to_act_within_7d', ctx.orgId, { hoursToAct, inrActedOn });
      }
    }

    if (kind === 'snooze') {
      const days = Number.isFinite(body.snoozeDays)
        ? Math.min(90, Math.max(1, Math.floor(body.snoozeDays!)))
        : 7;
      const until = new Date(now.getTime() + days * 86_400_000);
      await db.collection('flowpoint_inventory').updateOne(
        { _id: inventoryObjectId, orgId: ctx.orgId },
        { $set: { snoozedUntil: until, snoozeReason: (body.snoozeReason ?? '').trim().slice(0, 500) } }
      );
    }

    const scope = body.exportScope ?? 'row';
    const exportRow = (doc: typeof inventory): ExportRow => ({
      sku: doc.sku ?? null,
      title: doc.title,
      lane: doc.lane as ScoreboardLane,
      quantityOnHand: doc.quantityOnHand,
      inrAtRisk: doc.inrAtRisk ?? null,
      reasonLine: doc.reasonLine ?? '',
    });
    let exportRows: ExportRow[] = [exportRow(inventory)];
    if (kind !== 'snooze' && scope !== 'row') {
      const filter: Record<string, unknown> = { orgId: ctx.orgId };
      if (scope === 'lane') filter.lane = inventory.lane;
      exportRows = (await db
        .collection('flowpoint_inventory')
        .find(filter)
        .sort({ rankScore: -1, _id: -1 })
        .limit(SCOREBOARD.PRO_ROW_HARD_LIMIT)
        .toArray()).map(exportRow);
    }

    return NextResponse.json(
      {
        actionEventId: String(result.insertedId),
        inrActedOn,
        exportPayload: {
          csvBase64:
            kind === 'export_csv' ? buildCsvExport(exportRows) : null,
          whatsappText:
            kind === 'export_whatsapp' ? buildWhatsappExport(exportRows) : null,
        },
      },
      { status: 201 }
    );
  } catch (error) {
    if (error instanceof AuthorizationError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    console.error('POST /api/actions failed', error instanceof Error ? error.name : 'UnknownError');
    return NextResponse.json({ error: 'Failed to record action' }, { status: 500 });
  }
}
