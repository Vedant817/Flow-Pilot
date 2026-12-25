/** @jest-environment node */
import {
  classifyDemandCohort,
  detectDrift,
  historyQuality,
  summarizeCohortBacktest,
  validatedForecast,
} from '../lib/intelligence/forecast';

const repeat = (pattern: number[], times: number) => Array.from({ length: times }, () => pattern).flat();

describe('demand cohorts', () => {
  test('short histories are new regardless of shape', () => {
    expect(classifyDemandCohort(repeat([5], 27))).toBe('new');
    expect(classifyDemandCohort([])).toBe('new');
  });

  test('mostly-zero series are intermittent', () => {
    expect(classifyDemandCohort(repeat([0, 0, 0, 0, 0, 0, 9], 8))).toBe('intermittent');
  });

  test('strong weekly pattern is seasonal', () => {
    expect(classifyDemandCohort(repeat([10, 2, 2, 2, 2, 2, 2], 10))).toBe('seasonal');
  });

  test('collapsing recent demand is declining; flat demand is stable', () => {
    const declining = [...repeat([20], 28), ...repeat([2], 14)];
    expect(classifyDemandCohort(declining)).toBe('declining');
    expect(classifyDemandCohort(repeat([5], 60))).toBe('stable');
  });
});

describe('history quality and drift', () => {
  test('quality boundaries are honest', () => {
    expect(historyQuality(repeat([1], 13))).toBe('insufficient');
    expect(historyQuality(repeat([1], 14))).toBe('sparse');
    expect(historyQuality(repeat([1], 27))).toBe('sparse');
    expect(historyQuality(repeat([1], 28))).toBe('sufficient');
  });

  test('drift alerts only on large deviations from expected level', () => {
    const predictions = Array.from({ length: 14 }, () => ({ value: 2 }));
    expect(detectDrift(repeat([2], 14), predictions)).toMatchObject({ alert: false });
    expect(detectDrift(repeat([8], 14), predictions)).toMatchObject({ alert: true });
    expect(detectDrift(repeat([8], 14), Array.from({ length: 14 }, () => ({ value: 0 }))))
      .toMatchObject({ alert: false, deviationPct: null });
  });
});

describe('validated forecast splits', () => {
  const series = Array.from({ length: 200 }, (_, i) => 5 + (i % 7));

  test('selection, calibration and held-out segments are disjoint and ordered', () => {
    const forecast = validatedForecast(series);
    expect(forecast.selectionDays).toBeLessThan(forecast.calibrationEnd);
    expect(forecast.calibrationEnd).toBeLessThan(forecast.trainingDays);
    expect(forecast.validation.samples).toBe(forecast.trainingDays - forecast.calibrationEnd);
    expect(['seasonal_naive', 'recent_mean', 'damped_trend']).toContain(forecast.model);
  });

  test('sparse history returns unavailable intervals, never invented confidence', () => {
    const forecast = validatedForecast(repeat([3], 10));
    expect(forecast.historyQuality).toBe('insufficient');
    expect(forecast.cohort).toBe('new');
    expect(forecast.predictions.every((p) => p.lower === null && p.upper === null)).toBe(true);
    expect(forecast.validation.empiricalCoverage).toBeNull();
  });

  test('zero-demand WAPE is undefined rather than zero or infinite', () => {
    const forecast = validatedForecast(repeat([0], 60));
    expect(forecast.validation.wape).toBeNull();
    expect(forecast.validation.mae).toBe(0);
  });

  test('pooling by cohort weights errors by observed volume', () => {
    const summary = summarizeCohortBacktest([
      { cohort: 'stable', samples: 10, errorSum: 20, observedSum: 200, covered: 9, coveredSamples: 10 },
      { cohort: 'stable', samples: 10, errorSum: 10, observedSum: 300, covered: 8, coveredSamples: 10 },
      { cohort: 'new', samples: 0, errorSum: 0, observedSum: 0, covered: 0, coveredSamples: 0 },
    ]);
    const stable = summary.find((row) => row.cohort === 'stable')!;
    expect(stable.skus).toBe(2);
    expect(stable.mae).toBe(1.5);
    expect(stable.wape).toBeCloseTo(30 / 500);
    expect(stable.empiricalCoverage).toBeCloseTo(17 / 20);
    expect(summary.find((row) => row.cohort === 'new')!.wape).toBeNull();
  });
});
