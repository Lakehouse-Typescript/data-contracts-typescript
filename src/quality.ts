import { physicalName } from './model.ts';
import type { DataQuality, Diagnostic, SchemaObject, SchemaItemProperty } from './types.ts';

export interface QualityContext {
  object: SchemaObject;
  field?: SchemaItemProperty;
  rule: DataQuality;
  values: readonly unknown[];
  /** SQL text with object and property placeholders filled from physical names. */
  query?: string;
}

export type QualityEvaluator = (context: QualityContext) => number | boolean | undefined;

// Avro and Arrow can represent a small integer as bigint, while the rule uses a JSON number.
export function scalarKey(value: unknown): unknown {
  if (typeof value === 'bigint' && Number.isSafeInteger(Number(value))) return Number(value);
  return value ?? null;
}

// Group by content. Keys may be composite, nested or wider than a JS number.
export function valueKey(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(valueKey).join(',') + ']';
  if (value instanceof Map)
    return 'map{' + [...value].map(([key, item]) => valueKey(key) + ':' + valueKey(item)).sort().join(',') + '}';
  if (value && typeof value === 'object') {
    const row = value as Record<string, unknown>;
    return '{' + Object.keys(row).sort().map(key => JSON.stringify(key) + ':' + valueKey(row[key])).join(',') + '}';
  }
  return typeof value === 'bigint' ? String(value) : JSON.stringify(value ?? null);
}

function metricValue({ object, field, rule, values }: QualityContext): number {
  const args = rule.arguments ?? {};
  const metric = rule.metric;
  if (rule.unit && !['rows', 'percent'].includes(rule.unit))
    throw new Error(`Unsupported unit ${rule.unit} for ${metric}`);
  if (metric === 'rowCount') {
    if (field || rule.unit === 'percent') throw new Error('rowCount measures rows on a schema object');
    return values.length;
  }
  if (!field && metric !== 'duplicateValues') throw new Error(`${metric} requires a property`);
  let count = 0;
  switch (metric) {
    case 'nullValues':
      count = values.filter(item => item == null).length;
      break;
    case 'missingValues': {
      const missing = args.missingValues ?? [null, ''];
      if (!Array.isArray(missing)) throw new Error('Expected an array of missingValues');
      const markers = new Set(missing.map(scalarKey));
      count = values.filter(item => markers.has(scalarKey(item))).length;
      break;
    }
    case 'invalidValues': {
      const valid = args.validValues ?? field?.enum?.map(entry => entry.value);
      if (valid !== undefined && !Array.isArray(valid)) throw new Error('Expected an array of validValues');
      const pattern = typeof args.pattern === 'string' ? new RegExp(args.pattern, 'u') : undefined;
      if (!valid && !pattern) throw new Error('Supply validValues or a pattern for invalidValues');
      const allowed = valid && new Set(valid.map(scalarKey));
      count = values.filter(value => (allowed && !allowed.has(scalarKey(value))) ||
        (pattern && (typeof value !== 'string' || !pattern.test(value)))).length;
      break;
    }
    case 'duplicateValues': {
      let tuples = values;
      if (!field) {
        if (!Array.isArray(args.properties) || !args.properties.length)
          throw new Error('An object duplicateValues rule requires properties');
        const keys = args.properties.map(name => {
          const property = object.properties?.find(p => p.name === name);
          if (!property) throw new Error(`Unknown property ${name} in duplicateValues`);
          return physicalName(property);
        });
        tuples = values.map(row => keys.map(key =>
          row && typeof row === 'object' && Object.hasOwn(row, key) ? (row as Record<string, unknown>)[key] : null));
      }
      count = tuples.length - new Set(tuples.map(valueKey)).size;
      break;
    }
    default: throw new Error('Expected a library metric');
  }
  return rule.unit === 'percent' && values.length ? count * 100 / values.length : count;
}

function passes(rule: DataQuality, value: number | boolean): boolean {
  const between = ([low, high]: [number, number]) => typeof value === 'number' && value > low && value < high;
  return (!Object.hasOwn(rule, 'mustBe') || rule.mustBe === value)
    && (!Object.hasOwn(rule, 'mustNotBe') || rule.mustNotBe !== value)
    && (rule.mustBeGreaterThan === undefined || typeof value === 'number' && value > rule.mustBeGreaterThan)
    && (rule.mustBeGreaterOrEqualTo === undefined || typeof value === 'number' && value >= rule.mustBeGreaterOrEqualTo)
    && (rule.mustBeLessThan === undefined || typeof value === 'number' && value < rule.mustBeLessThan)
    && (rule.mustBeLessOrEqualTo === undefined || typeof value === 'number' && value <= rule.mustBeLessOrEqualTo)
    && (!rule.mustBeBetween || between(rule.mustBeBetween))
    && (!rule.mustNotBeBetween || typeof value === 'number' && !between(rule.mustNotBeBetween));
}

export interface QualityResult {
  issue?: Diagnostic;
  value?: boolean | number;
}

export function expectation(rule: DataQuality): string {
  return Object.entries(rule).filter(([key]) => key.startsWith('must'))
    .map(([key, value]) => key + ' ' + JSON.stringify(value)).join(' and ');
}

export function checkQuality(
  context: QualityContext,
  path: string,
  evaluate?: QualityEvaluator,
): QualityResult | undefined {
  const { rule } = context;
  if (rule.type === 'text' || (!rule.type && !rule.metric)) return;
  const label = rule.id ?? rule.name ?? rule.metric ?? rule.engine ?? 'SQL';
  let result;
  try {
    if (rule.type === 'sql') {
      const query = rule.query?.replace(/\$?\{(object|table|property|column)\}/g, (_, key) => {
        if (key === 'object' || key === 'table') return physicalName(context.object);
        const column = context.field?.physicalName ?? context.field?.name;
        if (!column) throw new Error('A property placeholder requires a named property');
        return column;
      });
      result = evaluate?.({ ...context, query });
    } else {
      result = rule.type === 'custom' ? evaluate?.(context) : metricValue(context);
    }
  } catch (error) {
    return { issue: { path, code: 'quality.evaluation', message: `${label} failed to run. ${error instanceof Error ? error.message : error}` } };
  }
  if (result === undefined)
    return { issue: { path, code: 'quality.skipped', severity: 'warning', message: `Supply an evaluator for ${label}` } };
  if (typeof result !== 'boolean' && !Number.isFinite(result))
    return { issue: { path, code: 'quality.evaluation', message: `${label} requires a finite number or boolean` } };
  if (rule.type === 'custom' ? result === true : passes(rule, result)) {
    return { value: result };
  }
  const severity = rule.severity === 'warning' || rule.severity === 'info' ? rule.severity : 'error';
  return { value: result, issue: { path, code: 'quality.failed', severity,
    message: `${label} measured ${result}${rule.unit === 'percent' ? '%' : ''}, expected ${expectation(rule) || 'true'}` } };
}
