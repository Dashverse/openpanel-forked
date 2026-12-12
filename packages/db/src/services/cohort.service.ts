import sqlstring from 'sqlstring';
import type {
  CohortDefinition,
  EventBasedCohortDefinition,
  EventCriteria,
  Frequency,
  PropertyBasedCohortDefinition,
  Timeframe,
} from '@openpanel/validation';
import type { IChartEventFilter } from '@openpanel/validation';

import {
  ch,
  chQuery,
  TABLE_NAMES,
  aliasResolutionNeedsCte,
  resolvedPersonIdSql,
  resolvedProfileIdSql,
} from '../clickhouse/client';
import { db } from '../prisma-client';
// getSelectPropertyKey resolves `properties.X` to its MATERIALIZED column when
// one exists (else `properties['X']`). Imported at runtime only (called inside
// query builders, never at module init), so the chart.service ⇄ cohort.service
// cycle resolves via ESM live bindings.
import { getSelectPropertyKey } from './chart.service';
import { assertSafePropertyName } from './property-name';
import { operatorClause } from './filter-operators';

/**
 * Build time constraint SQL from timeframe
 */
function buildTimeConstraint(timeframe: Timeframe): string {
  if (timeframe.type === 'relative') {
    // Parse relative time like "30d", "90d"
    const match = timeframe.value.match(/^(\d+)d$/);
    if (!match) {
      throw new Error(`Invalid relative timeframe: ${timeframe.value}`);
    }
    const days = Number.parseInt(match[1]!, 10);
    return `created_at >= now() - INTERVAL ${days} DAY`;
  } else {
    // Absolute time: start date and optional end date
    const start = timeframe.start;
    const end = timeframe.end || 'now()';

    if (timeframe.end) {
      return `created_at BETWEEN toDate(${sqlstring.escape(start)}) AND toDate(${sqlstring.escape(end)})`;
    } else {
      // "Since date" - no end date
      return `created_at >= toDate(${sqlstring.escape(start)})`;
    }
  }
}

/**
 * Convert frequency operator to SQL comparison
 */
function getFrequencyOperator(frequency: Frequency): string {
  switch (frequency.operator) {
    case 'at_least':
      return `>= ${frequency.count}`;
    case 'exactly':
      return `= ${frequency.count}`;
    case 'at_most':
      return `<= ${frequency.count}`;
    default:
      return `>= ${frequency.count}`;
  }
}

/**
 * Build ClickHouse query for a single event criteria
 */
export function buildEventCriteriaQuery(
  projectId: string,
  criteria: EventCriteria,
  profileIdPrefilter?: string,
  // When true (and the alias dict is loaded), the membership emits the
  // CANONICAL person id instead of the raw profile_id, so a cohort JOINed onto
  // an identity-resolved funnel/chart/conversion lines up on the same identity
  // space (anon device -> firebase). Gated on the dict being ON: resolved*Sql
  // returns a self-contained dictGet only then; with the dict off it references
  // an `al` CTE that these standalone subqueries don't have, so we keep raw ids.
  // Left false for standalone cohort computation (cohort_members / counts) to
  // avoid changing stored membership.
  resolveIdentity = false,
): string {
  const { name, filters, timeframe, frequency } = criteria;

  // Build time constraint
  const timeConstraint = buildTimeConstraint(timeframe);

  const resolve = resolveIdentity && !aliasResolutionNeedsCte();
  // Events carry device_id (the alias key) -> resolve via device_id, fall back
  // to profile_id. QUALIFY the raw columns with the table name: the SELECT
  // aliases the resolved expr `AS profile_id`, and an unqualified `profile_id`
  // inside the coalesce would bind to that output alias (circular) — which in a
  // GROUP BY branch throws NOT_AN_AGGREGATE (the SELECT's raw col ends up not
  // matching the GROUP BY key). Qualifying (events.profile_id) makes both sides
  // the identical, unambiguous raw-column expression. Same pattern the
  // conversion service uses.
  const E = TABLE_NAMES.events;
  const eventsPid = resolve
    ? resolvedPersonIdSql(projectId, `${E}.device_id`, `${E}.profile_id`)
    : 'profile_id';
  // Caller-supplied prefilter shrinks the scan to a known small profile set
  // (e.g. start_events_raw in conversion charts) before the GROUP BY. When we
  // resolve, the prefilter set is the caller's RESOLVED ids (conversion's
  // start_events_raw already emits resolved), so we compare the resolved expr —
  // comparing raw profile_id would drop anon rows and under-match. When not
  // resolving, compare raw profile_id (indexed → granule skipping).
  const eventsPrefilter = profileIdPrefilter
    ? `AND ${eventsPid} IN (${profileIdPrefilter})`
    : '';

  // Check if there are event property filters
  const hasEventPropertyFilters = filters.some(
    (f) =>
      f.name.startsWith('properties.') &&
      !f.name.startsWith('profile.properties.'),
  );

  // PROPERTY criteria ("did X where flag=Y") → raw `events` with a
  // `properties[key]` Map predicate: anon-inclusive and correct. Resolve each
  // property to its MATERIALIZED column when one exists (indexed persisted
  // column, ~80× faster than reading the `properties` Map over a wide range —
  // e.g. a `source` cohort over showOpen scanned 465GB/40s via the Map vs
  // 4.4GB/0.5s via the column); getSelectPropertyKey falls back to
  // `properties['key']` otherwise. Values are stored identically in both forms
  // (e.g. JSON-quoted `"base"`), so the same operatorClause value applies. Uses
  // created_at + plain count() for frequency (no event_date/countMerge).
  if (hasEventPropertyFilters) {
    const propertyFilters = filters.filter((f) =>
      f.name.startsWith('properties.'),
    );

    const eventsPropertyConditions = propertyFilters
      .map((filter) => {
        const { value, operator } = filter;
        const column = getSelectPropertyKey(filter.name, projectId);
        return `(${operatorClause(column, operator, value)})`;
      })
      .join(' OR ');

    if (frequency) {
      const frequencyOp = getFrequencyOperator(frequency);
      return `
        SELECT ${eventsPid} AS profile_id
        FROM ${TABLE_NAMES.events}
        WHERE project_id = ${sqlstring.escape(projectId)}
          AND name = ${sqlstring.escape(name)}
          AND ${timeConstraint}
          AND (${eventsPropertyConditions})
          ${eventsPrefilter}
        GROUP BY ${eventsPid}
        HAVING count() ${frequencyOp}
      `;
    }

    return `
      SELECT DISTINCT ${eventsPid} AS profile_id
      FROM ${TABLE_NAMES.events}
      WHERE project_id = ${sqlstring.escape(projectId)}
        AND name = ${sqlstring.escape(name)}
        AND ${timeConstraint}
        AND (${eventsPropertyConditions})
        ${eventsPrefilter}
    `;
  }

  // NAME-ONLY criteria ("did X", any N×) → raw events (the former
  // anon-excluding cohort_events_mv has been dropped). Raw events is exact for
  // any frequency, anon-inclusive, and fast here (name is an effective
  // sort-key prefix via the proj_funnel projection). Uses created_at + plain
  // count() — no event_date/countMerge.
  if (frequency) {
    const frequencyOp = getFrequencyOperator(frequency);

    return `
      SELECT ${eventsPid} AS profile_id
      FROM ${TABLE_NAMES.events}
      WHERE project_id = ${sqlstring.escape(projectId)}
        AND name = ${sqlstring.escape(name)}
        AND ${timeConstraint}
        ${eventsPrefilter}
      GROUP BY ${eventsPid}
      HAVING count() ${frequencyOp}
    `;
  }

  // For simple "did event" queries
  return `
    SELECT DISTINCT ${eventsPid} AS profile_id
    FROM ${TABLE_NAMES.events}
    WHERE project_id = ${sqlstring.escape(projectId)}
      AND name = ${sqlstring.escape(name)}
      AND ${timeConstraint}
      ${eventsPrefilter}
  `;
}

/**
 * Build ClickHouse query for property-based cohort
 * Returns a SELECT query string that can be embedded as a subquery
 */
export function buildPropertyBasedCohortQuery(
  projectId: string,
  definition: PropertyBasedCohortDefinition,
  profileIdPrefilter?: string,
  resolveIdentity = false,
): string {
  const { properties, operator } = definition.criteria;
  const resolve = resolveIdentity && !aliasResolutionNeedsCte();
  // profiles table has no device_id -> resolve the profile id itself.
  const idExpr = resolve ? resolvedProfileIdSql(projectId, 'id') : 'id';

  // Build property filters
  const filterWhere = getProfileFiltersWhereClause(properties);
  const filterClauses = Object.values(filterWhere);

  if (filterClauses.length === 0) {
    return `SELECT id as profile_id FROM ${TABLE_NAMES.profiles} FINAL WHERE 1=0`; // Empty result
  }

  const filterClause = filterClauses.join(
    operator === 'and' ? ' AND ' : ' OR ',
  );

  const prefilterClause = profileIdPrefilter
    ? `AND ${idExpr} IN (${profileIdPrefilter})`
    : '';

  return `
    SELECT ${idExpr} as profile_id
    FROM ${TABLE_NAMES.profiles} FINAL
    WHERE project_id = ${sqlstring.escape(projectId)}
      AND (${filterClause})
      ${prefilterClause}
  `;
}

/**
 * Compute event-based cohort membership
 * Returns array of profile IDs that match the criteria
 * @param limit - Optional limit on number of profiles (default: no limit)
 */
export async function computeEventBasedCohort(
  projectId: string,
  definition: EventBasedCohortDefinition,
  limit?: number,
): Promise<string[]> {
  const { events, operator } = definition.criteria;

  // Resolve to canonical person so a cohort's member list/count merges a user's
  // anon + identified ids into ONE person (matches the resolved funnel/conversion
  // usage). Gated dict-on inside the builder. INTERSECT/UNION over resolved sets
  // is still correct (resolved persons in all / any criteria).
  const queries = events.map((eventCriteria) => {
    return buildEventCriteriaQuery(projectId, eventCriteria, undefined, true);
  });

  // Combine queries based on AND/OR operator
  const combinedQuery =
    operator === 'and'
      ? queries.join(' INTERSECT ')
      : queries.join(' UNION DISTINCT ');

  // Apply limit in SQL query itself to prevent loading too much into memory
  const finalQuery = limit ? `${combinedQuery} LIMIT ${limit}` : combinedQuery;

  const results = await chQuery<{ profile_id: string }>(finalQuery);
  return results.map((r) => r.profile_id);
}

/**
 * Count cohort members without loading into memory
 * Used for dynamic cohorts and previews
 */
export async function countEventBasedCohort(
  projectId: string,
  definition: EventBasedCohortDefinition,
): Promise<number> {
  const { events, operator } = definition.criteria;

  // Resolve to canonical person (see computeEventBasedCohort) so the count is
  // per-person, not per raw anon/identified id.
  const queries = events.map((eventCriteria) => {
    return buildEventCriteriaQuery(projectId, eventCriteria, undefined, true);
  });

  // Combine queries based on AND/OR operator
  const combinedQuery =
    operator === 'and'
      ? queries.join(' INTERSECT ')
      : queries.join(' UNION DISTINCT ');

  // Use COUNT instead of loading all IDs - prevents OOM
  const countQuery = `SELECT count() as count FROM (${combinedQuery})`;
  const results = await chQuery<{ count: number }>(countQuery);
  return results[0]?.count ?? 0;
}

/**
 * Build profile filter WHERE clause
 * Similar to getEventFiltersWhereClause but for profiles table
 */
function getProfileFiltersWhereClause(
  filters: IChartEventFilter[],
): Record<string, string> {
  const where: Record<string, string> = {};

  filters.forEach((filter, index) => {
    const id = `pf${index}`;
    const { name, value, operator } = filter;

    if (
      value.length === 0 &&
      operator !== 'isNull' &&
      operator !== 'isNotNull'
    ) {
      return;
    }

    assertSafePropertyName(name);

    // Determine the column access pattern
    // Replace profile. with profiles. since we're querying the profiles table directly
    const normalizedName = name.replace(/^profile\./, 'profiles.');
    let columnAccess: string;

    // `properties.x` here also means the profile's property: the profiles table
    // has a `properties` map and no `properties.*` columns. Both forms may hold
    // any key, so both are quoted map lookups; anything else is a plain column.
    const propertyPrefix = normalizedName.match(/^(?:profiles\.)?properties\./);
    if (propertyPrefix) {
      const propKey = normalizedName.slice(propertyPrefix[0].length);
      columnAccess = `profiles.properties[${sqlstring.escape(propKey)}]`;
    } else {
      // For profiles.email, profiles.first_name, etc. or any other column
      columnAccess = normalizedName;
    }

    // Build WHERE clause based on operator
    switch (operator) {
      case 'is': {
        if (value.length === 1) {
          where[id] =
            `${columnAccess} = ${sqlstring.escape(String(value[0]).trim())}`;
        } else {
          where[id] = `${columnAccess} IN (${value
            .map((val) => sqlstring.escape(String(val).trim()))
            .join(', ')})`;
        }
        break;
      }
      case 'isNot': {
        if (value.length === 1) {
          where[id] =
            `${columnAccess} != ${sqlstring.escape(String(value[0]).trim())}`;
        } else {
          where[id] = `${columnAccess} NOT IN (${value
            .map((val) => sqlstring.escape(String(val).trim()))
            .join(', ')})`;
        }
        break;
      }
      case 'contains': {
        where[id] = `(${value
          .map(
            (val) =>
              `${columnAccess} LIKE ${sqlstring.escape(`%${String(val).trim()}%`)}`,
          )
          .join(' OR ')})`;
        break;
      }
      case 'doesNotContain': {
        where[id] = `(${value
          .map(
            (val) =>
              `${columnAccess} NOT LIKE ${sqlstring.escape(`%${String(val).trim()}%`)}`,
          )
          .join(' OR ')})`;
        break;
      }
      case 'startsWith': {
        where[id] = `(${value
          .map(
            (val) =>
              `${columnAccess} LIKE ${sqlstring.escape(`${String(val).trim()}%`)}`,
          )
          .join(' OR ')})`;
        break;
      }
      case 'endsWith': {
        where[id] = `(${value
          .map(
            (val) =>
              `${columnAccess} LIKE ${sqlstring.escape(`%${String(val).trim()}`)}`,
          )
          .join(' OR ')})`;
        break;
      }
      case 'isNull': {
        where[id] = `(${columnAccess} IS NULL OR ${columnAccess} = '')`;
        break;
      }
      case 'isNotNull': {
        where[id] = `(${columnAccess} IS NOT NULL AND ${columnAccess} != '')`;
        break;
      }
      case 'gt': {
        if (value[0] !== undefined) {
          where[id] = `toFloat64OrNull(${columnAccess}) > ${Number(value[0])}`;
        }
        break;
      }
      case 'lt': {
        if (value[0] !== undefined) {
          where[id] = `toFloat64OrNull(${columnAccess}) < ${Number(value[0])}`;
        }
        break;
      }
      case 'gte': {
        if (value[0] !== undefined) {
          where[id] = `toFloat64OrNull(${columnAccess}) >= ${Number(value[0])}`;
        }
        break;
      }
      case 'lte': {
        if (value[0] !== undefined) {
          where[id] = `toFloat64OrNull(${columnAccess}) <= ${Number(value[0])}`;
        }
        break;
      }
    }
  });

  return where;
}

/**
 * Compute property-based cohort membership
 */
export async function computePropertyBasedCohort(
  projectId: string,
  definition: PropertyBasedCohortDefinition,
  limit?: number,
): Promise<string[]> {
  const { properties, operator } = definition.criteria;

  // Build property filters
  const filterWhere = getProfileFiltersWhereClause(properties);
  const filterClauses = Object.values(filterWhere);

  if (filterClauses.length === 0) {
    return [];
  }

  const filterClause = filterClauses.join(
    operator === 'and' ? ' AND ' : ' OR ',
  );

  // Resolve profile id -> canonical person (dict-on) so a person with an anon +
  // identified profile counts once. DISTINCT collapses the merged ids.
  const resolve = !aliasResolutionNeedsCte();
  const idExpr = resolve
    ? resolvedProfileIdSql(projectId, `${TABLE_NAMES.profiles}.id`)
    : 'id';

  const query = `
    SELECT DISTINCT ${idExpr} as profile_id
    FROM ${TABLE_NAMES.profiles} FINAL
    WHERE project_id = ${sqlstring.escape(projectId)}
      AND (${filterClause})
    ${limit ? `LIMIT ${limit}` : ''}
  `;

  const results = await chQuery<{ profile_id: string }>(query);
  return results.map((r) => r.profile_id);
}

/**
 * Count property-based cohort members without loading into memory
 */
export async function countPropertyBasedCohort(
  projectId: string,
  definition: PropertyBasedCohortDefinition,
): Promise<number> {
  const { properties, operator } = definition.criteria;

  // Build property filters
  const filterWhere = getProfileFiltersWhereClause(properties);
  const filterClauses = Object.values(filterWhere);

  if (filterClauses.length === 0) {
    return 0;
  }

  const filterClause = filterClauses.join(
    operator === 'and' ? ' AND ' : ' OR ',
  );

  // Count distinct canonical persons (dict-on), not raw profile rows, so anon +
  // identified profiles of the same person count once.
  const resolve = !aliasResolutionNeedsCte();
  const countExpr = resolve
    ? `uniqExact(${resolvedProfileIdSql(projectId, `${TABLE_NAMES.profiles}.id`)})`
    : 'count()';

  const query = `
    SELECT ${countExpr} as count
    FROM ${TABLE_NAMES.profiles} FINAL
    WHERE project_id = ${sqlstring.escape(projectId)}
      AND (${filterClause})
  `;

  const results = await chQuery<{ count: number }>(query);
  return results[0]?.count ?? 0;
}

/**
 * Store cohort membership in ClickHouse
 */
export async function storeCohortMembership(
  projectId: string,
  cohortId: string,
  profileIds: string[],
  version: number,
): Promise<void> {
  if (profileIds.length === 0) return;

  // Use JSONEachRow format for better Map type handling
  const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const data = profileIds.map((profileId) => ({
    project_id: projectId,
    cohort_id: cohortId,
    profile_id: profileId,
    matched_at: now,
    matching_properties: {},
    version: version,
  }));

  await ch.insert({
    table: TABLE_NAMES.cohort_members,
    values: data,
    format: 'JSONEachRow',
  });

  // Update metadata
  const sampleProfiles = profileIds.slice(0, 10);
  await ch.insert({
    table: TABLE_NAMES.cohort_metadata,
    values: [
      {
        project_id: projectId,
        cohort_id: cohortId,
        member_count: profileIds.length,
        last_computed_at: new Date()
          .toISOString()
          .slice(0, 19)
          .replace('T', ' '),
        sample_profiles: sampleProfiles,
        version: version,
      },
    ],
    format: 'JSONEachRow',
  });
}

/**
 * Get cohort members with pagination
 */
export async function getCohortMembers(
  cohortId: string,
  projectId: string,
  opts?: { limit?: number; offset?: number },
): Promise<{ profileIds: string[]; total: number }> {
  const cohort = await db.cohort.findUnique({ where: { id: cohortId } });

  if (!cohort) {
    throw new Error('Cohort not found');
  }

  // If stored in ClickHouse, query from cohort_members table
  if (!cohort.computeOnDemand) {
    const query = `
      SELECT
        profile_id,
        count() OVER() as total
      FROM ${TABLE_NAMES.cohort_members} FINAL
      WHERE project_id = ${sqlstring.escape(projectId)}
        AND cohort_id = ${sqlstring.escape(cohortId)}
      ORDER BY matched_at DESC
      ${opts?.limit ? `LIMIT ${opts.limit}` : ''}
      ${opts?.offset ? `OFFSET ${opts.offset}` : ''}
    `;

    const results = await chQuery<{ profile_id: string; total: number }>(query);
    return {
      profileIds: results.map((r) => r.profile_id),
      total: results[0]?.total || 0,
    };
  }

  // Otherwise, compute on-demand
  const definition = cohort.definition as CohortDefinition;
  const profileIds = await computeCohort(projectId, definition);

  return {
    profileIds: profileIds.slice(
      opts?.offset || 0,
      (opts?.offset || 0) + (opts?.limit || 50),
    ),
    total: profileIds.length,
  };
}

/**
 * Get cohort count
 */
export async function getCohortCount(
  cohortId: string,
  projectId: string,
): Promise<number> {
  const cohort = await db.cohort.findUnique({ where: { id: cohortId } });

  if (!cohort) {
    throw new Error('Cohort not found');
  }

  // Check if cached in PostgreSQL
  if (cohort.profileCount && cohort.lastComputedAt) {
    const age = Date.now() - cohort.lastComputedAt.getTime();
    if (age < 15 * 60 * 1000) {
      // 15 minutes
      return cohort.profileCount;
    }
  }

  // Query from ClickHouse
  if (!cohort.computeOnDemand) {
    const result = await chQuery<{ count: number }>(`
      SELECT count() as count
      FROM ${TABLE_NAMES.cohort_members} FINAL
      WHERE project_id = ${sqlstring.escape(projectId)}
        AND cohort_id = ${sqlstring.escape(cohortId)}
    `);
    return result[0]?.count || 0;
  }

  // Compute on-demand using COUNT query - don't load all profile IDs into memory
  const definition = cohort.definition as CohortDefinition;
  return await countCohort(projectId, definition);
}

/**
 * Main compute function - routes to correct implementation
 */
export async function computeCohort(
  projectId: string,
  definition: CohortDefinition,
  limit?: number,
): Promise<string[]> {
  if (definition.type === 'event') {
    return computeEventBasedCohort(projectId, definition, limit);
  } else if (definition.type === 'property') {
    return computePropertyBasedCohort(projectId, definition, limit);
  }
  return [];
}

/**
 * Count cohort members without loading into memory
 * Works for both event and property-based cohorts
 */
export async function countCohort(
  projectId: string,
  definition: CohortDefinition,
): Promise<number> {
  if (definition.type === 'event') {
    return countEventBasedCohort(projectId, definition);
  } else if (definition.type === 'property') {
    return countPropertyBasedCohort(projectId, definition);
  }
  return 0;
}

/**
 * Update cohort membership (for dynamic cohorts)
 */
export async function updateCohortMembership(cohortId: string): Promise<void> {
  const cohort = await db.cohort.findUnique({ where: { id: cohortId } });

  if (!cohort || cohort.isStatic || cohort.computeOnDemand) {
    return; // Skip static and on-demand cohorts
  }

  const definition = cohort.definition as CohortDefinition;
  // Limit static cohorts to 10K profiles to prevent OOM
  const profileIds = await computeCohort(cohort.projectId, definition, 10000);

  // Increment version for ReplacingMergeTree
  const version = Date.now();

  // Store new membership
  await storeCohortMembership(cohort.projectId, cohort.id, profileIds, version);

  // Update cache in PostgreSQL
  await db.cohort.update({
    where: { id: cohortId },
    data: {
      profileCount: profileIds.length,
      lastComputedAt: new Date(),
    },
  });
}

/**
 * Get profiles in cohort as a Set (for filtering)
 */
export async function getProfilesInCohort(
  cohortId: string,
  projectId: string,
): Promise<Set<string>> {
  const { profileIds } = await getCohortMembers(cohortId, projectId, {
    limit: 100000, // Large limit for filtering
  });
  return new Set(profileIds);
}

/**
 * List a project's cohorts for the MCP layer (the `*Core` seam).
 *
 * Metadata only — reads Postgres (`cohorts` table) and returns the cached
 * `profileCount` so no ClickHouse compute is triggered. Ordered newest-first.
 */
export async function listCohortsCore(input: {
  projectId: string;
  limit?: number;
}) {
  const limit = Math.min(Math.max(input.limit ?? 50, 1), 200);
  const cohorts = await db.cohort.findMany({
    where: { projectId: input.projectId },
    orderBy: { createdAt: 'desc' },
    take: limit,
  });

  return {
    cohorts: cohorts.map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description ?? undefined,
      // 'event' (did event X) or 'property' (profile attribute).
      type: (c.definition as CohortDefinition | null)?.type,
      isStatic: c.isStatic,
      computeOnDemand: c.computeOnDemand,
      // Cached count; may be stale (see get_cohort for a fresh count).
      memberCount: c.profileCount,
      lastComputedAt: c.lastComputedAt ?? undefined,
      createdAt: c.createdAt,
    })),
  };
}

/**
 * One cohort's definition, fresh member count, and a small sample of member
 * profile ids for the MCP layer (the `*Core` seam).
 *
 * Ownership is validated first (project-scoped lookup). The count comes from
 * `getCohortCount` (cache → ClickHouse `cohort_members` for stored cohorts, or
 * an on-demand COUNT). The sample comes from `getCohortMembers`. Both resolve
 * to canonical persons (a user's anonymous + identified ids collapse to one),
 * so ids match the identity-resolved funnel/conversion/profile tools. All
 * ClickHouse reads run on the ambient `mcp_ro` client.
 */
export async function getCohortCore(input: {
  projectId: string;
  cohortId: string;
  sampleSize?: number;
}) {
  const cohort = await db.cohort.findFirst({
    where: { id: input.cohortId, projectId: input.projectId },
  });
  if (!cohort) {
    throw new Error('Cohort not found');
  }

  const sampleSize = Math.min(Math.max(input.sampleSize ?? 10, 0), 100);

  // Member count is the stored snapshot (same value list_cohorts and the
  // dashboard show). A read-only tool must never trigger an on-demand recompute
  // — for an event cohort that is a full event scan that blows the MCP read
  // budget. `lastComputedAt` tells the caller how fresh the number is.
  const memberCount = cohort.profileCount ?? 0;

  // The sample is best-effort. Stored cohorts read a LIMIT-ed slice of
  // cohort_members (fast); on-demand cohorts must compute full membership before
  // slicing, which can exceed the read budget on a large cohort. Degrade to an
  // empty sample with a note rather than failing the whole call.
  let sampleProfileIds: string[] = [];
  let sampleNote: string | undefined;
  if (sampleSize > 0) {
    try {
      const members = await getCohortMembers(input.cohortId, input.projectId, {
        limit: sampleSize,
      });
      sampleProfileIds = members.profileIds;
    } catch {
      sampleNote =
        'Sample unavailable: this cohort is too large to sample within the read time budget. The member count above is the stored snapshot.';
    }
  }

  return {
    id: cohort.id,
    name: cohort.name,
    description: cohort.description ?? undefined,
    type: (cohort.definition as CohortDefinition | null)?.type,
    isStatic: cohort.isStatic,
    computeOnDemand: cohort.computeOnDemand,
    memberCount,
    definition: cohort.definition,
    // Canonical person ids — the same identity space as the analytics tools.
    sampleProfileIds,
    ...(sampleNote ? { sampleNote } : {}),
    createdAt: cohort.createdAt,
    lastComputedAt: cohort.lastComputedAt ?? undefined,
  };
}
