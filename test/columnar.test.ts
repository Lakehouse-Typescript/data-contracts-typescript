import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContract, fromIceberg, toArrow, toIceberg, toParquet, type IcebergSchema } from '../src/index.ts';

const previous: IcebergSchema = {
  type: 'struct', 'schema-id': 8, fields: [
    { name: 'event_id', id: 81, type: 'long', required: true },
    { name: 'sensors', id: 23, required: false, type: {
      type: 'map', 'key-id': 39, key: 'string', 'value-id': 37, 'value-required': true,
      value: { type: 'list', 'element-id': 15, 'element-required': false,
        element: { type: 'struct', fields: [
          { id: 4, name: 'amount', doc: 'Sensor output', type: 'decimal(15, 3)', required: true },
        ] } },
    } },
  ],
};

test('columnar schemas preserve physical identity, nested nullability and decimal scale', () => {
  const contract = fromIceberg(previous, { id: 'sensors', version: '3.0.0' });
  const fields = contract.schema![0].properties!;
  fields[0].name = 'reading';
  fields.reverse();
  fields.push({ name: 'observed', physicalName: 'observed_at', logicalType: 'timestamp' });
  const options = { previous: { schemas: [previous], 'current-schema-id': 8, 'last-column-id': 105 } };
  const arrow = toArrow(contract, options);
  const parquet = toParquet(contract, options);
  assert.deepEqual(arrow.metadata, { contract: 'sensors', version: '3.0.0' });
  assert.deepEqual(parquet.map(f => [f.id, f.name, f.required]), [
    [23, 'sensors', false], [81, 'reading', true], [106, 'observed_at', false],
  ]);
  assert.deepEqual(arrow.fields.map(f => [f.metadata['PARQUET:field_id'], f.name, f.nullable]), [
    ['23', 'sensors', true], ['81', 'reading', false], ['106', 'observed_at', true],
  ]);
  assert.equal(arrow.fields[1].type, 'int64');
  assert.deepEqual(arrow.fields[2].type, { kind: 'timestamp', unit: 'us', timezone: 'UTC' });
  assert.deepEqual(parquet[0].type, {
    type: 'map', keyId: 39, key: 'string', valueId: 37, valueRequired: true,
    value: { type: 'list', elementId: 15, elementRequired: false,
      element: { type: 'struct', fields: [{ id: 4, name: 'amount', type: 'decimal(15, 3)', required: true }] } },
  });
  const map = arrow.fields[0].type;
  assert(typeof map === 'object' && map.kind === 'map' && typeof map.child.type === 'object' && map.child.type.kind === 'struct');
  assert.equal(map.child.nullable, false);
  const [key, value] = map.child.type.fields;
  assert.deepEqual([key, value].map(f => [f.name, f.metadata['PARQUET:field_id'], f.nullable]), [
    ['key', '39', false], ['value', '37', false],
  ]);
  assert(typeof value.type === 'object' && value.type.kind === 'list');
  const element = value.type.child;
  assert.equal(element.nullable, true);
  assert.equal(element.metadata['PARQUET:field_id'], '15');
  assert(typeof element.type === 'object' && element.type.kind === 'struct');
  assert.deepEqual(element.type.fields[0], {
    name: 'amount', nullable: false, type: { kind: 'decimal', precision: 15, scale: 3, bitWidth: 128 },
    metadata: { 'PARQUET:field_id': '4', 'iceberg.type': 'decimal(15, 3)', 'iceberg.doc': 'Sensor output' },
  });
});

test('Arrow storage distinguishes time units, zones, binary shapes, UUIDs, geospatial data and variants', () => {
  const types = ['boolean', 'int', 'long', 'float', 'double', 'date', 'time', 'timestamp', 'timestamptz_ns',
    'timestamp_ns', 'string', 'binary', 'uuid', 'fixed[7]', 'unknown', 'geometry(OGC:CRS84)', 'geography', 'variant'] as const;
  const contract = fromIceberg({ type: 'struct', 'schema-id': 0, fields: types.map((type, index) => ({
    id: index + 1, name: 'f' + index, type, required: false,
  })) });
  const { fields } = toArrow(contract);
  assert.deepEqual(fields.map(f => f.metadata['iceberg.type']), types);
  assert.deepEqual(fields.slice(0, -1).map(f => f.type), [
    'bool', 'int32', 'int64', 'float32', 'float64', 'date32', { kind: 'time', unit: 'us' },
    { kind: 'timestamp', unit: 'us' }, { kind: 'timestamp', unit: 'ns', timezone: 'UTC' },
    { kind: 'timestamp', unit: 'ns' }, 'utf8', 'binary', { kind: 'fixedSizeBinary', byteWidth: 16 },
    { kind: 'fixedSizeBinary', byteWidth: 7 }, 'null', 'binary', 'binary',
  ]);
  assert.equal(fields[12].metadata['ARROW:extension:name'], 'arrow.uuid');
  const variant = fields.at(-1)!;
  assert.equal(variant.metadata['ARROW:extension:name'], 'arrow.parquet.variant');
  assert(typeof variant.type === 'object' && variant.type.kind === 'struct');
  assert.deepEqual(variant.type.fields.map(f => [f.name, f.type, f.nullable]), [
    ['metadata', 'binary', false], ['value', 'binary', false],
  ]);
  assert.deepEqual(toParquet(contract).map(f => f.type), types);
});

test('schema projections share the selected object, previous IDs and validation rules', () => {
  const contract = createContract([{ name: 'audit', properties: [{ name: 'who', logicalType: 'string' }] },
    { name: 'readings', properties: [{ name: 'event_id', logicalType: 'integer' }] }]);
  const options = { object: 'readings', previous };
  assert.equal(toArrow(contract, options).fields[0].metadata['PARQUET:field_id'], '81');
  assert.equal(toParquet(contract, options)[0].id, 81);
  const conflict = fromIceberg(previous);
  const props = conflict.schema![0].properties!;
  props.push({ ...props[0], name: 'collision' });
  for (const project of [toIceberg, toArrow, toParquet]) {
    assert.throws(() => project(conflict), /Duplicate Iceberg field ID 81/);
  }
});
