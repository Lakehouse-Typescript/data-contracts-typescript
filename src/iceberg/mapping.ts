import type { CustomProperty, SchemaItemProperty } from '../types.ts';
import { primitive, type IcebergPrimitive } from './native.ts';

export function extension(property: string, value: unknown): CustomProperty {
  return { vendor: 'iceberg', property, value };
}

export function option(field: { customProperties?: CustomProperty[] }, property: string) {
  return field.customProperties?.find(item => item.vendor === 'iceberg' && item.property === property)?.value;
}

export function describe(type: IcebergPrimitive): SchemaItemProperty {
  const physicalType = type;
  switch (type) {
    case 'boolean': case 'date': case 'time': case 'string':
      return { physicalType, logicalType: type };
    case 'int': case 'long':
      return { physicalType, logicalType: 'integer', logicalTypeOptions: { format: type === 'long' ? 'i64' : 'i32' } };
    case 'double': case 'float':
      return { physicalType, logicalType: 'number', logicalTypeOptions: { format: type === 'double' ? 'f64' : 'f32' } };
    case 'timestamp': case 'timestamptz': case 'timestamp_ns': case 'timestamptz_ns':
      return { physicalType, logicalType: 'timestamp', logicalTypeOptions: { timezone: type.includes('tz') } };
    case 'uuid': case 'binary':
      return { physicalType, logicalType: 'string', logicalTypeOptions: { format: type } };
    default:
      if (type.startsWith('decimal(')) return { physicalType, logicalType: 'number' };
      if (type.startsWith('fixed[')) return { physicalType, logicalType: 'string', logicalTypeOptions: { format: 'binary' } };
      return { physicalType };
  }
}

export function toPrimitive(property: SchemaItemProperty): IcebergPrimitive {
  const { logicalType, logicalTypeOptions: options, name } = property;
  const source = property.physicalType?.trim();
  const physical = source?.toLowerCase();
  const format = options?.format;
  if (logicalType === 'time' && options?.timezone) throw new Error('Iceberg time requires a local time without timezone');
  if (physical) {
    if (physical === 'timestamp-nanos') return 'timestamptz_ns';
    if (physical === 'local-timestamp-nanos') return 'timestamp_ns';
    const normalized = source && primitive(source) ? source
      : physical.replace(/^(numeric|decimal)\s*\(\s*(\d+)\s*,\s*(-?\d+)\s*\)$/, 'decimal($2, $3)');
    if (primitive(normalized)) {
      const mapped = describe(normalized).logicalType;
      if (!logicalType || mapped === logicalType || (logicalType === 'integer' && normalized.startsWith('decimal('))) {
        if (logicalType === 'timestamp' && normalized === 'timestamp' && options?.timezone === true) return 'timestamptz';
        return normalized;
      }
    }
    if (/^(decimal|numeric|fixed)\s*(?:\(|\[)/.test(physical)) throw new Error(`Invalid Iceberg type ${physical}`);
    if (['bigint', 'int64'].includes(physical)) return 'long';
    if (['integer', 'smallint', 'tinyint', 'int32'].includes(physical)) return 'int';
    if (physical === 'bool') return 'boolean';
    if (['real', 'float32'].includes(physical)) return 'float';
    if (['double precision', 'float64'].includes(physical)) return 'double';
    if (/^(var)?char(\(\d+\))?$|^text$/.test(physical)) return 'string';
  }
  switch (logicalType) {
    case 'integer':
      if (format === 'u64') return 'decimal(20, 0)';
      if (format === 'u128' || format === 'i128') throw new Error(`Iceberg cannot represent the full ${format} range`);
      return format === 'i64' || format === 'u32' ? 'long' : 'int';
    case 'number': return format === 'f32' ? 'float' : 'double';
    case 'string': return format === 'uuid' ? 'uuid' : format === 'binary' || format === 'byte' ? 'binary' : 'string';
    case 'date': case 'time': case 'boolean': return logicalType;
    case 'timestamp': return options?.timezone === false ? 'timestamp' : 'timestamptz';
    default: throw new Error(`Specify an Iceberg-compatible type for ${name ?? 'nested value'}`);
  }
}
