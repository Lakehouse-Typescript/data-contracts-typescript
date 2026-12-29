export type IcebergPrimitive =
  | 'boolean' | 'int' | 'long' | 'float' | 'double' | 'date' | 'time'
  | 'timestamp' | 'timestamptz' | 'timestamp_ns' | 'timestamptz_ns'
  | 'string' | 'uuid' | 'binary' | 'unknown' | 'variant'
  | `fixed[${number}]` | `decimal(${number},${number})` | `decimal(${number}, ${number})`
  | 'geometry' | 'geography' | `geometry(${string})` | `geography(${string})`;

export type IcebergType =
  | IcebergPrimitive
  | { type: 'struct'; fields: IcebergField[] }
  | { type: 'list'; 'element-id': number; 'element-required': boolean; element: IcebergType }
  | { type: 'map'; 'key-id': number; key: IcebergType; 'value-id': number; 'value-required': boolean; value: IcebergType };

export interface IcebergField {
  name: string;
  id: number;
  required: boolean;
  type: IcebergType;
  doc?: string;
  'initial-default'?: unknown;
  'write-default'?: unknown;
}

export interface IcebergSchema {
  type: 'struct';
  'schema-id': number;
  fields: IcebergField[];
  'identifier-field-ids'?: number[];
}

export interface IcebergPartitionField {
  'source-id': number;
  'field-id': number;
  transform: string;
  name: string;
}

export interface IcebergPartitionSpec {
  'spec-id': number;
  fields: IcebergPartitionField[];
}

export const maxUserFieldId = 2_147_483_647 - 200;

export function validId(value: unknown, min = 0, max = 2_147_483_647): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

export function primitive(type: string): type is IcebergPrimitive {
  if (/^(boolean|int|long|float|double|date|time|timestamp(tz)?(_ns)?|string|uuid|binary|unknown|variant)$/.test(type)) return true;
  const geo = /^(geometry|geography)(?:\(([^(),]+)(?:,\s*([^(),]+))?\))?$/.exec(type);
  if (geo) {
    if (geo[2] && (!geo[2].trim() || geo[2].trim().startsWith('{'))) return false;
    return !geo[3] || (geo[1] === 'geography' && /^(spherical|vincenty|thomas|andoyer|karney)$/i.test(geo[3]));
  }
  const fixed = /^fixed\[(\d+)\]$/.exec(type);
  if (fixed) return validId(Number(fixed[1]), 1);
  const decimal = /^decimal\((\d+),\s*(-?\d+)\)$/.exec(type);
  return !!decimal && validId(Number(decimal[1]), 1, 38) &&
    validId(Number(decimal[2]), -2_147_483_648, Number(decimal[1]));
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface FieldIndex {
  byId: Map<number, IcebergField>;
  children: Map<number, Map<string, IcebergField>>;
  partitionSources: Set<number>;
  lastId: number;
}

// List elements and map keys/values have the same field ID scope as struct fields.
export function indexSchema(schema: IcebergSchema): FieldIndex {
  if (!record(schema) || schema.type !== 'struct' || !validId(schema['schema-id'])) {
    throw new Error('Expected an Iceberg struct with a valid schema-id');
  }
  const byId = new Map<number, IcebergField>();
  const children = new Map<number, Map<string, IcebergField>>();
  const partitionSources = new Set<number>();
  const identifiers = new Set<number>();
  let lastId = 0;

  function visit(fields: IcebergField[], parent: number, inCollection: boolean, requiredParent: boolean, depth: number) {
    if (depth > 256 || !Array.isArray(fields)) throw new Error('Invalid Iceberg struct fields or nesting depth');
    const siblings = new Map<string, IcebergField>();
    children.set(parent, siblings);
    for (const field of fields) {
      if (!record(field) || !field.name || typeof field.name !== 'string' || siblings.has(field.name) ||
          typeof field.required !== 'boolean' || (field.doc !== undefined && typeof field.doc !== 'string')) {
        throw new Error(`Invalid Iceberg field or duplicate name under field ID ${parent}`);
      }
      const { id, type, name, required } = field;
      if (!validId(id, 1, maxUserFieldId) || byId.has(id)) {
        throw new Error(`Invalid or duplicate Iceberg field ID ${id} for ${name}`);
      }
      lastId = Math.max(lastId, id);
      byId.set(id, field);
      siblings.set(name, field);
      if (typeof type === 'string') {
        if (!primitive(type) || (type === 'unknown' && (required || field['initial-default'] != null || field['write-default'] != null))) {
          throw new Error(`Invalid Iceberg type ${type} for ${name}`);
        }
        if (!inCollection && type !== 'variant') {
          partitionSources.add(id);
          if (required && requiredParent && !['double', 'float', 'unknown'].includes(type)) identifiers.add(id);
        }
      } else if (type?.type === 'struct') {
        visit(type.fields, id, inCollection, requiredParent && required, depth + 1);
      } else if (type?.type === 'list') {
        visit([{ name: 'element', id: type['element-id'], type: type.element, required: type['element-required'] }], id, true, false, depth + 1);
      } else if (type?.type === 'map') {
        visit([
          { name: 'key', id: type['key-id'], type: type.key, required: true },
          { name: 'value', id: type['value-id'], type: type.value, required: type['value-required'] },
        ], id, true, false, depth + 1);
      } else {
        throw new Error(`Invalid Iceberg type for ${name}`);
      }
    }
  }
  visit(schema.fields, 0, false, true, 1);
  const keys = schema['identifier-field-ids'];
  if (keys !== undefined && (!Array.isArray(keys) || new Set(keys).size !== keys.length || keys.some(id => !identifiers.has(id)))) {
    throw new Error('Iceberg identifier fields must be unique, required nonfloating primitives under required structs');
  }
  return { byId, children, lastId, partitionSources };
}

export function readTable(input: unknown) {
  if (!record(input)) throw new Error('Expected an Iceberg schema or table metadata');
  // REST LoadTableResponse wraps table metadata under "metadata".
  const data = record(input.metadata) ? input.metadata : input;
  const root = data === input ? '' : '/metadata';
  let schemaPath = root;
  let selected: unknown = data;
  if (Array.isArray(data.schemas)) {
    const i = data.schemas.findIndex(s => record(s) && s['schema-id'] === data['current-schema-id']);
    if (i === -1) throw new Error('Missing current Iceberg schema');
    schemaPath += '/schemas/' + i;
    selected = data.schemas[i];
  } else if (record(data.schema)) {
    schemaPath += '/schema';
    selected = data.schema;
  }
  const schema = selected as IcebergSchema;
  const resolved = data['format-version'] === 1 && schema && schema['schema-id'] === undefined
    ? { ...schema, 'schema-id': 0 } : schema;
  const index = indexSchema(resolved);
  const previous = data['last-column-id'];
  if (previous !== undefined) {
    if (!validId(previous, index.lastId, maxUserFieldId)) throw new Error('Invalid last-column-id');
    index.lastId = previous;
  }
  let spec = data.partitionSpec ?? data['partition-spec'];
  let partitionPath = root + (data.partitionSpec ? '/partitionSpec' : '/partition-spec');
  if (Array.isArray(data['partition-specs'])) {
    const i = data['partition-specs'].findIndex(s => record(s) && s['spec-id'] === data['default-spec-id']);
    if (i === -1) throw new Error('Missing default Iceberg partition spec');
    spec = data['partition-specs'][i];
    partitionPath = root + '/partition-specs/' + i;
  } else if (Array.isArray(spec)) {
    spec = { 'spec-id': 0, fields: spec.map((f, i) => ({ 'field-id': 1000 + i, ...f })) };
  }
  const partitionSpec = spec as IcebergPartitionSpec | undefined;
  if (partitionSpec !== undefined) validateSpec(partitionSpec, index);
  return { schema: resolved, schemaPath, index, partitionSpec, partitionPath, name: typeof data.name === 'string' ? data.name : undefined };
}

export function validateSpec(spec: IcebergPartitionSpec, index: FieldIndex) {
  if (!spec || !validId(spec['spec-id']) || !Array.isArray(spec.fields)) throw new Error('Invalid Iceberg partition spec');
  const ids = new Set<number>();
  const names = new Set<string>();
  for (const field of spec.fields) {
    if (!field || !validId(field['field-id']) || ids.has(field['field-id']) || !field.name ||
        typeof field.name !== 'string' || typeof field.transform !== 'string' ||
        names.has(field.name) || !index.partitionSources.has(field['source-id'])) {
      throw new Error('Invalid Iceberg partition field, duplicate name or invalid source');
    }
    const type = index.byId.get(field['source-id'])!.type as string;
    const transform = field.transform;
    const parameter = /^(bucket|truncate)\[([1-9]\d*)\]$/.exec(transform);
    const supported = transform === 'void' || (transform === 'identity' && !type.startsWith('geo')) ||
      (['year', 'month', 'day', 'hour'].includes(transform) && (type.startsWith('timestamp') || (type === 'date' && transform !== 'hour'))) ||
      (parameter && validId(Number(parameter[2]), 1) &&
        (['int', 'long', 'string', 'binary'].includes(type) || type.startsWith('decimal(') ||
          (parameter[1] === 'bucket' && /^(date|time|timestamp(tz)?(_ns)?|uuid|fixed\[\d+\])$/.test(type))));
    if (!supported) throw new Error(`Invalid partition transform ${transform} for ${type}`);
    ids.add(field['field-id']);
    names.add(field.name);
  }
}
