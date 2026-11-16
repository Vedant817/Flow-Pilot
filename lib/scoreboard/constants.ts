/** Flow Point Phase 0 scoreboard defaults (spec §6). */
export const SCOREBOARD = {
  /** A-mover is protected when cover falls below this many days. */
  PROTECT_DOC_THRESHOLD_DAYS: 14,
  /** Stockout window used for A-mover exposure. */
  PROTECT_HORIZON_DAYS: 14,
  /** C-slow requires this many days since the last sale. */
  C_AGE_MIN_DAYS: 45,
  /** Units/month at or below this is considered slow. */
  C_VELOCITY_MAX: 5,
  /** Share of variants treated as A by velocity or revenue. */
  A_TOP_SHARE: 0.2,
  /** Share of variants at the bottom of the velocity distribution. */
  C_BOTTOM_SHARE: 0.5,
  /** Beyond this age a recommendation is untrusted (§5.6). */
  FRESHNESS_TRUST_MINUTES: 360,
  FRESHNESS_AMBER_MINUTES: 60,
  WEIGHTS: { risk: 0.55, urgency: 0.35, freshness: 0.1 },
  FREE_ROW_LIMIT: 10,
  PRO_ROW_HARD_LIMIT: 2000,
} as const;
