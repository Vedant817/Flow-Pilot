import type { ScoreboardLane, SyncHealth } from '../../types/tenant';
import { SCOREBOARD } from './constants';

export type FreshnessColor = 'green' | 'amber' | 'red';

export function computeFreshnessColor(freshnessMinutes: number): FreshnessColor {
  if (freshnessMinutes <= SCOREBOARD.FRESHNESS_AMBER_MINUTES) return 'green';
  if (freshnessMinutes <= SCOREBOARD.FRESHNESS_TRUST_MINUTES) return 'amber';
  return 'red';
}

/** Spec §5.6 trust gate. Any unhealthy sync or >6h staleness disables Act. */
export function isRecommendationsActive(
  syncHealth: SyncHealth,
  freshnessMinutes: number
): boolean {
  return (
    syncHealth !== 'unhealthy' &&
    freshnessMinutes <= SCOREBOARD.FRESHNESS_TRUST_MINUTES
  );
}

export function computeUrgency(
  lane: ScoreboardLane,
  daysOfCover: number | null,
  ageDays: number
): number {
  if (lane === 'A_PROTECT') {
    if (daysOfCover === null) return 0.5;
    return clamp(
      1 - daysOfCover / SCOREBOARD.PROTECT_DOC_THRESHOLD_DAYS,
      0,
      1
    );
  }
  if (lane === 'C_KILL') {
    return clamp(ageDays / 90, 0, 1);
  }
  return 0;
}

/** Spec §6.5. `normalizedRisk` is inrAtRisk divided by the board maximum. */
export function computeRankScore(
  normalizedRisk: number,
  urgency: number,
  freshnessMinutes: number
): number {
  const freshnessTerm =
    freshnessMinutes > 0 ? 1 / Math.max(1, freshnessMinutes) : 1;
  const score =
    SCOREBOARD.WEIGHTS.risk * clamp(normalizedRisk, 0, 1) +
    SCOREBOARD.WEIGHTS.urgency * clamp(urgency, 0, 1) +
    SCOREBOARD.WEIGHTS.freshness * clamp(freshnessTerm, 0, 1);
  return Math.round(score * 10000) / 10000;
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}
