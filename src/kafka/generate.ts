import { detail } from './metadata.ts';
import { physicalName } from '../core.ts';
import type { LogicalType, SchemaItemProperty, SchemaProperty } from '../types.ts';

export type Schema = Record<string, unknown>;
export type KafkaFormat = 'avro' | 'json';

function logicalType(field: SchemaItemProperty): LogicalType {
  if (field.logicalType) return field.logicalType;
  if (field.properties) return 'object';
  if (field.items) return 'array';
  if (field.map) return 'map';
  const type = field.physicalType?.toLowerCase().trim().split(/[ (]/)[0];
  switch (type) {
    case 'boolean': case 'bool': return 'boolean';
    case 'timestamp': case 'timestamptz': case 'datetime': return 'timestamp';
    case 'time': case 'date': return type;
    case 'long': case 'bigint': case 'int': case 'smallint': case 'integer': return 'integer';
    case 'decimal': case 'numeric': case 'float': case 'double': case 'real': return 'number';
    case 'char': case 'text': case 'bytes': case 'string': case 'uuid': case 'varchar': return 'string';
    default: throw new Error(`Kafka needs a logical type for ${field.name ?? 'this item'} (${type ?? 'unknown'})`);
  }
}

function columns(field: SchemaItemProperty): SchemaProperty[] {
  if (!field.properties) throw new Error(`Kafka needs inline properties for ${field.name ?? 'object'}`);
  for (const name of field.logicalTypeOptions?.required ?? []) {
    if (!field.properties.some(p => p.name === name)) throw new Error(`Unknown required Kafka field "${name}"`);
  }
  return field.properties;
}

function items(field: SchemaItemProperty): SchemaItemProperty {
  if (!field.items) throw new Error(`Kafka needs an item type for ${field.name ?? 'array'}`);
  return field.items;
}

function mapTypes(field: SchemaItemProperty) {
  if (!field.map || logicalType(field.map.key) !== 'string') {
    throw new Error(`Kafka maps need string keys for ${field.name ?? 'map'}`);
  }
  return field.map;
}

function vectorType(field: SchemaItemProperty) {
  const type = field.logicalTypeOptions?.elementType ?? 'float32';
  if (type === 'int8' || type === 'uint8' || type === 'binary') return 'int';
  return type === 'float64' ? 'double' : 'float';
}

function jsonType(field: SchemaItemProperty): Schema {
  const type = logicalType(field);
  const options = field.logicalTypeOptions ?? {};
  switch (type) {
    case 'object': {
      const properties = columns(field);
      const required = properties.filter(p => p.required || p.primaryKey || options.required?.includes(p.name));
      return {
        type, ...options, ...(detail(field, 'jsonOpen') ? {} : { additionalProperties: false }),
        properties: Object.fromEntries(properties.map(p => [physicalName(p), json(p)])),
        ...(required.length ? { required: required.map(physicalName) } : {}),
      };
    }
    case 'array': return { type, ...options, items: json(items(field)) };
    case 'map': {
      const { key, value } = mapTypes(field);
      return { type: 'object', propertyNames: json({ ...key, required: true }), additionalProperties: json(value) };
    }
    case 'vector': {
      const element = options.elementType;
      const range = element === 'binary' ? [0, 1] : element === 'uint8' ? [0, 255] : [-128, 127];
      return {
        type: 'array', minItems: options.dimensions, maxItems: options.dimensions,
        items: vectorType(field) === 'int' ? { type: 'integer', minimum: range[0], maximum: range[1] } : { type: 'number' },
        'x-odcs-vector': options,
      };
    }
    case 'integer': case 'number': {
      const { format, ...limits } = options;
      return { type, ...limits, ...(format ? { 'x-odcs-format': format } : {}) };
    }
    case 'date': case 'time': case 'timestamp': {
      const format = type === 'timestamp' ? 'date-time' : type;
      return {
        type: 'string', format,
        ...(field.logicalTypeOptions ? { 'x-odcs-temporal': options } : {}),
      };
    }
    case 'string': case 'boolean': return { type, ...options };
  }
}

export function json(field: SchemaItemProperty): Schema {
  const schema = jsonType(field);
  const nullable = !field.required && !field.primaryKey && !detail(field, 'jsonNonNullable');
  if (nullable) schema.type = [schema.type, 'null'];
  if (field.enum) {
    const values = field.enum.map(entry => entry.value).filter(value => value !== null);
    schema.enum = nullable ? [...values, null] : values;
  }
  if (field.description) schema.description = field.description;
  return schema;
}

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;

function avroScalar(field: SchemaItemProperty, type: LogicalType): string | Schema {
  const physical = field.physicalType?.toLowerCase().trim();
  const { format, timezone } = field.logicalTypeOptions ?? {};
  switch (type) {
    case 'integer':
      if (format && ['u64', 'u128', 'i128'].includes(format)) {
        throw new Error(`Avro long cannot represent all ${format} values`);
      }
      return format ? (format === 'i64' || format === 'u32' ? 'long' : 'int')
        : physical === 'bigint' || physical === 'long' ? 'long' : 'int';
    case 'number': {
      const decimal = /^(?:decimal|numeric)\s*\((\d+)\s*,\s*(\d+)\)$/.exec(physical ?? '');
      if (decimal) {
        const precision = Number(decimal[1]);
        const scale = Number(decimal[2]);
        if (!Number.isSafeInteger(precision) || precision < 1 || scale > precision) {
          throw new Error(`Invalid Avro decimal ${physical}`);
        }
        return { type: 'bytes', logicalType: 'decimal', precision, scale };
      }
      return format === 'f32' || (!format && (physical === 'float' || physical === 'real')) ? 'float' : 'double';
    }
    case 'string':
      if (format === 'uuid' || physical === 'uuid') return { type: 'string', logicalType: 'uuid' };
      return format === 'binary' || format === 'byte' || physical === 'bytes' ? 'bytes' : 'string';
    case 'date': return { type: 'int', logicalType: 'date' };
    case 'time': return physical === 'time-millis' ? { type: 'int', logicalType: 'time-millis' }
      : { type: 'long', logicalType: 'time-micros' };
    case 'timestamp': {
      const unit = physical?.endsWith('-millis') ? 'millis'
        : physical?.endsWith('-nanos') || physical?.endsWith('_ns') ? 'nanos' : 'micros';
      return { type: 'long', logicalType: `${timezone === false ? 'local-' : ''}timestamp-${unit}` };
    }
    case 'boolean': return type;
    default: throw new Error(`Expected an Avro primitive, received ${type}`);
  }
}

export function avro(root: SchemaItemProperty, name: string) {
  const names = new Set<string>();
  function freshName(base: string): string {
    let candidate = base;
    for (let i = 2; names.has(candidate); i++) candidate = `${base}_${i}`;
    names.add(candidate);
    return candidate;
  }
  function named(field: SchemaItemProperty, base: string) {
    const original = detail(field, 'avroName');
    const namespace = detail(field, 'avroNamespace');
    const name = freshName(typeof original === 'string' ? original : base);
    return { name, ...(typeof namespace === 'string' ? { namespace } : {}) };
  }
  function node(field: SchemaItemProperty, base: string): string | Schema | unknown[] {
    const type = logicalType(field);
    let result: Schema | string;
    if (type === 'object') {
      const record = named(field, base);
      const name = record.name;
      const fields = columns(field).map(p => {
        const key = physicalName(p);
        if (!identifier.test(key)) throw new Error(`Invalid Avro field name "${key}" in ${name}`);
        const preset = detail(p, 'avroDefault');
        const optional = !p.required && !p.primaryKey && !field.logicalTypeOptions?.required?.includes(p.name)
          && !detail(p, 'avroOmitDefault');
        return {
          name: key, type: node(p, `${name}_${key}`),
          ...(preset !== undefined || optional ? { default: preset ?? null } : {}),
          ...(p.description ? { doc: p.description } : {}),
        };
      });
      result = { type: 'record', ...record, fields };
    } else if (type === 'array') {
      result = { type, items: node(items(field), base + '_item') };
    } else if (type === 'map') {
      result = { type, values: node(mapTypes(field).value, base + '_value') };
    } else if (type === 'vector') {
      result = { type: 'array', items: vectorType(field), 'x-odcs-vector': field.logicalTypeOptions };
    } else {
      result = avroScalar(field, type);
      const symbols = field.enum?.map(e => e.value).filter(v => v !== null);
      if (symbols?.length) {
        if (result === 'string' && symbols.every(s => typeof s === 'string' && identifier.test(s))) {
          result = { type: 'enum', ...named(field, base), symbols };
        } else {
          result = { ...(typeof result === 'string' ? { type: result } : result), 'x-odcs-enum': symbols };
        }
      }
    }
    if (field.required || field.primaryKey) return result;
    return detail(field, 'avroNullLast') ? [result, 'null'] : ['null', result];
  }
  const rootName = name.replace(/[^A-Za-z0-9_]/g, '_').replace(/^(?=\d)/, '_');
  const record = node(root, rootName) as Schema;
  if (root.description) record.doc = root.description;
  return record;
}
