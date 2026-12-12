import { compareCodeUnits } from '#utils/collections';
import type {
  AnalysisMetricMeasurement,
  AnalysisMetricsRecorder,
} from '../../application/analysis/analysis-run';

export interface AnalysisMetricAggregate extends AnalysisMetricMeasurement {
  readonly count: number;
  readonly durationMs: number;
  readonly estimatedBytes: number;
  readonly reports: number;
}

export interface TestMetricsRecorder extends AnalysisMetricsRecorder {
  snapshot(): AnalysisMetricAggregate[];
}

function metricKey(measurement: AnalysisMetricMeasurement): string {
  return JSON.stringify([
    measurement.name,
    measurement.provider ?? '',
    measurement.kind ?? '',
  ]);
}

export function metricCount(
  snapshot: readonly AnalysisMetricAggregate[],
  name: AnalysisMetricAggregate['name'],
  kind?: string,
): number {
  return snapshot
    .filter(
      (metric) =>
        metric.name === name && (kind === undefined || metric.kind === kind),
    )
    .reduce((total, metric) => total + metric.count, 0);
}

function aggregateMeasurement(
  current: AnalysisMetricAggregate | undefined,
  measurement: AnalysisMetricMeasurement,
): AnalysisMetricAggregate {
  return {
    count: (current?.count ?? 0) + (measurement.count ?? 1),
    durationMs: (current?.durationMs ?? 0) + (measurement.durationMs ?? 0),
    estimatedBytes:
      (current?.estimatedBytes ?? 0) + (measurement.estimatedBytes ?? 0),
    kind: measurement.kind,
    name: measurement.name,
    provider: measurement.provider,
    reports: (current?.reports ?? 0) + (measurement.reports ?? 1),
  };
}

function copyAndSortMeasurements(
  measurements: ReadonlyMap<string, AnalysisMetricAggregate>,
): AnalysisMetricAggregate[] {
  return measurements
    .values()
    .map((measurement) => ({ ...measurement }))
    .toArray()
    .sort((left, right) => compareCodeUnits(metricKey(left), metricKey(right)));
}

export function createTestMetricsRecorder(): TestMetricsRecorder {
  const measurements = new Map<string, AnalysisMetricAggregate>();

  return Object.freeze({
    record(measurement: AnalysisMetricMeasurement): void {
      const key = metricKey(measurement);
      measurements.set(
        key,
        aggregateMeasurement(measurements.get(key), measurement),
      );
    },
    snapshot(): AnalysisMetricAggregate[] {
      return copyAndSortMeasurements(measurements);
    },
  });
}
