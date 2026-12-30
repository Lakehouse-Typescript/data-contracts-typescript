import { assignCaseNames, lineageAssertion, lineageEvaluator, schemaAssertion, suppliedAssertions, type LineageAssertion } from './lineage.ts';
import { formatMatches } from './formats.ts';
import { prepareContract } from './core.ts';
import { physicalName, pointer, primaryKeys, selectObject } from './model.ts';
import { checkQuality, scalarKey, valueKey, type QualityEvaluator } from './quality.ts';
import type { DataContract, Diagnostic, LogicalTypeOptions, SchemaItemProperty, SchemaObject } from './types.ts';

export type { LineageAssertion } from './lineage.ts';
export type { QualityContext, QualityEvaluator } from './quality.ts';

export interface RowOptions {
  object?: string;
  /** Reject extra fields in objects with a declared property list. */
  closed?: boolean;
  evaluate?: QualityEvaluator;
}

interface Sample {
  path: string;
  value: unknown;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function timeParts(input: string, type: string) {
  if (type === 'date') return { seconds: Date.parse(input), fraction: '' };
  const time = type === 'time' ? '1970-01-01T' + input : input;
  // Compare the fractional digits separately. Date.parse drops digits after milliseconds.
  const parts = /^(.*?:\d\d:\d\d)(?:\.(\d+))?([zZ]|[+-]\d\d(?::?\d\d)?)?$/.exec(time);
  if (!parts) return { seconds: NaN, fraction: '' };
  const zone = parts[3] ?? 'Z';
  return {
    seconds: Date.parse(parts[1] + (zone.length === 3 ? zone + ':00' : zone)),
    fraction: (parts[2] ?? '').replace(/0+$/, ''),
  };
}

function inRange(value: number | bigint | string, options: LogicalTypeOptions, type: string): boolean {
  if (options.minimum === undefined && options.maximum === undefined &&
      options.exclusiveMinimum === undefined && options.exclusiveMaximum === undefined) return true;
  const time = typeof value === 'string' ? timeParts(value, type) : undefined;
  function compare(limit: number | string) {
    if (time && typeof limit === 'string') {
      const boundary = timeParts(limit, type);
      if (time.seconds !== boundary.seconds) return time.seconds - boundary.seconds;
      return time.fraction < boundary.fraction ? -1 : time.fraction > boundary.fraction ? 1 : 0;
    }
    return value < limit ? -1 : value > limit ? 1 : 0;
  }
  return (options.minimum === undefined || compare(options.minimum) >= 0)
    && (options.maximum === undefined || compare(options.maximum) <= 0)
    && (options.exclusiveMinimum === undefined || compare(options.exclusiveMinimum) > 0)
    && (options.exclusiveMaximum === undefined || compare(options.exclusiveMaximum) < 0);
}

function integerFits(value: unknown, format?: string) {
  if (typeof value !== 'bigint' && (typeof value !== 'number' || !Number.isSafeInteger(value))) return false;
  if (!format) return true;
  if (typeof value === 'number' && format === 'i64') return true;
  if (typeof value === 'number' && format === 'i32') return value >= -2147483648 && value <= 2147483647;
  const bits = Number(format.slice(1));
  const convert = format.startsWith('u') ? BigInt.asUintN : BigInt.asIntN;
  const n = BigInt(value);
  return convert(bits, n) === n;
}

function validVector(value: unknown, options: LogicalTypeOptions) {
  if (!Array.isArray(value) || value.length !== options.dimensions) return false;
  for (const element of value) {
    if (!Number.isFinite(element)) return false;
    if (options.elementType === 'binary' && element !== 0 && element !== 1) return false;
    if (options.elementType === 'int8' && !integerFits(element, 'i8')) return false;
    if (options.elementType === 'uint8' && !integerFits(element, 'u8')) return false;
  }
  return !options.normalized || Math.abs(value.reduce((sum, x) => sum + x * x, 0) - 1) < 1e-5;
}

function validScalar(value: unknown, field: SchemaItemProperty, pattern?: RegExp): boolean {
  const type = field.logicalType;
  const options = field.logicalTypeOptions ?? {};
  switch (type) {
    case 'boolean': return typeof value === 'boolean';
    case 'string': {
      if (typeof value !== 'string') return false;
      if (options.minLength !== undefined || options.maxLength !== undefined) {
        const length = [...value].length;
        if (length < (options.minLength ?? 0) || length > (options.maxLength ?? Infinity)) return false;
      }
      return (!pattern || pattern.test(value)) && (!options.format || formatMatches(options.format, value));
    }
    case 'date': case 'time': case 'timestamp': {
      const format = type === 'timestamp' ? 'date-time' : type;
      return typeof value === 'string' && formatMatches(type !== 'date' && !options.timezone ? 'iso-' + format : format, value)
        && inRange(value, options, type);
    }
    case 'integer': case 'number': {
      if (typeof value !== 'number' && typeof value !== 'bigint') return false;
      if (type === 'integer' ? !integerFits(value, options.format) : !Number.isFinite(value)) return false;
      if (options.format === 'f32' && !Number.isFinite(Math.fround(Number(value)))) return false;
      if (options.multipleOf) {
        if (typeof value === 'bigint' && Number.isInteger(options.multipleOf)) {
          if (value % BigInt(options.multipleOf)) return false;
        } else {
          const ratio = Number(value) / options.multipleOf;
          if (Math.abs(ratio - Math.round(ratio)) > 1e-10) return false;
        }
      }
      return inRange(value, options, type);
    }
    case 'vector': return validVector(value, options);
    default: return true;
  }
}

/** Read JSON integer fields from their original tokens before checking keys and ranges. */
export function validateJsonRows(contract: DataContract, text: string, options: RowOptions = {}): Diagnostic[] {
  const wide = new WeakMap<object, Map<string, bigint>>();
  let hasWide = false;
  const rows: unknown = JSON.parse(text, function (this: object, key: string, value: unknown, context?: { source?: string }) {
    if (typeof value === 'number' && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source)) {
      const fields = wide.get(this) ?? new Map<string, bigint>();
      fields.set(key, BigInt(context.source));
      wide.set(this, fields);
      hasWide = true;
    }
    return value;
  });
  if (!Array.isArray(rows)) throw new Error('Expected a JSON array of rows');
  const prepared = prepareContract(contract);
  const object = selectObject(prepared, options.object);
  if (hasWide) {
    // Preserve ordinary JSON number semantics for measurements and untyped fields.
    function restore(parent: object, key: string, field: SchemaItemProperty) {
      if (!Object.hasOwn(parent, key)) return;
      const row = parent as Record<string, unknown>;
      if (field.logicalType === 'integer') {
        const exact = wide.get(parent)?.get(key);
        if (exact !== undefined) row[key] = exact;
        return;
      }
      const value = row[key];
      if (Array.isArray(value) && field.items) {
        for (let i = 0; i < value.length; i++) restore(value, String(i), field.items);
      } else if (record(value)) {
        if (field.map) for (const name of Object.keys(value)) restore(value, name, field.map.value);
        for (const child of field.properties ?? []) restore(value, physicalName(child), child);
      }
    }
    for (const row of rows) if (record(row)) {
      for (const child of object.properties ?? []) restore(row, physicalName(child), child);
    }
  }
  return validatePrepared(prepared, object, rows, options);
}

/** Validate physical rows against one object, including nested fields and batch-level quality rules. */
export function validateRows(contract: DataContract, rows: readonly unknown[], options: RowOptions = {}): Diagnostic[] {
  const prepared = prepareContract(contract);
  return validatePrepared(prepared, selectObject(prepared, options.object), rows, options);
}

export interface LineageOptions extends RowOptions {
  namespace: string;
  /** Additional checks on this snapshot, keyed by physical column and test case name. */
  assertions?: readonly LineageAssertion[];
  /** Dataset snapshot or revision, independent of the contract version. */
  version?: string;
}

export interface LineageInput {
  namespace: string;
  name: string;
  fields: { name: string; type?: string; description?: string }[];
  version?: string;
  rowCount: number;
  quality: { assertions: LineageAssertion[] };
}

/** Validate once and pass the input directly to OpenLineage createDatasetLineage. */
export function toOpenLineage(contract: DataContract, rows: readonly unknown[], options: LineageOptions) {
  const { namespace, version } = options;
  if (typeof namespace !== 'string' || !namespace.trim()) {
    throw new TypeError('Expected a dataset namespace');
  }
  if (version !== undefined && (typeof version !== 'string' || !version.trim())) {
    throw new TypeError('Expected a dataset version as text');
  }
  const prepared = prepareContract(contract);
  const object = selectObject(prepared, options.object);
  const name = physicalName(object);
  if (!name.trim()) {
    throw new TypeError('Expected a dataset name');
  }
  const fields = (object.properties ?? []).map(field => ({
    name: physicalName(field),
    ...(field.physicalType && { type: field.physicalType }),
    ...(field.description && { description: field.description }),
  }));
  if (fields.some(field => !field.name.trim()) || new Set(fields.map(field => field.name)).size !== fields.length) {
    throw new TypeError('Expected distinct nonempty physical field names');
  }
  const supplied = options.assertions === undefined ? [] :
    suppliedAssertions(options.assertions, fields.map(field => field.name));
  const assertions: LineageAssertion[] = [];
  const input: LineageInput = {
    namespace, name, fields, rowCount: rows.length,
    ...(version !== undefined && { version }), quality: { assertions },
  };
  const validation = options.evaluate ? { ...options, evaluate: lineageEvaluator(options.evaluate) } : options;
  const diagnostics = validatePrepared(prepared, object, rows, validation, assertions);
  assertions.unshift(schemaAssertion(diagnostics.filter(d => d.path.startsWith('/rows/')).length));
  assignCaseNames(assertions, supplied);
  return { input, diagnostics };
}

function validatePrepared(
  prepared: DataContract, object: SchemaObject, rows: readonly unknown[], options: RowOptions,
  assertions?: LineageAssertion[],
) {
  const diagnostics: Diagnostic[] = [];
  const base = '/schema/' + prepared.schema!.indexOf(object);
  const keys = primaryKeys(object).map(physicalName);
  const seenKeys = new Set<string>();
  function fail(path: string, code: string, message: string) {
    diagnostics.push({ path, code, message });
  }

  function check(field: SchemaItemProperty, samples: Sample[], schemaPath: string, root = false, property?: string, column?: string) {
    const limits = field.logicalTypeOptions ?? {};
    const seen = new Set<string>();
    const objects: Sample[] = [], items: Sample[] = [], mapKeys: Sample[] = [], mapValues: Sample[] = [];
    const pattern = limits.pattern === undefined ? undefined : new RegExp(limits.pattern, 'u');
    const type = field.logicalType ?? (field.properties ? 'object' : undefined);
    const allowed = field.enum && new Set<unknown>(field.enum.map(entry => entry.value));
    const declared = options.closed && field.properties ? new Set(field.properties.map(physicalName)) : undefined;
    const values: unknown[] | undefined = field.quality?.length ? [] : undefined;
    // Reuse the parent samples for sibling columns and escape each physical name once.
    const suffix = property === undefined ? '' : pointer('', property);
    for (const sample of samples) {
      const value = property === undefined ? sample.value : Object.hasOwn(sample.value as object, property)
        ? (sample.value as Record<string, unknown>)[property] : undefined;
      values?.push(value);
      const path = sample.path + suffix;
      if (value == null) {
        if (root || field.required || field.primaryKey) fail(path, 'required', 'Expected a non-null value');
        continue;
      }
      if (field.unique) {
        const key = valueKey(value);
        if (seen.has(key)) fail(path, 'unique', 'Duplicate value');
        seen.add(key);
      }
      if (allowed && !allowed.has(scalarKey(value)))
        fail(path, 'enum', 'Value falls outside the enumeration');
      if (type === 'object' && record(value)) {
        objects.push(property === undefined ? sample : { path, value });
        if (root && keys.length) {
          const tuple = keys.map(key => Object.hasOwn(value, key) ? value[key] : undefined);
          if (tuple.every(item => item != null)) {
            const id = valueKey(tuple);
            if (seenKeys.has(id)) fail(path, 'primaryKey', `Duplicate primary key (${keys.join(', ')})`);
            seenKeys.add(id);
          }
        }
        const names = declared || limits.minProperties || limits.maxProperties !== undefined ? Object.keys(value) : [];
        if (names.length < (limits.minProperties ?? 0) || names.length > (limits.maxProperties ?? Infinity))
          fail(path, 'properties', 'Object size outside the allowed range');
        for (const name of limits.required ?? []) {
          const child = field.properties?.find(p => p.name === name);
          const key = child ? physicalName(child) : name;
          if (!Object.hasOwn(value, key)) fail(pointer(path, key), 'required', 'Missing object property');
        }
        if (declared) {
          for (const name of names) {
            if (!declared.has(name))
              fail(pointer(path, name), 'extra', 'Unexpected property');
          }
        }
      } else if (type === 'array' && Array.isArray(value)) {
        if (value.length < (limits.minItems ?? 0) || value.length > (limits.maxItems ?? Infinity))
          fail(path, 'items', 'Array size outside the allowed range');
        if (limits.uniqueItems && new Set(value.map(valueKey)).size !== value.length)
          fail(path, 'uniqueItems', 'Duplicate array element');
        if (field.items) value.forEach((element, i) => items.push({ path: pointer(path, i), value: element }));
      } else if (type === 'map' && record(value)) {
        for (const [key, item] of value instanceof Map ? value : Object.entries(value)) {
          const location = pointer(path, String(key));
          mapKeys.push({ path: location, value: key });
          mapValues.push({ path: location, value: item });
        }
      } else if (type === 'array' || type === 'object' || type === 'map' || !validScalar(value, field, pattern)) {
        fail(path, 'value', `Expected a value matching ${type} and its logical type options`);
      }
    }

    field.properties?.forEach((child, i) => {
      const name = physicalName(child);
      check(child, objects, schemaPath + '/properties/' + i, false, name, column ?? name);
    });
    if (field.items) check(field.items, items, schemaPath + '/items', false, undefined, column);
    if (field.map) {
      check({ ...field.map.key, required: true }, mapKeys, schemaPath + '/map/key', false, undefined, column);
      check(field.map.value, mapValues, schemaPath + '/map/value', false, undefined, column);
    }
    if (values && field.quality) {
      field.quality.forEach((rule, i) => {
        const path = schemaPath + '/quality/' + i;
        const result = checkQuality({ rule, object, field: root ? undefined : field, values }, path, options.evaluate);
        if (!result) {
          return;
        }
        if (result.issue) {
          diagnostics.push(result.issue);
        }
        assertions?.push(lineageAssertion(rule, path, result, column));
      });
    }
  }

  check({ ...object, logicalType: 'object', relationships: undefined },
    rows.map((value, index) => ({ value, path: '/rows/' + index })), base, true);
  return diagnostics;
}
