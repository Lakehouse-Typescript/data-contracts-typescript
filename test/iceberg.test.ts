import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContract, parseContract, stringifyContract } from '../src/core.ts';
import type { SchemaProperty, Server } from '../src/types.ts';
import { checkIceberg, fromIceberg, toIceberg, toIcebergTable, type IcebergSchema } from '../src/iceberg/index.ts';

function orders(...properties: SchemaProperty[]) {
  return createContract([{ name: 'Orders', physicalName: 'orders', properties }]);
}

const contract = orders(
  { name: 'customer', logicalType: 'object', required: true, properties: [
    { name: 'id', logicalType: 'integer', logicalTypeOptions: { format: 'i64' }, primaryKey: true, primaryKeyPosition: 2 },
    { name: 'country', logicalType: 'string', partitioned: true, partitionKeyPosition: 2 },
  ] },
  { name: 'orderId', physicalName: 'order_id', logicalType: 'string', primaryKey: true, primaryKeyPosition: 1 },
  { name: 'totals', logicalType: 'map', map: {
    key: { logicalType: 'string' },
    value: { logicalType: 'array', required: true, items: {
      logicalType: 'object', properties: [
        { name: 'amount', physicalType: 'decimal(12, 2)', logicalType: 'number', description: 'Line total' },
      ],
    } },
  } },
  { name: 'created', logicalType: 'timestamp', partitioned: true, partitionKeyPosition: 1,
    customProperties: [{ vendor: 'iceberg', property: 'partitionTransform', value: 'day' }] },
);

test('Iceberg assigns sibling IDs first and preserves nested map, list, struct, identifier and partition fields', () => {
  const output = toIcebergTable(contract, { schemaId: 15 });
  assert.equal(output.name, 'orders');
  assert.deepEqual(output.schema['identifier-field-ids'], [2, 5]);
  assert.deepEqual(output.schema.fields[2], {
    id: 3, name: 'totals', required: false, type: {
      type: 'map', 'key-id': 7, key: 'string', 'value-id': 8, 'value-required': true,
      value: {
        type: 'list', 'element-id': 9, 'element-required': false,
        element: { type: 'struct', fields: [
          { id: 10, name: 'amount', required: false, type: 'decimal(12, 2)', doc: 'Line total' },
        ] },
      },
    },
  });
  assert.equal(output.schema.fields[3].type, 'timestamptz');
  assert.deepEqual(output.partitionSpec, { 'spec-id': 0, fields: [
    { 'field-id': 1000, 'source-id': 4, name: 'created_day', transform: 'day' },
    { 'field-id': 1001, 'source-id': 6, name: 'country', transform: 'identity' },
  ] });
  output.partitionSpec.fields.push({ 'field-id': 1010, 'source-id': 4, name: 'created_hr', transform: 'hour' });
  output.partitionSpec['spec-id'] = 6;
  const roundtrip = parseContract(stringifyContract(fromIceberg(output)));
  assert.deepEqual(toIcebergTable(roundtrip), output);
  assert.deepEqual(checkIceberg(roundtrip, output), []);
  assert.deepEqual(checkIceberg(contract, output).map(d => d.code), ['iceberg.partition']);
});

test('Iceberg resolves the current schema and preserves physical IDs across reordering, renaming and additions', () => {
  const previous = toIceberg(contract, { schemaId: 4 });
  const metadata = {
    'current-schema-id': 4, schemas: [toIceberg(orders({ name: 'legacy', logicalType: 'date' })), previous],
    'last-column-id': 91,
  };
  const imported = fromIceberg({ metadata }, { object: 'orders', id: 'order-contract', version: '2.0.0' });
  assert.equal(imported.id, 'order-contract');
  assert.equal(imported.version, '2.0.0');
  assert.deepEqual(toIceberg(imported), previous);
  const columns = imported.schema![0].properties!;
  columns.reverse();
  columns[2].name = 'renamed';
  columns.unshift({ name: 'new', logicalType: 'boolean' });
  const evolved = toIceberg(imported, { previous: metadata, schemaId: 5 });
  assert.deepEqual(toIceberg(imported, { schemaId: 5 }), evolved);
  assert.deepEqual(evolved.fields.map(f => f.id), [92, 4, 3, 2, 1]);
  assert.equal(evolved.fields[3].name, 'renamed');
  assert.deepEqual(evolved['identifier-field-ids'], [2, 5]);
  assert.equal(evolved['schema-id'], 5);

  const reordered = orders(...contract.schema![0].properties!.toReversed(), { name: 'sale', logicalType: 'date' });
  assert.deepEqual(toIceberg(reordered, { previous: metadata }).fields.map(f => f.id), [4, 3, 2, 1, 92]);
  assert.deepEqual(checkIceberg(contract, metadata), []);
});

test('Iceberg drift compares unpinned fields by name, then enforces native IDs from imported schemas', () => {
  const original = toIceberg(contract);
  const imported = fromIceberg(original);
  const changed = structuredClone(original);
  changed.fields.reverse();
  const map = changed.fields[1].type;
  assert(typeof map === 'object' && map.type === 'map');
  map['key-id'] = 99;
  assert.deepEqual(checkIceberg(contract, changed), []);
  assert.deepEqual(checkIceberg(imported, changed).map(d => d.path), ['/fields/1/type/key-id']);
  map['value-required'] = false;
  map.key = 'long';
  changed['identifier-field-ids'] = [2];
  changed.fields[0].name = 'updated';
  assert.deepEqual(checkIceberg(contract, changed).map(d => d.code).sort(), [
    'iceberg.extra', 'iceberg.identifier', 'iceberg.missing', 'iceberg.required', 'iceberg.type',
  ]);
});

test('Iceberg primitive types, field comments and typed defaults survive native import', () => {
  const types = [
    'int', 'long', 'string', 'uuid', 'fixed[4]', 'boolean', 'float', 'double', 'decimal(8, 3)', 'date', 'time',
    'timestamp', 'timestamptz', 'timestamp_ns', 'timestamptz_ns', 'binary', 'variant', 'unknown', 'geometry', 'geography',
    'decimal(12,2)', 'geometry(OGC:CRS84)', 'geography(EPSG:4326, vincenty)',
  ] as const;
  const schema: IcebergSchema = {
    type: 'struct', 'schema-id': 9,
    fields: types.map((type, i) => ({ name: 'f' + i, id: i + 4, type, required: false })),
  };
  schema.fields[0]['initial-default'] = 0;
  schema.fields[0]['write-default'] = 1;
  schema.fields[1].doc = 'Customer reference';
  assert.deepEqual(toIceberg(fromIceberg(schema)), schema);
  assert.deepEqual(toIceberg(orders(
    { name: 'code', physicalType: 'VARCHAR(16)' },
    { name: 'price', logicalType: 'number', logicalTypeOptions: { format: 'f32' } },
    { name: 'reference', logicalType: 'string', logicalTypeOptions: { format: 'uuid' } },
    { name: 'clock', logicalType: 'timestamp', logicalTypeOptions: { timezone: false } },
  )).fields.map(f => f.type), ['string', 'float', 'uuid', 'timestamp']);
});

test('Iceberg reports drift at native REST metadata paths and reads legacy v1 metadata', () => {
  const legacy = {
    'format-version': 1, schema: { type: 'struct', fields: [{ id: 8, name: 'id', type: 'int', required: true }] },
    'partition-spec': [{ 'source-id': 8, name: 'id', transform: 'bucket[4]' }],
  };
  const imported = fromIceberg(legacy, { object: 'orders' });
  const { schema, partitionSpec } = toIcebergTable(imported);
  assert.equal(schema['schema-id'], 0);
  assert.equal(partitionSpec.fields[0]['field-id'], 1000);
  assert.deepEqual(checkIceberg(imported, legacy), []);
  schema.fields[0].type = 'long';
  partitionSpec.fields[0].transform = 'bucket[16]';
  const actual = { metadata: {
    'current-schema-id': 0, schemas: [schema], 'default-spec-id': 0, 'partition-specs': [partitionSpec],
  } };
  assert.deepEqual(checkIceberg(imported, actual).map(d => d.path), [
    '/metadata/schemas/0/fields/0/type', '/metadata/partition-specs/0',
  ]);
});

test('Iceberg uses lossless widths for unsigned values and stores vectors as lists', () => {
  const schema = toIceberg(orders(
    { name: 'u32', logicalType: 'integer', logicalTypeOptions: { format: 'u32' } },
    { name: 'u64', logicalType: 'integer', logicalTypeOptions: { format: 'u64' } },
    { name: 'vector', logicalType: 'vector', logicalTypeOptions: { dimensions: 5 } },
  ));
  assert.deepEqual(schema.fields.map(f => f.type), [
    'long', 'decimal(20, 0)', { type: 'list', element: 'float', 'element-id': 4, 'element-required': true },
  ]);
  assert.throws(() => toIceberg(orders({
    name: 'wide', logicalType: 'integer', logicalTypeOptions: { format: 'i128' },
  })), /i128/);
});

test('Iceberg keeps catalog selection explicit and carries the selected server through import', () => {
  const prod: Server = { type: 'iceberg', server: 'prod', catalog: 'lake', catalogUrl: 'https://lake.example', namespace: 'sales' };
  const input = { ...contract, servers: [prod, { ...prod, server: 'dev' }] };
  assert.throws(() => toIcebergTable(input), /Select one Iceberg server/);
  assert.throws(() => toIcebergTable(input, { server: 'absent' }), /Select one Iceberg server/);
  const table = toIcebergTable(input, { server: 'prod' });
  assert.deepEqual(table.server, prod);
  assert.deepEqual(fromIceberg(table).servers, [prod]);
});

test('Iceberg rejects invalid native fields, identifiers, partition transforms and ambiguous mappings', () => {
  const schema = toIceberg(contract);
  const invalid = structuredClone(schema);
  invalid.fields[0].required = false;
  assert.throws(() => fromIceberg(invalid), /identifier/);
  for (const id of [0, 2, 1.25, 2147483647]) {
    const changed = structuredClone(schema);
    changed.fields[0].id = id;
    assert.throws(() => fromIceberg(changed), /field ID/);
  }
  assert.throws(() => fromIceberg({ schemas: [schema], 'current-schema-id': 999 }), /Missing current/);
  assert.equal(checkIceberg(contract, invalid)[0].code, 'iceberg.invalid');
  assert.throws(() => toIceberg(orders({ name: 'key', logicalType: 'number', primaryKey: true })), /identifier/);
  assert.throws(() => toIceberg(orders({ name: 'key', logicalType: 'integer', primaryKey: true, required: false })), /identifier/);
  assert.throws(() => toIceberg(orders({ name: 'key', physicalType: 'decimal(39, 4)' })), /Invalid Iceberg type/);
  assert.throws(() => toIceberg(orders({ name: 'key' })), /compatible type/);
  assert.throws(() => toIcebergTable(orders({
    name: 'partition', logicalType: 'date', partitioned: true,
    customProperties: [{ vendor: 'iceberg', property: 'partitionTransform', value: 'hour' }],
  })), /Invalid partition transform/);
});
