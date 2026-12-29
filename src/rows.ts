import { formatMatches } from './formats.ts';
import { prepareContract } from './core.ts';
import { physicalName, pointer, primaryKeys, selectObject } from './model.ts';
import { checkQuality, valueKey, type QualityEvaluator } from './quality.ts';
import type { DataContract, Diagnostic, LogicalTypeOptions, SchemaItemProperty } from './types.ts';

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

function inRange(value: number | bigint | string, options: LogicalTypeOptions, type: string): boolean {
  function comparable(input: number | bigint | string) {
    if (typeof input !== 'string') return input;
    if (type === 'date') return Date.parse(input);
    const time = type === 'time' ? '1970-01-01T' + input : input;
    return Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(time) ? time : time + 'Z');
  }
  const n = comparable(value);
  return (options.minimum === undefined || n >= comparable(options.minimum))
    && (options.maximum === undefined || n <= comparable(options.maximum))
    && (options.exclusiveMinimum === undefined || n > comparable(options.exclusiveMinimum))
    && (options.exclusiveMaximum === undefined || n < comparable(options.exclusiveMaximum));
}

function integerFits(value: unknown, format?: string) {
  if (typeof value !== 'bigint' && (typeof value !== 'number' || !Number.isSafeInteger(value))) return false;
  if (!format) return true;
  const bits = Number(format.slice(1));
  const convert = format.startsWith('u') ? BigInt.asUintN : BigInt.asIntN;
  return convert(bits, BigInt(value)) === BigInt(value);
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
      const length = [...value].length;
      return length >= (options.minLength ?? 0) && length <= (options.maxLength ?? Infinity)
        && (!pattern || pattern.test(value)) && (!options.format || formatMatches(options.format, value));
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

/** Validate physical rows against one object, including nested fields and batch-level quality rules. */
export function validateRows(contract: DataContract, rows: readonly unknown[], options: RowOptions = {}): Diagnostic[] {
  const prepared = prepareContract(contract);
  const object = selectObject(prepared, options.object);
  const diagnostics: Diagnostic[] = [];
  const base = '/schema/' + prepared.schema!.indexOf(object);
  const keys = primaryKeys(object).map(physicalName);
  const seenKeys = new Set<string>();
  function fail(path: string, code: string, message: string) {
    diagnostics.push({ path, code, message });
  }

  function check(field: SchemaItemProperty, samples: Sample[], schemaPath: string, root = false) {
    const limits = field.logicalTypeOptions ?? {};
    const seen = new Set<string>();
    const objects: Sample[] = [], items: Sample[] = [], mapKeys: Sample[] = [], mapValues: Sample[] = [];
    const pattern = limits.pattern === undefined ? undefined : new RegExp(limits.pattern, 'u');
    const type = field.logicalType ?? (field.properties ? 'object' : undefined);
    for (const { value, path } of samples) {
      if (value == null) {
        if (root || field.required || field.primaryKey) fail(path, 'required', 'Expected a non-null value');
        continue;
      }
      if (field.unique) {
        const key = valueKey(value);
        if (seen.has(key)) fail(path, 'unique', 'Duplicate value');
        seen.add(key);
      }
      if (field.enum && !field.enum.some(entry => value === entry.value))
        fail(path, 'enum', 'Value falls outside the enumeration');
      if (type === 'object' && record(value)) {
        objects.push({ path, value });
        if (root && keys.length) {
          const tuple = keys.map(key => value[key]);
          if (tuple.every(item => item != null)) {
            const id = valueKey(tuple);
            if (seenKeys.has(id)) fail(path, 'primaryKey', `Duplicate primary key (${keys.join(', ')})`);
            seenKeys.add(id);
          }
        }
        const names = Object.keys(value);
        if (names.length < (limits.minProperties ?? 0) || names.length > (limits.maxProperties ?? Infinity))
          fail(path, 'properties', 'Object size outside the allowed range');
        for (const name of limits.required ?? []) {
          const child = field.properties?.find(p => p.name === name);
          const key = child ? physicalName(child) : name;
          if (!Object.hasOwn(value, key)) fail(pointer(path, key), 'required', 'Missing object property');
        }
        if (options.closed && field.properties) {
          for (const name of names) {
            if (!field.properties.some(child => physicalName(child) === name))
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
      const key = physicalName(child);
      check(child, objects.map(({ path, value }) => ({
        path: pointer(path, key),
        value: Object.hasOwn(value as object, key) ? (value as Record<string, unknown>)[key] : undefined,
      })), schemaPath + '/properties/' + i);
    });
    if (field.items) check(field.items, items, schemaPath + '/items');
    if (field.map) {
      check({ ...field.map.key, required: true }, mapKeys, schemaPath + '/map/key');
      check(field.map.value, mapValues, schemaPath + '/map/value');
    }
    if (field.quality?.length) {
      const values = samples.map(sample => sample.value);
      field.quality.forEach((rule, i) => {
        const issue = checkQuality({ rule, object, field: root ? undefined : field, values },
          schemaPath + '/quality/' + i, options.evaluate);
        if (issue) diagnostics.push(issue);
      });
    }
  }

  check({ ...object, logicalType: 'object', relationships: undefined },
    rows.map((value, index) => ({ value, path: '/rows/' + index })), base, true);
  return diagnostics;
}
