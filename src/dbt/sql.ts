import { physicalName } from '../core.ts';
import type { LogicalType, SchemaItemProperty } from '../types.ts';

const integerFormats = new Map(Object.entries({
  i8: 'tinyint', i16: 'smallint', i32: 'integer', i64: 'bigint', i128: 'hugeint',
  u8: 'utinyint', u16: 'usmallint', u32: 'uinteger', u64: 'ubigint', u128: 'uhugeint',
}));
const sqlIntegers = new Map([...integerFormats].map(([format, type]) => [type, format]));

// Keep DDL and Jinja expressions out of generated type declarations.
function assertType(type: string): void {
  if (/^(?:[a-z_]\w*|double precision|character varying|time(?:stamp)? (?:with|without) time zone)(?:\s*\(\s*(?:max|\d+)(?:\s*,\s*\d+)?\s*\))?$/i.test(type)) return;
  const array = /^(.+)\[\d*\]$/.exec(type);
  if (array) return assertType(array[1].trim());
  const nested = /^(array|struct|map)\s*(?:\((.+)\)|<(.+)>)$/i.exec(type);
  if (nested) {
    for (const part of typeArguments(nested[2] ?? nested[3])) {
      const member = /^(?:"(?:[^"]|"")*"|[a-z_]\w*)(?:\s*:\s*|\s+)(.+)$/i.exec(part);
      assertType(/^struct$/i.test(nested[1]) && member ? member[1] : part);
    }
    return;
  }
  throw new Error(`Expected a dbt SQL type, received ${type}`);
}

export function sqlType(field: SchemaItemProperty): string {
  const physical = field.physicalType?.trim();
  const options = field.logicalTypeOptions;
  // Expand container keywords into complete types for dbt's preflight comparison.
  if (physical && !/^(array|object|struct|list|map|vector)$/i.test(physical)) {
    if (/^time-(millis|micros)$/i.test(physical)) return 'time';
    if (/^(local-)?timestamp-(millis|micros|nanos)$/i.test(physical)) {
      if (!physical.startsWith('local-')) return 'timestamptz';
      return physical.endsWith('-nanos') ? 'timestamp_ns' : 'timestamp';
    }
    if (/^timestamptz_ns$/i.test(physical)) return 'timestamptz';
    if (/^(long|int64)$/i.test(physical)) return 'bigint';
    if (/^int32$/i.test(physical)) return 'integer';
    if (/^(bytes|binary|fixed\[\d+\])$/i.test(physical)) return 'blob';
    if (/^timestamp$/i.test(physical) && options?.timezone === true) return 'timestamptz';
    if (/^string$/i.test(physical)) return 'varchar';
    assertType(physical);
    return physical;
  }
  switch (field.logicalType) {
    case 'boolean': case 'date': return field.logicalType;
    case 'string':
      if (options?.format === 'uuid') return 'uuid';
      if (options?.format === 'binary' || options?.format === 'byte') return 'blob';
      return 'varchar';
    case 'integer': return integerFormats.get(options?.format ?? '') ?? 'integer';
    case 'number': return options?.format === 'f32' ? 'float' : 'double';
    case 'time': return options?.timezone ? 'timetz' : 'time';
    case 'timestamp': return options?.timezone === false ? 'timestamp' : 'timestamptz';
    case 'array':
      if (field.items) return sqlType(field.items) + '[]';
      break;
    case 'map':
      if (field.map) return `map(${sqlType(field.map.key)}, ${sqlType(field.map.value)})`;
      break;
    case 'object':
      if (field.properties?.length) {
        return 'struct(' + field.properties.map(child =>
          '"' + physicalName(child).replaceAll('"', '""') + '" ' + sqlType(child)).join(', ') + ')';
      }
      break;
    case 'vector': {
      const element = options?.elementType;
      const type = element === 'float64' ? 'double' : element === 'int8' ? 'tinyint' : element === 'uint8' || element === 'binary' ? 'utinyint' : 'float';
      if (options?.dimensions) return `${type}[${options.dimensions}]`;
      break;
    }
  }
  throw new Error(`Specify a dbt data type for ${field.name ?? 'nested element'}`);
}

const aliases = new Map(Object.entries({
  int: 'integer', int4: 'integer', int2: 'smallint', int8: 'bigint',
  bool: 'boolean', string: 'varchar', 'character varying': 'varchar',
  float4: 'real', float8: 'double', 'double precision': 'double',
  'timestamp with time zone': 'timestamptz', 'timestamp without time zone': 'timestamp',
}));

export function canonicalType(type: string): string {
  const normalized = type.trim().toLowerCase().replace(/\s+/g, ' ')
    .replace(/\s*([,()<>[\]])\s*/g, '$1').replace(/^numeric\b/, 'decimal');
  return aliases.get(normalized) ?? normalized;
}

// Split nested STRUCT and MAP definitions at their own commas, including DECIMAL(p,s).
function typeArguments(body: string): string[] {
  const parts: string[] = [];
  let start = 0, depth = 0, quoted = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '"') quoted = !quoted;
    if (quoted) continue;
    if (c === '(' || c === '<') depth++;
    if (c === ')' || c === '>') depth--;
    if (c === ',' && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(body.slice(start).trim());
  return parts;
}

function scalarType(type: string): LogicalType | undefined {
  if (/^(u?(tiny|small|big|huge)?int(eger)?|int(32|64)|long)\b/.test(type)) return 'integer';
  if (/^(decimal|numeric|real|double|float\d*|number|bignumeric)\b/.test(type)) return 'number';
  if (/^(string|varchar\d*|nvarchar|char|character|text|uuid|binary|blob|bytes)\b/.test(type)) return 'string';
  if (/^(timestamp\w*|datetime)\b/.test(type)) return 'timestamp';
  if (/^time(tz)?\b/.test(type)) return 'time';
  if (type === 'date' || type === 'boolean') return type;
}

export function importType(physicalType: string): SchemaItemProperty {
  const type = canonicalType(physicalType);
  const vector = /^vector\((\d+)\)$/.exec(type);
  if (vector) return { physicalType, logicalType: 'vector', logicalTypeOptions: { dimensions: Number(vector[1]) } };
  const array = /^(.+)\[(\d*)\]$/.exec(physicalType.trim());
  if (array) {
    const element = canonicalType(array[1]);
    if (array[2] && ['float', 'double', 'tinyint', 'utinyint'].includes(element)) {
      const elementType = element === 'double' ? 'float64' : element === 'tinyint' ? 'int8' : element === 'utinyint' ? 'uint8' : 'float32';
      return { physicalType, logicalType: 'vector', logicalTypeOptions: { dimensions: Number(array[2]), elementType } };
    }
    return { physicalType, logicalType: 'array', items: importType(array[1]) };
  }
  const nested = /^(array|map|struct)\s*[(<](.*)[)>]$/i.exec(physicalType.trim());
  if (nested) {
    const args = typeArguments(nested[2]);
    switch (nested[1].toLowerCase()) {
      case 'array': return { physicalType, logicalType: 'array', items: importType(args[0]) };
      case 'map':
        if (args.length === 2) return { physicalType, logicalType: 'map', map: { key: importType(args[0]), value: importType(args[1]) } };
        break;
      case 'struct': {
        const properties = args.map(arg => {
          const member = /^(?:"((?:[^"]|"")*)"|([^\s:]+))(?:\s*:\s*|\s+)(.+)$/.exec(arg);
          if (!member) throw new Error(`Invalid dbt struct member ${arg}`);
          return { ...importType(member[3]), name: member[1]?.replaceAll('""', '"') ?? member[2] };
        });
        return { physicalType, logicalType: 'object', properties };
      }
    }
  }
  const logicalType = scalarType(type);
  const format = sqlIntegers.get(type);
  if (format) return { physicalType, logicalType: 'integer', logicalTypeOptions: { format } };
  if (type === 'real' || type === 'float' || type === 'double') {
    return { physicalType, logicalType: 'number', logicalTypeOptions: { format: type === 'double' ? 'f64' : 'f32' } };
  }
  if (type === 'uuid' || type === 'binary' || type === 'blob' || type === 'bytes') {
    return { physicalType, logicalType: 'string', logicalTypeOptions: { format: type === 'uuid' ? 'uuid' : 'binary' } };
  }
  if (logicalType === 'timestamp' || logicalType === 'time') return { physicalType, logicalType, logicalTypeOptions: { timezone: type.endsWith('tz') } };
  return logicalType ? { physicalType, logicalType } : { physicalType };
}
