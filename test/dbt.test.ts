import assert from 'node:assert/strict';
import test from 'node:test';
import { stringify } from 'yaml';
import { checkDbt, fromDbt, toDbt } from '../src/dbt/index.ts';
import type { DataContract } from '../src/types.ts';

const orders: DataContract = {
  apiVersion: 'v3.2.0', kind: 'DataContract', version: '1.0.0', id: 'shop', status: 'active',
  schema: [
    { name: 'customers', id: 'customers_table', properties: [
      { name: 'id', id: 'pk', logicalType: 'integer', primaryKey: true },
    ] },
    { name: 'Orders', physicalName: 'orders', description: 'Order lines', tags: ['sales'], properties: [
      { name: 'line', logicalType: 'integer', primaryKey: true, primaryKeyPosition: 2 },
      { name: 'Order ID', physicalName: 'order_id', primaryKey: true, primaryKeyPosition: 1, physicalType: 'bigint' },
      { name: 'customer', logicalType: 'integer', relationships: [{ to: 'schema/customers_table/properties/pk' }] },
      { name: 'status', required: true, logicalType: 'string', enum: [{ value: 'open' }, { value: 'paid' }] },
      { name: 'cost', logicalType: 'number', physicalType: 'DECIMAL(12, 2)' },
      { name: 'email', logicalType: 'string', unique: true, classification: 'personal' },
      { name: 'priority', logicalType: 'integer', quality: [{ metric: 'invalidValues', mustBe: 0, arguments: { validValues: [1, 2] } }] },
    ] },
  ],
};

test('dbt model contracts enforce physical columns, ordered keys, enum values and relationships', () => {
  const doc = toDbt(orders);
  assert.equal(doc.version, 2);
  const model = doc.models[1];
  assert.equal(model.name, 'orders');
  assert.equal(model.config.contract.enforced, true);
  assert.deepEqual(model.config.tags, ['sales']);
  assert.equal(model.columns[4].data_type, 'DECIMAL(12, 2)');
  assert.deepEqual(model.constraints, [{ type: 'primary_key', columns: ['order_id', 'line'] }]);
  assert.deepEqual(model.columns[0].data_tests, ['not_null']);
  assert.deepEqual(model.columns[2].data_tests, [{ relationships: { arguments: { to: "ref('customers')", field: 'id' } } }]);
  assert.deepEqual(model.columns[6].data_tests, [{ accepted_values: { arguments: { values: [1, 2], quote: false } } }]);
  assert.equal(toDbt(orders, { object: 'orders' }).models.length, 1);
  assert.deepEqual(checkDbt(orders, stringify(doc)), []);
  const imported = fromDbt(stringify(doc), { id: 'sales' });
  assert.equal(imported.id, 'sales');
  const properties = imported.schema![1].properties!;
  assert.equal(properties[1].name, 'Order ID');
  assert.equal(properties[1].primaryKeyPosition, 1);
  assert.equal(properties[2].relationships![0].to, 'customers.id');
  assert.deepEqual(properties[3].enum, [{ value: 'open' }, { value: 'paid' }]);
  assert.equal(properties[5].classification, 'personal');
  assert.deepEqual(checkDbt(orders, toDbt(imported)), []);
});

test('dbt drift reports enforcement, data types, missing checks, ordered keys and column drift', () => {
  const doc = toDbt(orders);
  const model = doc.models[1];
  model.config.contract.enforced = false;
  model.columns[4].data_type = 'decimal(12,3)';
  model.columns[3].data_tests = ['not_null'];
  model.constraints![0].columns!.reverse();
  model.columns.pop();
  model.columns.push({ name: 'extra', data_type: 'int' });
  const result = checkDbt(orders, doc);
  assert.deepEqual(result.map(item => item.code), [
    'dbt.enforcement', 'dbt.constraint', 'dbt.test', 'dbt.type', 'dbt.missingColumn', 'dbt.extraColumn',
  ]);
  assert.equal(result[3].path, '/models/1/columns/4/data_type');
  assert.equal(checkDbt(orders, { models: [] })[0].code, 'dbt.missingModel');
  assert.equal(checkDbt(orders, 'invalid input')[0].code, 'dbt.invalid');
});

test('dbt handles reordered columns, aliases, legacy tests, and conditional tests', () => {
  const doc = toDbt(orders);
  const model = doc.models[1];
  model.columns[0].data_type = 'int';
  model.columns[4].data_type = 'numeric(12,2)';
  model.columns.reverse();
  const field = model.columns.find(c => c.name === 'status')!;
  delete field.data_tests;
  Object.assign(field, { tests: ['not_null', { accepted_values: { values: ['paid', 'open'] } }] });
  assert.deepEqual(checkDbt(orders, doc), []);
  Object.assign(field, { tests: [{ not_null: { config: { where: 'line > 5' } } }] });
  assert.equal(checkDbt(orders, doc).filter(error => error.code === 'dbt.test').length, 2);
});

test('dbt handles nested structures, decimal precision, arrays, maps and vectors', () => {
  const contract: DataContract = { ...orders, schema: [{ name: 'records', properties: [
    { name: 'items', logicalType: 'array', items: { logicalType: 'object', properties: [
      { name: 'sku', logicalType: 'string' }, { name: 'price', physicalType: 'decimal(18,2)' },
    ] } },
    { name: 'attrs', logicalType: 'map', map: { key: { logicalType: 'string' }, value: { logicalType: 'integer' } } },
    { name: 'embedding', logicalType: 'vector', logicalTypeOptions: { dimensions: 4 } },
    { name: 'created', logicalType: 'timestamp' },
  ] }] };
  const doc = toDbt(contract);
  assert.deepEqual(doc.models[0].columns.map(c => c.data_type), [
    'struct("sku" varchar, "price" decimal(18,2))[]', 'map(varchar, integer)', 'float[4]', 'timestamptz',
  ]);
  const imported = fromDbt(doc);
  const fields = imported.schema![0].properties!;
  assert.equal(fields[0].items!.properties![1].physicalType, 'decimal(18,2)');
  assert.equal(fields[1].map!.value.logicalType, 'integer');
  assert.equal(fields[2].logicalTypeOptions!.dimensions, 4);
  assert.equal(fields[3].logicalTypeOptions!.timezone, true);
  assert.deepEqual(checkDbt(contract, toDbt(imported)), []);
});

test('dbt imports a manifest with attached tests and typed columns', () => {
  const manifest = { nodes: {
    'model.demo.orders': { resource_type: 'model', name: 'orders', config: { contract: { enforced: true } },
      columns: { a: { name: 'a', data_type: 'varchar' }, b: { name: 'b', data_type: 'vendor_code' } } },
    'test.demo.unique': { resource_type: 'test', attached_node: 'model.demo.orders', column_name: 'a',
      test_metadata: { name: 'unique', kwargs: {} } },
  } };
  const fields = fromDbt(manifest).schema![0].properties!;
  assert.equal(fields[0].unique, true);
  assert.equal(fields[1].logicalType, undefined);
  assert.equal(fields[1].physicalType, 'vendor_code');
});

test('dbt rejects ambiguous metadata and executable fragments while generating', () => {
  assert.throws(() => fromDbt({ models: [{ name: 'one', columns: [{ name: 'A' }, { name: 'a' }] }] }), /Duplicate/);
  const contract = structuredClone(orders);
  const field = contract.schema![0].properties![0];
  field.physicalType = 'integer, extra text';
  assert.throws(() => toDbt(contract), /SQL type/);
  field.physicalType = 'integer';
  field.description = '{{ unsafe }}';
  assert.throws(() => toDbt(contract), /Jinja/);
  delete field.description;
  delete field.physicalType;
  delete field.logicalType;
  assert.throws(() => toDbt(contract), /data type/);
});

test('dbt preserves the matching column order of a composite foreign key', () => {
  const contract: DataContract = { ...orders, schema: [
    { name: 'accounts', properties: [
      { name: 'id', logicalType: 'integer', primaryKey: true },
      { name: 'region', logicalType: 'string', primaryKey: true },
    ] },
    { name: 'sales', properties: [
      { name: 'id', logicalType: 'integer' }, { name: 'zone', logicalType: 'string' },
    ], relationships: [{ from: ['sales.id', 'sales.zone'], to: ['accounts.id', 'accounts.region'] }] },
  ] };
  const doc = toDbt(contract);
  assert.deepEqual(doc.models[1].constraints, [{
    type: 'foreign_key', columns: ['id', 'zone'], to: "ref('accounts')", to_columns: ['id', 'region'],
  }]);
  assert.deepEqual(checkDbt(contract, toDbt(fromDbt(doc))), []);
  doc.models[1].constraints![0].to_columns!.reverse();
  assert.equal(checkDbt(contract, doc)[0].code, 'dbt.constraint');
});

test('dbt manifest drift locates the actual model node and column', () => {
  const contract: DataContract = { ...orders, schema: [{ name: 'sales', properties: [{ name: 'qty', logicalType: 'integer' }] }] };
  const manifest = { nodes: {
    'model.demo.sales': { resource_type: 'model', name: 'sales', contract: { enforced: true },
      columns: { qty: { name: 'qty', data_type: 'double' } } },
  } };
  assert.equal(checkDbt(contract, manifest)[0].path, '/nodes/model.demo.sales/columns/qty/data_type');
});

test('dbt emits literal metadata and accepted values for downstream macro rendering', () => {
  const contract = structuredClone(orders);
  const field = contract.schema![1].properties![3];
  for (const value of ["O'Reilly", 'open\\', 'env_var("EXAMPLE")', '{{ status }}']) {
    field.enum = [{ value }];
    assert.throws(() => toDbt(contract), /literal dbt/);
  }
  field.enum = [{ value: 'paid' }];
  field.classification = '{% set tag = 1 %}';
  assert.throws(() => toDbt(contract), /Jinja/);
});
