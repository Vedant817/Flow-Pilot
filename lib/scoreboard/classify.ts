import type { AbcClass, ScoreboardLane } from '../../types/tenant';
import { SCOREBOARD } from './constants';

export interface ClassifyInput {
  /** Units sold in the last 90 days. */
  velocityScore: number;
  /** Revenue in the last 90 days, in INR. */
  revenue90d: number;
  ageDays: number;
  turnoverRatio: number;
  /** False for newly stocked variants with no sales history. */
  hasSalesHistory: boolean;
}

export interface ClassifiedVariant extends ClassifyInput {
  abcClass: AbcClass;
}

/**
 * Revenue/velocity ABC for the cash scoreboard (spec §6.2).
 * The legacy deadstock-centric ABC is deliberately not used here.
 */
export function classifyAbc(variants: ClassifyInput[]): ClassifiedVariant[] {
  if (variants.length === 0) return [];
  const aCount = Math.max(1, Math.ceil(variants.length * SCOREBOARD.A_TOP_SHARE));
  const indices = variants.map((_, index) => index);
  const byVelocity = [...indices].sort(
    (a, b) => variants[b].velocityScore - variants[a].velocityScore
  );
  const aVelocity = new Set(byVelocity.slice(0, aCount));
  const aRevenue = new Set(
    [...indices].sort((a, b) => variants[b].revenue90d - variants[a].revenue90d).slice(0, aCount)
  );
  const cCutoff = Math.floor(variants.length * SCOREBOARD.C_BOTTOM_SHARE);
  const velocityRank = new Map(byVelocity.map((index, rank) => [index, rank]));

  return variants.map((variant, index) => {
    const hasObservableSales =
      variant.hasSalesHistory || variant.velocityScore > 0 || variant.revenue90d > 0;
    if (hasObservableSales && (aVelocity.has(index) || aRevenue.has(index))) {
      return { ...variant, abcClass: 'A' as const };
    }
    // A newly stocked, never-sold variant must not be killed as "slow".
    if (
      variant.hasSalesHistory &&
      (velocityRank.get(index) ?? 0) >= cCutoff &&
      (variant.ageDays >= SCOREBOARD.C_AGE_MIN_DAYS ||
        variant.velocityScore <= SCOREBOARD.C_VELOCITY_MAX ||
        variant.turnoverRatio < 1)
    ) {
      return { ...variant, abcClass: 'C' as const };
    }
    return { ...variant, abcClass: 'B' as const };
  });
}

/** Days of cover from monthly velocity (spec §6.3). */
export function computeDaysOfCover(
  velocityScore: number,
  quantityOnHand: number
): number | null {
  if (!Number.isFinite(velocityScore) || velocityScore <= 0) return null;
  if (!Number.isFinite(quantityOnHand) || quantityOnHand < 0) return 0;
  const velocityDaily = velocityScore / 30;
  return quantityOnHand / velocityDaily;
}

export function assignLane(input: {
  abcClass: AbcClass;
  daysOfCover: number | null;
  ageDays: number;
  velocityScore: number;
}): ScoreboardLane {
  const { abcClass, daysOfCover, ageDays, velocityScore } = input;
  if (
    abcClass === 'A' &&
    daysOfCover !== null &&
    daysOfCover < SCOREBOARD.PROTECT_DOC_THRESHOLD_DAYS
  ) {
    return 'A_PROTECT';
  }
  if (
    abcClass === 'C' &&
    (ageDays >= SCOREBOARD.C_AGE_MIN_DAYS || velocityScore < SCOREBOARD.C_VELOCITY_MAX)
  ) {
    return 'C_KILL';
  }
  return 'B_WATCH';
}
