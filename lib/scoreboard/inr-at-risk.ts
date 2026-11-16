import type { CostSource, ScoreboardLane } from '../../types/tenant';
import { SCOREBOARD } from './constants';

export interface InrAtRiskInput {
  lane: ScoreboardLane;
  costSource: CostSource;
  unitCostInr?: number | null;
  quantityOnHand: number;
  /** Units per month. */
  velocityScore: number;
}

/**
 * Cost value exposed by a recommendation (spec §6.4).
 *
 * Hard rules:
 * - `priceInr` is never an input and is never used as cost.
 * - Missing cost returns null; it must never silently become zero or a price.
 * - B_WATCH carries no attributed value.
 */
export function computeInrAtRisk(input: InrAtRiskInput): number | null {
  const { lane, costSource, unitCostInr, quantityOnHand, velocityScore } = input;
  if (costSource === 'missing' || unitCostInr == null) return null;
  if (!Number.isFinite(unitCostInr) || unitCostInr < 0) return null;
  if (!Number.isFinite(quantityOnHand) || quantityOnHand < 0) return null;

  if (lane === 'C_KILL') {
    return roundMinor(unitCostInr * quantityOnHand);
  }
  if (lane === 'A_PROTECT') {
    const velocityDaily = Math.max(0, velocityScore) / 30;
    const shortfall = Math.max(
      0,
      velocityDaily * SCOREBOARD.PROTECT_HORIZON_DAYS - quantityOnHand
    );
    return roundMinor(unitCostInr * shortfall);
  }
  return null;
}

function roundMinor(value: number): number {
  return Math.round(value * 100) / 100;
}
