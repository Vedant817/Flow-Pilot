import type { ScoreboardLane, CostSource } from '../../types/tenant';

export interface ReasonInput {
  lane: ScoreboardLane;
  costSource: CostSource;
  ageDays: number;
  velocityScore: number;
  daysOfCover: number | null;
  inrAtRisk: number | null;
}

const inr = new Intl.NumberFormat('en-IN', {
  style: 'currency',
  currency: 'INR',
  maximumFractionDigits: 0,
});

/**
 * One human-readable line per row (spec §6.6). Missing cost is always stated
 * explicitly rather than shown as a zero-value recommendation.
 */
export function buildReasonLine(input: ReasonInput): string {
  const { lane, costSource, ageDays, velocityScore, daysOfCover, inrAtRisk } = input;
  if (costSource === 'missing' || inrAtRisk === null) {
    return 'Cost missing — upload CSV to unlock ₹ Act';
  }
  const cover = daysOfCover === null ? 'no history' : `${Math.round(daysOfCover)} days cover`;
  const value = inr.format(inrAtRisk);
  if (lane === 'A_PROTECT') {
    return `A-mover · ${cover} · velocity ${formatVelocity(velocityScore)} u/mo · ${value} cost value exposed · protect stockout`;
  }
  if (lane === 'C_KILL') {
    return `C-slow · ${ageDays} days since sale · ${value} cost tied · markdown/kill`;
  }
  return `B-watch · ${cover} · ${value} cost value exposed`;
}

function formatVelocity(value: number): string {
  return Number.isFinite(value) ? String(Math.round(value * 10) / 10) : '0';
}
