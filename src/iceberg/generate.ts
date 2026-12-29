import { physicalName, prepareContract, selectObject } from '../core.ts';
import type { DataContract, SchemaItemProperty, SchemaProperty, Server } from '../types.ts';
import { option, toPrimitive } from './mapping.ts';
import {
  indexSchema, maxUserFieldId, readTable, validId, validateSpec,
  type IcebergField, type IcebergPartitionField, type IcebergPartitionSpec, type IcebergSchema, type IcebergType,
} from './native.ts';

export interface IcebergOptions {
  object?: string;
  schemaId?: number;
  /** Current schema or table metadata. Metadata carries the high water mark for retired IDs. */
  previous?: unknown;
}

export interface IcebergTable {
  name: string;
  schema: IcebergSchema;
  partitionSpec: IcebergPartitionSpec;
  server?: Server;
}

function fieldId(property: SchemaItemProperty) {
  const id = option(property, 'fieldId');
  if (id !== undefined && !validId(id, 1, maxUserFieldId)) throw new Error(`Invalid Iceberg field ID ${id}`);
  return id;
}

export function generate(contract: DataContract, options: IcebergOptions) {
  const prepared = prepareContract(contract);
  const object = selectObject(prepared, options.object);
  const base = options.previous === undefined ? undefined : readTable(options.previous);
  const schemaId = options.schemaId ?? option(object, 'schemaId') ?? 0;
  if (!validId(schemaId)) throw new Error('Invalid Iceberg schema-id');

  const pinned = new Set<number>();
  const properties = new Map<number, SchemaItemProperty>();
  const keys: { id: number; position: number }[] = [];
  const highWaterMark = option(object, 'lastColumnId') ?? 0;
  if (!validId(highWaterMark, 0, maxUserFieldId)) throw new Error('Invalid Iceberg lastColumnId');
  let next = Math.max(base?.index.lastId ?? 0, highWaterMark);

  function reserve(property: SchemaItemProperty) {
    const id = fieldId(property);
    if (id !== undefined) {
      if (pinned.has(id)) throw new Error(`Duplicate Iceberg field ID ${id}`);
      pinned.add(id);
      next = Math.max(next, id);
    }
    property.properties?.forEach(reserve);
    if (property.items) reserve(property.items);
    if (property.map) {
      reserve(property.map.key);
      reserve(property.map.value);
    }
  }
  object.properties?.forEach(reserve);

  function assign(property: SchemaItemProperty, parent: number, name: string) {
    let id = fieldId(property);
    const previous = base?.index.children.get(parent)?.get(name);
    if (id === undefined && previous && !pinned.has(previous.id)) id = previous.id;
    if (id === undefined) id = ++next;
    properties.set(id, property);
    if (property.primaryKey) {
      keys.push({ id, position: position(property.primaryKeyPosition) });
    }
    return id;
  }

  function nested(property: SchemaItemProperty, id: number): IcebergType {
    const logical = property.logicalType ?? (property.properties ? 'object' : property.items ? 'array' : property.map ? 'map' : undefined);
    switch (logical) {
      case 'object': return { type: 'struct', fields: fields(property.properties ?? [], id) };
      case 'array': case 'vector': {
        let item = property.items;
        if (property.logicalType === 'vector') {
          const element = property.logicalTypeOptions?.elementType;
          item = element === 'int8' || element === 'uint8' || element === 'binary'
            ? { logicalType: 'integer', required: true }
            : { logicalType: 'number', logicalTypeOptions: { format: element === 'float64' ? 'f64' : 'f32' }, required: true };
        }
        if (!item) throw new Error(`Iceberg list ${property.name} requires items`);
        const elementId = assign(item, id, 'element');
        return { type: 'list', 'element-id': elementId, 'element-required': item.required ?? false, element: nested(item, elementId) };
      }
      case 'map': {
        if (!property.map) throw new Error(`Iceberg map ${property.name} requires key and value types`);
        const { key, value } = property.map;
        if (key.required === false) throw new Error('Iceberg map keys must be required');
        const keyId = assign(key, id, 'key');
        const valueId = assign(value, id, 'value');
        return {
          type: 'map', 'key-id': keyId, key: nested(key, keyId),
          'value-id': valueId, 'value-required': value.required ?? false, value: nested(value, valueId),
        };
      }
      default: return toPrimitive(property);
    }
  }

  function fields(list: SchemaProperty[], parent: number): IcebergField[] {
    // Assign siblings first, matching Iceberg's Java AssignFreshIds visitor.
    const ids = list.map(property => assign(property, parent, physicalName(property)));
    return list.map((property, i) => {
      const id = ids[i];
      const field: IcebergField = {
        id, name: physicalName(property), type: nested(property, id),
        required: property.required ?? property.primaryKey ?? false,
      };
      if (property.description != null) field.doc = property.description;
      for (const key of ['initial-default', 'write-default'] as const) {
        const value = option(property, key);
        if (value !== undefined) field[key] = structuredClone(value);
      }
      return field;
    });
  }

  const schema: IcebergSchema = { type: 'struct', 'schema-id': schemaId, fields: fields(object.properties ?? [], 0) };
  if (keys.length) schema['identifier-field-ids'] = keys.sort((a, b) => a.position - b.position).map(k => k.id);
  const index = indexSchema(schema);
  return { prepared, object, schema, index, properties, pinned };
}

function position(value?: number) {
  return value && value > 0 ? value : Number.MAX_SAFE_INTEGER;
}

export function partitionSpecFor({ properties, index, object }: ReturnType<typeof generate>): IcebergPartitionSpec {
  const partition: { position: number; field: IcebergPartitionField }[] = [];
  const specId = option(object, 'specId') ?? 0;
  if (!validId(specId)) throw new Error('Invalid Iceberg spec-id');
  for (const [id, property] of properties) {
    if (!property.partitioned) continue;
    const saved = option(property, 'partitionFields');
    const entries = saved === undefined ? [{}] : saved;
    if (!Array.isArray(entries) || !entries.length) throw new Error('Expected partitionFields array');
    for (const [i, item] of entries.entries()) {
      const name = index.byId.get(id)!.name;
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('Expected an Iceberg partition field');
      const transform = (i === 0 ? option(property, 'partitionTransform') : undefined) ?? item.transform ?? 'identity';
      if (typeof transform !== 'string') throw new Error('Expected an Iceberg partition transform string');
      partition.push({
        position: position(i === 0 ? property.partitionKeyPosition : item.position),
        field: {
          'source-id': id, 'field-id': item.fieldId, transform,
          name: item.name ?? (transform === 'identity' ? name : `${name}_${transform.split('[')[0]}`),
        },
      });
    }
  }
  const fields = partition.sort((a, b) => a.position - b.position).map(p => p.field);
  const reserved = new Set(fields.map(f => f['field-id']));
  let next = 1000;
  for (const field of fields) {
    if (field['field-id'] === undefined) {
      while (reserved.has(next)) next++;
      field['field-id'] = next++;
    }
  }
  const spec = { 'spec-id': specId, fields };
  validateSpec(spec, index);
  return spec;
}

export function toIceberg(contract: DataContract, options: IcebergOptions = {}): IcebergSchema {
  return generate(contract, options).schema;
}

export function toIcebergTable(contract: DataContract, options: IcebergOptions & { server?: string } = {}): IcebergTable {
  const result = generate(contract, options);
  const servers = result.prepared.servers?.filter(s => s.type === 'iceberg' && (!options.server || s.server === options.server)) ?? [];
  if (servers.length > 1 || (options.server && !servers.length)) throw new Error('Select one Iceberg server by name');
  return {
    name: physicalName(result.object), schema: result.schema, partitionSpec: partitionSpecFor(result),
    ...(servers.length ? { server: servers[0] } : {}),
  };
}
