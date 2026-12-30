import { generate, type IcebergOptions } from './iceberg/generate.ts';
import type { IcebergField, IcebergPrimitive, IcebergType } from './iceberg/native.ts';
import type { DataContract } from './types.ts';

export interface ParquetColumn {
  id: number;
  name: string;
  type: ParquetColumnType;
  required: boolean;
}

export type ParquetColumnType =
  | IcebergPrimitive
  | { type: 'struct'; fields: ParquetColumn[] }
  | { type: 'list'; elementId: number; elementRequired: boolean; element: ParquetColumnType }
  | { type: 'map'; keyId: number; key: ParquetColumnType; valueId: number;
      valueRequired: boolean; value: ParquetColumnType };

function parquetType(type: IcebergType): ParquetColumnType {
  if (typeof type === 'string') return type;
  switch (type.type) {
    case 'struct': return { type: 'struct', fields: type.fields.map(parquetField) };
    case 'list': return {
      type: 'list', elementId: type['element-id'], elementRequired: type['element-required'],
      element: parquetType(type.element),
    };
    case 'map': return {
      type: 'map', keyId: type['key-id'], key: parquetType(type.key),
      valueId: type['value-id'], valueRequired: type['value-required'], value: parquetType(type.value),
    };
  }
}

function parquetField({ id, name, type, required }: IcebergField): ParquetColumn {
  return { id, name, required, type: parquetType(type) };
}

/** Physical schema for writeParquet and writeParquetStream. */
export function toParquet(contract: DataContract, options: IcebergOptions = {}): ParquetColumn[] {
  return generate(contract, options).schema.fields.map(parquetField);
}

export interface ArrowColumn {
  name: string;
  type: ArrowColumnType;
  nullable: boolean;
  metadata: Record<string, string>;
}

export type ArrowColumnType =
  | 'bool' | 'int32' | 'int64' | 'float32' | 'float64' | 'date32' | 'utf8' | 'binary' | 'null'
  | { kind: 'time'; unit: 'us' }
  | { kind: 'timestamp'; unit: 'us' | 'ns'; timezone?: 'UTC' }
  | { kind: 'decimal'; precision: number; scale: number; bitWidth: 128 }
  | { kind: 'fixedSizeBinary'; byteWidth: number }
  | { kind: 'list'; child: ArrowColumn }
  | { kind: 'struct'; fields: ArrowColumn[] }
  | { kind: 'map'; keysSorted: false; child: ArrowColumn };

export interface ArrowProjection {
  fields: ArrowColumn[];
  metadata: Record<string, string>;
}

function arrowType(type: IcebergType): ArrowColumnType {
  if (typeof type !== 'string') {
    switch (type.type) {
      case 'struct': return { kind: 'struct', fields: type.fields.map(arrowField) };
      case 'list': return { kind: 'list', child: arrowField({
        id: type['element-id'], name: 'element', type: type.element, required: type['element-required'],
      }) };
      case 'map': {
        const fields = [
          arrowField({ id: type['key-id'], name: 'key', type: type.key, required: true }),
          arrowField({ id: type['value-id'], name: 'value', type: type.value, required: type['value-required'] }),
        ];
        return { kind: 'map', keysSorted: false,
          child: { name: 'entries', nullable: false, metadata: {}, type: { kind: 'struct', fields } } };
      }
    }
  }
  switch (type) {
    case 'boolean': return 'bool';
    case 'int': return 'int32';
    case 'long': return 'int64';
    case 'float': return 'float32';
    case 'double': return 'float64';
    case 'date': return 'date32';
    case 'time': return { kind: 'time', unit: 'us' };
    case 'timestamp': case 'timestamp_ns': case 'timestamptz': case 'timestamptz_ns':
      return { kind: 'timestamp', unit: type.endsWith('_ns') ? 'ns' : 'us',
        ...(type.includes('tz') && { timezone: 'UTC' as const }) };
    case 'string': return 'utf8';
    case 'uuid': return { kind: 'fixedSizeBinary', byteWidth: 16 };
    case 'binary': case 'geometry': case 'geography': return 'binary';
    case 'unknown': return 'null';
    case 'variant': return { kind: 'struct', fields: ['metadata', 'value'].map(name => ({
      name, type: 'binary', nullable: false, metadata: {},
    })) };
  }
  if (type.startsWith('geometry(') || type.startsWith('geography(')) return 'binary';
  const decimal = /^decimal\((\d+),\s*(-?\d+)\)$/.exec(type);
  if (decimal) return { kind: 'decimal', precision: Number(decimal[1]), scale: Number(decimal[2]), bitWidth: 128 };
  const fixed = /^fixed\[(\d+)\]$/.exec(type);
  if (fixed) return { kind: 'fixedSizeBinary', byteWidth: Number(fixed[1]) };
  throw new Error('Unsupported Arrow type ' + type);
}

function arrowField({ id, name, type, doc, required }: IcebergField): ArrowColumn {
  const metadata: Record<string, string> = { 'PARQUET:field_id': String(id) };
  if (doc !== undefined) metadata['iceberg.doc'] = doc;
  if (typeof type === 'string') metadata['iceberg.type'] = type;
  if (type === 'uuid' || type === 'variant') {
    metadata['ARROW:extension:name'] = type === 'uuid' ? 'arrow.uuid' : 'arrow.parquet.variant';
    metadata['ARROW:extension:metadata'] = '';
  }
  return { name, type: arrowType(type), nullable: !required, metadata };
}

/** Arrow schema with stable physical names, field IDs and contract provenance. */
export function toArrow(contract: DataContract, options: IcebergOptions = {}): ArrowProjection {
  const { prepared, schema } = generate(contract, options);
  return {
    fields: schema.fields.map(arrowField),
    metadata: { contract: prepared.id, version: prepared.version },
  };
}
