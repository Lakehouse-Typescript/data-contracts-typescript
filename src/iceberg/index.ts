import { createContract, physicalName, prepareContract } from '../core.ts';
import type {
  DataContract, Diagnostic, ImportOptions, SchemaItemProperty, SchemaObject, SchemaProperty, Server,
} from '../types.ts';
import { generate, partitionSpecFor, type IcebergOptions } from './generate.ts';
import { describe, extension } from './mapping.ts';
import { readTable, type IcebergField, type IcebergType } from './native.ts';

export { toIceberg, toIcebergTable, type IcebergOptions, type IcebergTable } from './generate.ts';
export type {
  IcebergField, IcebergPartitionField, IcebergPartitionSpec, IcebergPrimitive, IcebergSchema, IcebergType,
} from './native.ts';

export function fromIceberg(input: unknown, options: ImportOptions & { object?: string } = {}): DataContract {
  const { schema, partitionSpec, name, index } = readTable(input);
  const keys = schema['identifier-field-ids'] ?? [];
  const partitions = new Map<number, { position: number; fieldId: number; name: string; transform: string }[]>();
  partitionSpec?.fields.forEach((field, i) => {
    const id = field['source-id'];
    const list = partitions.get(id) ?? [];
    list.push({ position: i + 1, fieldId: field['field-id'], name: field.name, transform: field.transform });
    partitions.set(id, list);
  });

  function item(id: number): SchemaItemProperty {
    const field = index.byId.get(id)!;
    const { type } = field;
    const customProperties = [extension('fieldId', id)];
    for (const key of ['initial-default', 'write-default'] as const) {
      if (field[key] !== undefined) customProperties.push(extension(key, structuredClone(field[key])));
    }
    const result: SchemaItemProperty = { required: field.required, customProperties };
    if (field.doc !== undefined) result.description = field.doc;
    if (keys.includes(id)) {
      result.primaryKey = true;
      result.primaryKeyPosition = keys.indexOf(id) + 1;
    }
    const partition = partitions.get(id);
    if (partition) {
      result.partitioned = true;
      result.partitionKeyPosition = partition[0].position;
      customProperties.push(extension('partitionFields', partition));
    }
    if (typeof type === 'string') return { ...result, ...describe(type) };
    switch (type.type) {
      case 'struct': return { ...result, logicalType: 'object', properties: type.fields.map(property) };
      case 'list': return { ...result, logicalType: 'array', items: item(type['element-id']) };
      case 'map': return { ...result, logicalType: 'map', map: { key: item(type['key-id']), value: item(type['value-id']) } };
    }
  }

  function property(field: IcebergField): SchemaProperty {
    return { ...item(field.id), name: field.name };
  }

  const object: SchemaObject = {
    name: options.object ?? name ?? options.name ?? 'table', physicalType: 'table', logicalType: 'object',
    customProperties: [
      extension('schemaId', schema['schema-id']),
      extension('lastColumnId', index.lastId),
      ...(partitionSpec ? [extension('specId', partitionSpec['spec-id'])] : []),
    ],
    properties: schema.fields.map(property),
  };
  const contract = createContract([object], options);
  const server = (input as { server?: Server }).server;
  return server?.type === 'iceberg' ? prepareContract({ ...contract, servers: [structuredClone(server)] }) : contract;
}

function typeName(type: IcebergType) {
  return typeof type === 'string' ? type.replace(/^(decimal\(\d+,)\s*/, '$1') : type.type;
}

export function checkIceberg(contract: DataContract, input: unknown, options: IcebergOptions = {}): Diagnostic[] {
  const expected = generate(contract, options);
  let actual: ReturnType<typeof readTable>;
  try {
    actual = readTable(input);
  } catch (error) {
    return [{ path: '', code: 'iceberg.invalid', message: String(error), severity: 'error' }];
  }
  const issues: Diagnostic[] = [];
  const matches = new Map<number, number>();
  const wantedKeys = new Set(expected.schema['identifier-field-ids']);
  const foundKeys = new Set(actual.schema['identifier-field-ids']);

  function add(path: string, code: string, message: string) {
    issues.push({ path, code: 'iceberg.' + code, message, severity: 'error' });
  }

  function compare(parent: number, current: number, path: string, context: string) {
    const wanted = expected.index.children.get(parent)!;
    const found = actual.index.children.get(current)!;
    const positions = new Map([...found.keys()].map((name, i) => [name, i]));
    const type = actual.index.byId.get(current)?.type;
    const collection = typeof type === 'object' && type.type !== 'struct';
    for (const [name, field] of wanted) {
      const label = context ? `${context}.${name}` : name;
      const other = found.get(name);
      if (!other) {
        add(path, 'missing', `Missing field ${label}`);
        continue;
      }
      matches.set(field.id, other.id);
      const base = collection ? `${path}/${name}` : `${path}/fields/${positions.get(name)}`;
      if ((expected.pinned.has(field.id) || options.previous !== undefined) && field.id !== other.id) {
        add(base + (collection ? '-id' : '/id'), 'id', `${label} expected ID ${field.id}, found ${other.id}`);
      }
      if (field.required !== other.required) {
        add(base + (collection ? '-required' : '/required'), 'required', `${label} expected required=${field.required}`);
      }
      if (wantedKeys.has(field.id) !== foundKeys.has(other.id)) {
        add(actual.schemaPath + '/identifier-field-ids', 'identifier', `${label} expected identifier=${wantedKeys.has(field.id)}`);
      }
      const typePath = collection ? base : base + '/type';
      if (typeName(field.type) !== typeName(other.type)) {
        add(typePath, 'type', `${label} expected ${typeName(field.type)}, found ${typeName(other.type)}`);
      } else if (typeof field.type !== 'string') {
        compare(field.id, other.id, typePath, label);
      }
    }
    for (const name of found.keys()) {
      if (!wanted.has(name)) add(`${path}/fields/${positions.get(name)}`, 'extra', `Unexpected field ${context ? context + '.' : ''}${name}`);
    }
  }

  compare(0, 0, actual.schemaPath, '');
  if (actual.name && actual.name !== physicalName(expected.object)) add('/name', 'name', `Expected table ${physicalName(expected.object)}`);
  if (actual.partitionSpec) {
    const wanted = partitionSpecFor(expected).fields;
    const found = actual.partitionSpec.fields;
    if (wanted.length !== found.length || wanted.some((field, i) =>
      field.name !== found[i].name || field.transform !== found[i].transform ||
      matches.get(field['source-id']) !== found[i]['source-id'])) {
      add(actual.partitionPath, 'partition', 'Partition field order, source, name or transform differs');
    }
  }
  return issues;
}
