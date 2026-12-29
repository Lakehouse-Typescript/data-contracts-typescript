import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  checkDbt, checkIceberg, checkKafka, createContract, fromDbt, fromIceberg, fromKafka, parseContract,
  physicalName, primaryKeys, selectObject, stringifyContract, toDbt, toIceberg, toIcebergTable, toKafka, validateRows,
} from '../src/index.ts';

test('one contract carries the same physical key and columns through every adapter', () => {
  const contract = parseContract(readFileSync(new URL('../examples/orders.odcs.yaml', import.meta.url), 'utf8'));
  const data = JSON.parse(readFileSync(new URL('../examples/orders.json', import.meta.url), 'utf8'));
  const kafka = toKafka(contract);
  const iceberg = toIcebergTable(contract);
  const dbt = toDbt(contract);
  assert.deepEqual(validateRows(contract, data, { closed: true }), []);
  assert.deepEqual(kafka.keyFields, ['order_id']);
  assert.deepEqual(iceberg.partitionSpec.fields.map(f => f.name), ['region']);
  assert.equal(iceberg.server?.catalogUrl, 'http://localhost:8181');
  assert.deepEqual(kafka.brokers, ['localhost:9092']);
  for (const imported of [fromKafka(kafka), fromDbt(dbt), fromIceberg(iceberg)]) {
    const roundTrip = parseContract(stringifyContract(imported));
    assert.deepEqual(primaryKeys(selectObject(roundTrip)).map(physicalName), ['order_id']);
    assert.deepEqual(toKafka(roundTrip).keyFields, kafka.keyFields);
    assert.deepEqual(toDbt(roundTrip).models[0].columns.map(c => c.name), Object.keys(data[0]));
    assert.deepEqual(toIceberg(roundTrip).fields.map(c => c.name), Object.keys(data[0]));
    assert.deepEqual(validateRows(roundTrip, data), []);
  }
  contract.schema![0].properties![3].logicalTypeOptions = { format: 'i64' };
  assert.ok(checkDbt(contract, dbt).some(d => d.code === 'dbt.type'));
  assert.ok(checkKafka(contract, kafka).some(d => d.code === 'kafka.drift'));
  assert.ok(checkIceberg(contract, iceberg).some(d => d.code === 'iceberg.type'));
});

test('native imports carry widths, decimals and local versus UTC timestamps across targets', () => {
  const source = createContract([{ name: 'metrics', properties: [
    { name: 'created', logicalType: 'timestamp' },
    { name: 'local', logicalType: 'timestamp', logicalTypeOptions: { timezone: false } },
    { name: 'time_of_day', logicalType: 'time' },
    { name: 'count', logicalType: 'integer', logicalTypeOptions: { format: 'i64' } },
    { name: 'key', logicalType: 'string', logicalTypeOptions: { format: 'uuid' } },
    { name: 'blob', logicalType: 'string', logicalTypeOptions: { format: 'binary' } },
    { name: 'items', logicalType: 'array', items: { logicalType: 'integer', logicalTypeOptions: { format: 'i64' } } },
    { name: 'price', logicalType: 'number', physicalType: 'decimal(14, 2)' },
    { name: 'ratio', logicalType: 'number', logicalTypeOptions: { format: 'f32' } },
  ] }]);
  const kafka = toKafka(source), dbt = toDbt(source), iceberg = toIcebergTable(source);
  for (const imported of [fromKafka(kafka), fromDbt(dbt), fromIceberg(iceberg)]) {
    assert.deepEqual(checkDbt(imported, dbt), []);
    assert.deepEqual(checkKafka(imported, kafka), []);
    assert.deepEqual(checkIceberg(imported, iceberg), []);
  }
});

test('invalid native inputs return target diagnostics for drift checks', () => {
  const contract = createContract([{ name: 'events', properties: [{ name: 'code', logicalType: 'string' }] }]);
  for (const check of [checkKafka, checkDbt, checkIceberg]) {
    assert.match(check(contract, null)[0].code, /\.invalid$/);
  }
});
