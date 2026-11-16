/** @jest-environment node */
import { computeInrAtRisk } from '../lib/scoreboard/inr-at-risk';
import { assignLane, classifyAbc, computeDaysOfCover } from '../lib/scoreboard/classify';
import {
  computeFreshnessColor,
  computeRankScore,
  computeUrgency,
  isRecommendationsActive,
} from '../lib/scoreboard/rank';
import { buildReasonLine } from '../lib/scoreboard/reason';

describe('Flow Point scoreboard', () => {
  describe('cost value exposed (spec §6.4)', () => {
    test('missing cost is null and never falls back to a selling price', () => {
      expect(
        computeInrAtRisk({
          lane: 'C_KILL',
          costSource: 'missing',
          quantityOnHand: 200,
          velocityScore: 1,
        })
      ).toBeNull();
    });

    test('C_KILL values all on-hand units at unit cost', () => {
      expect(
        computeInrAtRisk({
          lane: 'C_KILL',
          costSource: 'csv',
          unitCostInr: 350,
          quantityOnHand: 200,
          velocityScore: 1,
        })
      ).toBe(70000);
    });

    test('A_PROTECT values only the projected shortfall', () => {
      // 120 units/month => 4/day; 14-day horizon = 56; on hand 20 => 36 short.
      expect(
        computeInrAtRisk({
          lane: 'A_PROTECT',
          costSource: 'shopify',
          unitCostInr: 100,
          quantityOnHand: 20,
          velocityScore: 120,
        })
      ).toBe(3600);
    });

    test('no shortfall and B_WATCH produce no attributed value', () => {
      expect(
        computeInrAtRisk({
          lane: 'A_PROTECT',
          costSource: 'csv',
          unitCostInr: 100,
          quantityOnHand: 500,
          velocityScore: 1,
        })
      ).toBe(0);
      expect(
        computeInrAtRisk({
          lane: 'B_WATCH',
          costSource: 'csv',
          unitCostInr: 100,
          quantityOnHand: 500,
          velocityScore: 1,
        })
      ).toBeNull();
    });

    test('corrupt costs fail closed', () => {
      for (const unitCostInr of [Number.NaN, Infinity, -5]) {
        expect(
          computeInrAtRisk({
            lane: 'C_KILL',
            costSource: 'csv',
            unitCostInr,
            quantityOnHand: 10,
            velocityScore: 1,
          })
        ).toBeNull();
      }
    });
  });

  describe('ABC, lanes and cover', () => {
    test('top velocity or revenue becomes A, slow aged stock becomes C', () => {
      const classified = classifyAbc([
        { velocityScore: 100, revenue90d: 10000, ageDays: 5, turnoverRatio: 5, hasSalesHistory: true },
        { velocityScore: 90, revenue90d: 9000, ageDays: 5, turnoverRatio: 4, hasSalesHistory: true },
        { velocityScore: 1, revenue90d: 100, ageDays: 90, turnoverRatio: 0.1, hasSalesHistory: true },
        { velocityScore: 2, revenue90d: 200, ageDays: 80, turnoverRatio: 0.2, hasSalesHistory: true },
      ]);
      // With 4 variants the top 20% is one item by each measure; both
      // measures select the same high-velocity, high-revenue variant.
      expect(classified.map((v) => v.abcClass)).toEqual(['A', 'B', 'C', 'C']);
    });

    test('high revenue alone can make a variant an A mover', () => {
      const variants = Array.from({ length: 10 }, (_, i) => ({
        velocityScore: 10 - i,
        revenue90d: 100 - i * 10,
        ageDays: 10,
        turnoverRatio: 2,
        hasSalesHistory: true,
      }));
      // The last variant has the lowest velocity but the highest revenue only
      // if we swap its revenue; assert the revenue-driven top-20% rule.
      variants[9] = { ...variants[9], revenue90d: 1000 };
      const classified = classifyAbc(variants);
      expect(classified[9].abcClass).toBe('A');
    });

    test('a newly stocked unsold variant is not killed as slow', () => {
      const [variant] = classifyAbc([
        { velocityScore: 0, revenue90d: 0, ageDays: 0, turnoverRatio: 0, hasSalesHistory: false },
      ]);
      expect(variant.abcClass).toBe('B');
    });

    test('days of cover and lane assignment', () => {
      expect(computeDaysOfCover(30, 15)).toBe(15);
      expect(computeDaysOfCover(0, 100)).toBeNull();
      expect(
        assignLane({ abcClass: 'A', daysOfCover: 4, ageDays: 10, velocityScore: 100 })
      ).toBe('A_PROTECT');
      expect(
        assignLane({ abcClass: 'C', daysOfCover: 90, ageDays: 78, velocityScore: 1 })
      ).toBe('C_KILL');
      expect(
        assignLane({ abcClass: 'A', daysOfCover: 60, ageDays: 10, velocityScore: 100 })
      ).toBe('B_WATCH');
    });
  });

  describe('trust gate and ranking', () => {
    test('stale or unhealthy data disables recommendations', () => {
      expect(isRecommendationsActive('healthy', 360)).toBe(true);
      expect(isRecommendationsActive('healthy', 361)).toBe(false);
      expect(isRecommendationsActive('unhealthy', 5)).toBe(false);
      expect(computeFreshnessColor(30)).toBe('green');
      expect(computeFreshnessColor(120)).toBe('amber');
      expect(computeFreshnessColor(361)).toBe('red');
    });

    test('higher risk and urgency rank first', () => {
      const low = computeRankScore(0.1, computeUrgency('B_WATCH', null, 0), 60);
      const high = computeRankScore(0.9, computeUrgency('A_PROTECT', 2, 10), 60);
      expect(high).toBeGreaterThan(low);
    });
  });

  describe('reason lines', () => {
    test('missing cost is stated explicitly', () => {
      expect(
        buildReasonLine({
          lane: 'C_KILL',
          costSource: 'missing',
          ageDays: 90,
          velocityScore: 1,
          daysOfCover: 90,
          inrAtRisk: null,
        })
      ).toContain('Cost missing');
    });

    test('A and C rows explain why they were flagged', () => {
      const a = buildReasonLine({
        lane: 'A_PROTECT',
        costSource: 'csv',
        ageDays: 5,
        velocityScore: 120,
        daysOfCover: 4,
        inrAtRisk: 3600,
      });
      const c = buildReasonLine({
        lane: 'C_KILL',
        costSource: 'csv',
        ageDays: 78,
        velocityScore: 1,
        daysOfCover: 95,
        inrAtRisk: 70000,
      });
      expect(a).toContain('A-mover');
      expect(a).toContain('protect stockout');
      expect(c).toContain('78 days since sale');
      expect(c).toContain('markdown/kill');
    });
  });
});
