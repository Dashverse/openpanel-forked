// Filter, breakdown and property names come from the caller and are written
// into ClickHouse SQL as identifiers or map keys, so they cannot be passed as
// bound values. These rules are the only thing keeping a name from becoming
// SQL. Values are a different matter: they always go through sqlstring.escape.

// `path`, `profile.email`, `has_profile`: a column, optionally table-qualified.
const COLUMN_NAME = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*$/;

// A property key is written as a quoted map key (`properties['key']`, escaped)
// and as a backtick identifier (`profile.\`properties.key\``, not escapable in
// every place it is built), so the key may hold anything but a backtick, a
// backslash or a control character.
// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it rejects
const PROPERTY_KEY = /^[^`\\\u0000-\u001f]+$/;
const PROPERTY_PREFIX = /^(?:profile\.)?properties\./;

const COHORT_ID = /^[A-Za-z0-9_-]+$/;

export function isSafePropertyKey(key: string): boolean {
  return PROPERTY_KEY.test(key);
}

export function isSafePropertyName(name: string): boolean {
  if (typeof name !== 'string') return false;
  const prefix = name.match(PROPERTY_PREFIX);
  if (prefix) return isSafePropertyKey(name.slice(prefix[0].length));
  if (name.startsWith('cohort:')) return COHORT_ID.test(name.slice(7));
  return COLUMN_NAME.test(name);
}

// A caller sent a name these rules refuse: a bad request, not a server fault.
// `statusCode` is what Fastify's error handler reads; tRPC maps the class.
export class InvalidPropertyNameError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'InvalidPropertyNameError';
  }
}

function invalid(kind: string, value: unknown): InvalidPropertyNameError {
  return new InvalidPropertyNameError(
    `Invalid ${kind}: ${JSON.stringify(String(value).slice(0, 100))}`,
  );
}

export function assertSafePropertyName(name: string): string {
  if (!isSafePropertyName(name)) throw invalid('property name', name);
  return name;
}

export function assertSafeCohortId(cohortId: string): string {
  if (typeof cohortId !== 'string' || !COHORT_ID.test(cohortId)) {
    throw invalid('cohort id', cohortId);
  }
  return cohortId;
}
