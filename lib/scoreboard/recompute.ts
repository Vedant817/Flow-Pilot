import {
  calculateAgeScore,
  calculateDemandTrend,
  calculateTurnoverRatio,
  detectSeasonalPattern,
  type SalesHistoryEntry,
} from '@/lib/deadstock-utils';
import { assignLane, classifyAbc, computeDaysOfCover } from '@/lib/scoreboard/classify';
import { computeInrAtRisk } from '@/lib/scoreboard/inr-at-risk';
import { computeRankScore, computeUrgency } from '@/lib/scoreboard/rank';
import { buildReasonLine } from '@/lib/scoreboard/reason';
import type { CostSource } from '@/types/tenant';
import type { Document } from 'mongodb';

export interface RecomputeCollection {
  find(filter: Record<string, unknown>): {
    toArray(): Promise<Array<Document>>;
  };
  updateOne(
    filter: Record<string, unknown>,
    update: { $set: Record<string, unknown> },
    options?: { upsert?: boolean },
  ): Promise<unknown>;
}

export interface RecomputeDb {
  collection(name: string): RecomputeCollection;
}

export interface RecomputeResult {
  variants: number;
  lanes: Record<string, number>;
}

/**
 * Recompute persisted scoreboard fields for one organization from its thin
 * Shopify orders and inventory projection (spec §6). Canceled orders never
 * contribute to demand. New variants with no sales history get ageDays 0 and
 * are not killed as slow stock.
 */
export async function recomputeScoreboard(
  db: RecomputeDb,
  orgId: string,
  options?: { freshnessMinutes?: number; now?: Date },
): Promise<RecomputeResult> {
  const now = options?.now ?? new Date();
  const freshnessMinutes = options?.freshnessMinutes ?? 0;
  const inventory = db.collection('flowpoint_inventory');
  const ordersCol = db.collection('flowpoint_orders');

  const [docs, orders] = await Promise.all([
    inventory.find({ orgId }).toArray(),
    ordersCol.find({ orgId, cancelledAt: { $exists: false } }).toArray(),
  ]);

  const historyByVariant = new Map<string, SalesHistoryEntry[]>();
  const revenueByVariant = new Map<string, number>();
  for (const order of orders) {
    const processedAt = order.processedAt instanceof Date
      ? order.processedAt
      : new Date(order.processedAt);
    if (Number.isNaN(processedAt.getTime())) continue;
    for (const line of order.lineItems ?? []) {
      const variantId = String(line.shopifyVariantId ?? '');
      if (!variantId) continue;
      const quantity = Number(line.quantity ?? 0);
      const list = historyByVariant.get(variantId) ?? [];
      list.push({ date: processedAt.toISOString(), quantity });
      historyByVariant.set(variantId, list);
      revenueByVariant.set(
        variantId,
        (revenueByVariant.get(variantId) ?? 0) + quantity * Number(line.priceInr ?? 0),
      );
    }
  }

  // Velocity is measured against the recompute clock, not the wall clock:
  // replaying a historical sync must score demand as of that sync.
  const velocityWindowStart = now.getTime() - 90 * 86_400_000;
  const velocityOf = (history: SalesHistoryEntry[]): number =>
    history.reduce(
      (sum, entry) => (new Date(entry.date).getTime() >= velocityWindowStart ? sum + entry.quantity : sum),
      0,
    ) / 3;

  const inputs = docs.map((doc) => {
    const variantId = String(doc.shopifyVariantId);
    const history = historyByVariant.get(variantId) ?? [];
    const hasSalesHistory = history.length > 0;
    const velocityScore = velocityOf(history);
    const quantityOnHand = Number(doc.quantityOnHand ?? 0);
    return {
      doc,
      variantId,
      history,
      hasSalesHistory,
      velocityScore,
      turnoverRatio: calculateTurnoverRatio(history, quantityOnHand),
      ageDays: hasSalesHistory ? Math.min(calculateAgeScore(history, now), 3650) : 0,
      revenue90d: revenueByVariant.get(variantId) ?? 0,
      demandTrend: calculateDemandTrend(history),
      seasonalPattern: detectSeasonalPattern(history),
    };
  });

  const classified = classifyAbc(inputs.map((input) => ({
    velocityScore: input.velocityScore,
    revenue90d: input.revenue90d,
    ageDays: input.ageDays,
    turnoverRatio: input.turnoverRatio,
    hasSalesHistory: input.hasSalesHistory,
  })));

  const staged = inputs.map((input, index) => {
    const abcClass = classified[index].abcClass;
    const daysOfCover = computeDaysOfCover(
      input.velocityScore,
      Number(input.doc.quantityOnHand ?? 0),
    );
    const lane = assignLane({
      abcClass,
      daysOfCover,
      ageDays: input.ageDays,
      velocityScore: input.velocityScore,
    });
    const costSource = (input.doc.costSource ?? 'missing') as CostSource;
    const inrAtRisk = computeInrAtRisk({
      lane,
      costSource,
      unitCostInr: input.doc.unitCostInr ?? null,
      quantityOnHand: Number(input.doc.quantityOnHand ?? 0),
      velocityScore: input.velocityScore,
    });
    return { ...input, abcClass, daysOfCover, lane, costSource, inrAtRisk };
  });

  const maxRisk = Math.max(0, ...staged.map((row) => row.inrAtRisk ?? 0));
  const lanes: Record<string, number> = {};
  for (const row of staged) {
    lanes[row.lane] = (lanes[row.lane] ?? 0) + 1;
    const urgency = computeUrgency(row.lane, row.daysOfCover, row.ageDays);
    const rankScore = computeRankScore(
      maxRisk > 0 ? (row.inrAtRisk ?? 0) / maxRisk : 0,
      urgency,
      freshnessMinutes,
    );
    await inventory.updateOne(
      { _id: row.doc._id, orgId },
      {
        $set: {
          abcClass: row.abcClass,
          velocityScore: row.velocityScore,
          turnoverRatio: row.turnoverRatio,
          ageDays: row.ageDays,
          demandTrend: row.demandTrend,
          seasonalPattern: row.seasonalPattern,
          daysOfCover: row.daysOfCover,
          lane: row.lane,
          inrAtRisk: row.inrAtRisk,
          rankScore,
          reasonLine: buildReasonLine({
            lane: row.lane,
            costSource: row.costSource,
            ageDays: row.ageDays,
            velocityScore: row.velocityScore,
            daysOfCover: row.daysOfCover,
            inrAtRisk: row.inrAtRisk,
          }),
          metricsComputedAt: now,
          updatedAt: now,
        },
      },
    );
  }

  return { variants: staged.length, lanes };
}
