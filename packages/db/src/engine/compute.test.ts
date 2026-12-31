import { describe, expect, it } from 'vitest';
import { compute } from './compute';
import type { ConcreteSeries } from './types';

function eventSeries(index: number, counts: number[]): ConcreteSeries {
  return {
    id: `event-${index}`,
    definitionId: `event-${index}`,
    definitionIndex: index,
    name: [`event-${index}`],
    context: { filters: [] },
    data: counts.map((count, i) => ({
      date: `2026-01-0${i + 1}`,
      count,
      total_count: 100 * (index + 1),
    })),
    definition: {
      type: 'event',
      id: `event-${index}`,
      name: `event-${index}`,
      segment: 'event',
      filters: [],
    },
  };
}

function computeFormula(formula: string) {
  const series = [eventSeries(0, [10, 20]), eventSeries(1, [5, 4])];
  const definitions = [
    { type: 'event' as const },
    { type: 'event' as const },
    { type: 'formula' as const, id: 'f', formula },
  ];
  return compute(series, definitions).find((s) => s.definitionIndex === 2)!;
}

describe('compute formulas', () => {
  it('computes arithmetic formulas per date and for total_count', () => {
    const result = computeFormula('A/B*100');
    expect(result.data).toEqual([
      { date: '2026-01-01', count: 200, total_count: 50 },
      { date: '2026-01-02', count: 500, total_count: 50 },
    ]);
  });

  it('returns zero counts for unsupported formulas', () => {
    const result = computeFormula('sqrt(A)');
    expect(result.data).toEqual([
      { date: '2026-01-01', count: 0, total_count: undefined },
      { date: '2026-01-02', count: 0, total_count: undefined },
    ]);
  });
});
