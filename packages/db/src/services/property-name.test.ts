import type { IChartEventFilter } from '@openpanel/validation';
import { describe, expect, it } from 'vitest';
import {
  getCohortAlias,
  getCohortCteName,
  getEventFiltersWhereClause,
  getSelectPropertyKey,
} from './chart.service';
import { zGetMetricsInput } from './overview.service';
import {
  InvalidPropertyNameError,
  assertSafePropertyName,
  isSafePropertyName,
} from './property-name';

const filter = (name: string, value = ['x']): IChartEventFilter => ({
  id: 'f',
  name,
  operator: 'is',
  value,
});

const UNSAFE_NAMES = [
  '1 OR 1',
  'path) OR (1',
  'path = path --',
  'path/**/',
  "path'",
  '',
  'properties.a`b',
  'properties.a\\b',
  'properties.a\nb',
  'profile.properties.a`) x',
  'cohort:a b',
  'cohort:',
];

describe('isSafePropertyName', () => {
  it.each([
    'path',
    'name',
    'has_profile',
    'entry_path',
    'profile.email',
    'profile.created_at',
    'properties.plan',
    'properties.utm source',
    'properties.items[*].name',
    "properties.it's",
    'profile.properties.$email',
    'cohort:clx12ab-34_cd',
  ])('accepts %j', (name) => {
    expect(isSafePropertyName(name)).toBe(true);
  });

  it.each(UNSAFE_NAMES)('rejects %j', (name) => {
    expect(isSafePropertyName(name)).toBe(false);
  });
});

describe('InvalidPropertyNameError', () => {
  it('is what a refused name throws, and carries a 400', () => {
    let error: unknown;
    try {
      assertSafePropertyName('path) OR (1');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(InvalidPropertyNameError);
    expect(error).toMatchObject({ statusCode: 400 });
    expect(() => getCohortAlias('x y')).toThrow(InvalidPropertyNameError);
  });
});

describe('getEventFiltersWhereClause', () => {
  it('builds column and property filters as before', () => {
    expect(
      getEventFiltersWhereClause([
        filter('path', ['/home']),
        filter('properties.plan', ['pro']),
      ]),
    ).toEqual({
      f0: "path = '/home'",
      f1: "properties['plan'] = 'pro'",
    });
  });

  it('quotes a property key that holds a quote', () => {
    expect(getEventFiltersWhereClause([filter("properties.it's")])).toEqual({
      f0: "properties['it\\'s'] = 'x'",
    });
  });

  it.each(UNSAFE_NAMES)('refuses the name %j', (name) => {
    expect(() => getEventFiltersWhereClause([filter(name)])).toThrow(
      /Invalid property name/,
    );
  });

  it('refuses an unsafe name on isNull, which takes no value', () => {
    expect(() =>
      getEventFiltersWhereClause([
        { ...filter('path) OR (1'), operator: 'isNull', value: [] },
      ]),
    ).toThrow(/Invalid property name/);
  });
});

describe('getSelectPropertyKey', () => {
  it('keeps its output for ordinary names', () => {
    expect(getSelectPropertyKey('path')).toBe('path');
    expect(getSelectPropertyKey('properties.plan')).toBe("properties['plan']");
    expect(getSelectPropertyKey('profile.properties.plan')).toBe(
      'profile.`properties.plan`',
    );
  });

  it.each(UNSAFE_NAMES)('refuses the name %j', (name) => {
    expect(() => getSelectPropertyKey(name)).toThrow(/Invalid property name/);
  });
});

describe('cohort ids', () => {
  it('keeps the alias and CTE name for an ordinary id', () => {
    expect(getCohortAlias('clx-12')).toBe('cohort_clx_12');
    expect(getCohortCteName('clx-12')).toBe('`cohort-clx-12`');
  });

  it('refuses an id that is not a plain id', () => {
    expect(() => getCohortAlias('x) OR (1')).toThrow(/Invalid cohort id/);
    expect(() => getCohortCteName('x`y')).toThrow(/Invalid cohort id/);
  });
});

describe('overview input', () => {
  const base = {
    projectId: 'p',
    startDate: '2026-01-01',
    endDate: '2026-01-02',
    range: '7d',
    interval: 'day',
  };

  it('accepts a dashboard filter', () => {
    const parsed = zGetMetricsInput.safeParse({
      ...base,
      filters: [filter('path', ['/home'])],
    });
    expect(parsed.success).toBe(true);
  });

  it('refuses a filter that is not a filter', () => {
    const parsed = zGetMetricsInput.safeParse({
      ...base,
      filters: [{ name: 'path' }],
    });
    expect(parsed.success).toBe(false);
  });
});
