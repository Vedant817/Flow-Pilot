export type ForecastModel = 'seasonal_naive' | 'recent_mean' | 'damped_trend';
export type DemandCohort = 'new' | 'intermittent' | 'seasonal' | 'declining' | 'stable';
export type HistoryQuality = 'sufficient' | 'sparse' | 'insufficient';

/**
 * Classify a daily demand series into a backtest cohort. Sparse series are
 * 'new' regardless of shape; intermittence (mostly-zero days) is checked
 * before seasonality so lumpy demand is never dressed up as a pattern.
 */
export function classifyDemandCohort(series: number[]): DemandCohort {
  if (!Array.isArray(series) || series.length < 28) return 'new';
  const zeros = series.filter((v) => v <= 0).length;
  if (zeros / series.length > 0.5) return 'intermittent';

  const overallMean = series.reduce((a, b) => a + b, 0) / series.length;
  if (overallMean > 0) {
    const weekdayMeans = Array.from({ length: 7 }, (_, dow) => {
      const days = series.filter((_, i) => i % 7 === dow);
      return days.reduce((a, b) => a + b, 0) / Math.max(1, days.length);
    });
    const spread = Math.max(...weekdayMeans) - Math.min(...weekdayMeans);
    const totalVariance = series.reduce((sum, v) => sum + (v - overallMean) ** 2, 0) / series.length;
    if (totalVariance > 0 && spread / overallMean > 0.8) return 'seasonal';
  }

  const last14 = series.slice(-14).reduce((a, b) => a + b, 0) / 14;
  const prior14 = series.slice(-28, -14).reduce((a, b) => a + b, 0) / 14;
  if (prior14 > 0 && last14 < prior14 * 0.7) return 'declining';
  return 'stable';
}

export function historyQuality(series: number[]): HistoryQuality {
  if (!Array.isArray(series) || series.length < 14) return 'insufficient';
  if (series.length < 28) return 'sparse';
  return 'sufficient';
}

/**
 * Drift check: compare the most recent window's actual mean against what
 * the forecast predicted for a same-length horizon. Alerts only when the
 * expected level is meaningfully positive.
 */
export function detectDrift(
  series: number[],
  predictions: Array<{ value: number }>,
  windowDays = 14,
): { alert: boolean; recentMean: number; expectedMean: number; deviationPct: number | null } {
  const recent = series.slice(-windowDays);
  const expected = predictions.slice(0, windowDays);
  if (!recent.length || !expected.length) {
    return { alert: false, recentMean: 0, expectedMean: 0, deviationPct: null };
  }
  const recentMean = recent.reduce((a, b) => a + b, 0) / recent.length;
  const expectedMean = expected.reduce((a, p) => a + p.value, 0) / expected.length;
  const deviationPct = expectedMean > 0 ? Math.abs(recentMean - expectedMean) / expectedMean : null;
  return {
    alert: deviationPct !== null && deviationPct > 0.5,
    recentMean,
    expectedMean,
    deviationPct,
  };
}

export interface CohortValidationRow {
  cohort: DemandCohort;
  samples: number;
  errorSum: number;
  observedSum: number;
  covered: number;
  coveredSamples: number;
}

/** Pool per-SKU held-out validation into per-cohort backtest metrics. */
export function summarizeCohortBacktest(rows: CohortValidationRow[]) {
  const byCohort = new Map<DemandCohort, CohortValidationRow & { skus: number }>();
  for (const row of rows) {
    const agg = byCohort.get(row.cohort) ?? {
      cohort: row.cohort, samples: 0, errorSum: 0, observedSum: 0, covered: 0, coveredSamples: 0, skus: 0,
    };
    agg.samples += row.samples;
    agg.errorSum += row.errorSum;
    agg.observedSum += row.observedSum;
    agg.covered += row.covered;
    agg.coveredSamples += row.coveredSamples;
    agg.skus += 1;
    byCohort.set(row.cohort, agg);
  }
  return [...byCohort.entries()].map(([cohort, agg]) => ({
    cohort,
    skus: agg.skus,
    samples: agg.samples,
    mae: agg.samples > 0 ? agg.errorSum / agg.samples : null,
    wape: agg.observedSum > 0 ? agg.errorSum / agg.observedSum : null,
    empiricalCoverage: agg.coveredSamples >= 8 ? agg.covered / agg.coveredSamples : null,
  }));
}
const MODELS: ForecastModel[] = ['seasonal_naive', 'recent_mean', 'damped_trend'];
function predict(series: number[], model: ForecastModel, horizon: number): number {
  if (!series.length) return 0;
  if (model === 'seasonal_naive') return series[Math.max(0, series.length - 7 + (horizon - 1) % 7)];
  const recent = series.slice(-28);
  const mean = recent.reduce((sum, value) => sum + value, 0) / recent.length;
  if (model === 'recent_mean' || recent.length < 14) return mean;
  const first = recent.slice(0, 7).reduce((sum, value) => sum + value, 0) / 7;
  const last = recent.slice(-7).reduce((sum, value) => sum + value, 0) / 7;
  return Math.max(0, last + (last - first) / Math.max(7, recent.length - 7) * (1 - Math.pow(0.9, horizon)) / 0.1);
}
function quantile(values: number[], nominal: number): number | null {
  if (values.length < 10) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((sorted.length + 1) * nominal) - 1)];
}
export function validatedForecast(series: number[], horizon = 30, nominal = 0.9) {
  if (!Array.isArray(series) || series.length > 730 || series.some(value => !Number.isFinite(value) || value < 0)) {
    throw new Error('Forecast requires finite nonnegative daily demand');
  }
  if (!Number.isInteger(horizon) || horizon < 1 || horizon > 60 || nominal <= 0 || nominal >= 1) throw new Error('Invalid forecast horizon/coverage');
  const selectionEnd = Math.max(14, Math.floor(series.length * 0.3));
  const calibrationEnd = Math.floor(series.length * 0.8);
  const scores = MODELS.map(model => {
    const errors: number[] = [];
    for (let origin = 7; origin < Math.min(selectionEnd, series.length); origin++) {
      errors.push(Math.abs(series[origin] - predict(series.slice(0, origin), model, 1)));
    }
    return { model, mae: errors.length ? errors.reduce((sum, value) => sum + value, 0) / errors.length : Infinity };
  }).sort((a, b) => a.mae - b.mae);
  const model = scores[0].model;
  const calibration = Array.from({ length: horizon }, (_, index) => {
    const errors: number[] = [];
    for (let origin = selectionEnd; origin + index < calibrationEnd; origin++) {
      errors.push(Math.abs(series[origin + index] - predict(series.slice(0, origin), model, index + 1)));
    }
    return { samples: errors.length, radius: quantile(errors, nominal) };
  });
  const heldout: Array<{ observed: number; predicted: number; covered: boolean | null }> = [];
  for (let origin = calibrationEnd; origin < series.length; origin++) {
    const predicted = predict(series.slice(0, origin), model, 1);
    const radius = calibration[0].radius;
    heldout.push({ observed: series[origin], predicted, covered: radius === null ? null : Math.abs(series[origin] - predicted) <= radius });
  }
  const mae = heldout.length ? heldout.reduce((sum, row) => sum + Math.abs(row.observed - row.predicted), 0) / heldout.length : null;
  const denominator = heldout.reduce((sum, row) => sum + row.observed, 0);
  const errorSum = heldout.reduce((sum, row) => sum + Math.abs(row.observed - row.predicted), 0);
  const covered = heldout.filter(row => row.covered !== null);
  const quality = historyQuality(series);
  const predictions = calibration.map((entry, index) => {
    const value = predict(series, model, index + 1);
    return { horizon: index + 1, value, lower: entry.radius === null ? null : Math.max(0, value - entry.radius),
      upper: entry.radius === null ? null : value + entry.radius, calibrationSamples: entry.samples };
  });
  return {
    model, methodology: 'Chronological model selection, horizon-specific residual calibration, disjoint held-out one-step evaluation',
    nominalCoverage: nominal, trainingDays: series.length, selectionDays: selectionEnd, calibrationEnd,
    historyQuality: quality, cohort: classifyDemandCohort(series), drift: detectDrift(series, predictions),
    validation: { samples: heldout.length, mae, wape: denominator > 0 ? errorSum / denominator : null,
      empiricalCoverage: covered.length >= 8 ? covered.filter(row => row.covered).length / covered.length : null,
      errorSum, observedSum: denominator, coveredCount: covered.filter(row => row.covered).length, coveredSamples: covered.length },
    predictions,
    limitations: 'Intervals are empirical under time-series dependence, not guaranteed probabilities. Sparse horizons return unavailable intervals; zero-demand WAPE is undefined. Insufficient history (<14 days) yields no reliable interval or coverage claim.',
  };
}
