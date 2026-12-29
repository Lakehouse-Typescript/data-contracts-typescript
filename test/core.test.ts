import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import {
  assertContract, ContractError, createContract, parseContract, prepareContract, primaryKeys,
  resolveReference, selectObject, stringifyContract, validateContract, type DataContract,
} from '../src/core.ts';

const minimal: DataContract = { apiVersion: 'v3.2.0', kind: 'DataContract', id: 'orders', version: '1.0' };

test('the four fundamentals suffice, with status optional and stable diagnostics for bad inputs', () => {
  assert.deepEqual(parseContract(stringifyContract(minimal)), minimal);
  const issues = validateContract({ kind: 'Table', apiVersion: 'v5', extra: 1 });
  assert.deepEqual(issues.map(d => d.path).sort(), ['/apiVersion', '/extra', '/id', '/kind', '/version']);
  assert.throws(() => assertContract('bad'), ContractError);
  assert.throws(() => parseContract('kind: DataContract\nkind: View'), /unique/i);
  assert.throws(() => parseContract('x: 1\n---\ny: 2'), ContractError);
  assert.throws(() => parseContract('name: &self [*self]'), /Circular/);
  assert.throws(() => parseContract('name: [broken'), ContractError);
  assert.throws(() => parseContract('name: !unknown example'), /tag/i);
  assert.throws(() => parseContract('kind: DataContract\nid: x\nversion: 1\napiVersion: v3.2.0'), /string/);
  assert.equal(validateContract({ ...minimal, 'a~/': 1 })[0].path, '/a~0~1');
  assert.equal(validateContract({ ...minimal, price: { priceAmount: NaN } })[0].code, 'value');
});

test('metadata and native extensions round-trip without mutating the source', () => {
  const contract: DataContract = {
    ...minimal,
    description: { purpose: 'Keep track of retail sales', usage: 'Revenue forecast' },
    context: { verifiedStatements: [{ question: 'Currency?', answer: 'USD' }] },
    team: { members: [{ username: 'sales', dateIn: '2024-02-29' }] },
    support: [{ channel: 'orders', tool: 'slack' }],
    roles: [{ role: 'analyst', access: 'read' }],
    price: { priceAmount: 10, priceCurrency: 'USD', priceUnit: 'month' },
    authoritativeDefinitions: [{ url: 'https://example.org', type: 'businessDefinition' }],
    customProperties: [{ property: 'config', vendor: 'example', value: [false, null, { size: 42 }] }],
    tags: ['sales'], slaProperties: [{ property: 'latency', value: 5, unit: 'minutes' }],
    schema: [{ name: 'orders', properties: [{ name: 'x', physicalType: 'custom_type' }] }],
  };
  const before = structuredClone(contract);
  for (const format of ['yaml', 'json'] as const)
    assert.deepEqual(parseContract(stringifyContract(contract, format)), before);
  assert.deepEqual(contract, before);
  const invalidDate = { ...contract, team: { members: [{ username: 'x', dateIn: '2023-02-29' }] } };
  assert.ok(validateContract(invalidDate).some(d => d.code === 'format'));
});

test('server validation is conditional, including the Kafka host and Iceberg catalog URL', () => {
  const issues = validateContract({ ...minimal, servers: [
    { type: 'kafka', server: 'k' },
    { type: 'iceberg', server: 'i', catalog: 'sales', catalogUrl: 'not a URI' },
  ] });
  assert.deepEqual(issues.map(d => d.path), ['/servers/0/host', '/servers/1/catalogUrl']);
  assert.ok(validateContract({ ...minimal, servers: [{ type: 'kafka', server: 'k', host: 'a', port: 123 }] }).length);
});

test('variables resolve in values only using defaults, explicit values and fresh validated copies', () => {
  const source = readFileSync(new URL('../examples/orders.odcs.yaml', import.meta.url), 'utf8');
  const contract = parseContract(source);
  contract.description = { purpose: '${REGION} sales for ${YEAR:-2025}' };
  assert.throws(() => prepareContract(contract), /Missing variable REGION/);
  assert.throws(() => prepareContract(contract, { REGION: 'eu', CATALOG_URL: 'bad' }), /uri/);
  const copy = prepareContract(contract, { REGION: 'eu', YEAR: '', KAFKA_HOST: 'broker:9092' });
  assert.equal(copy.description?.purpose, 'eu sales for 2025');
  assert.equal(copy.servers?.[0].host, 'broker:9092');
  assert.equal(copy.servers?.[1].catalogUrl, 'http://localhost:8181');
  copy.schema![0].properties![0].name = 'changed';
  assert.equal(contract.schema![0].properties![0].name, 'orderId');
  assert.match(stringifyContract(contract), /\$\{KAFKA_HOST:-localhost:9092\}/);
});

test('selection is explicit and keys have stable ordering', () => {
  const contract = createContract([
    { name: 'Orders', physicalName: 'sales', id: 'orders_obj', properties: [
      { name: 'a', primaryKey: true, primaryKeyPosition: 2 },
      { name: 'b', primaryKey: true, primaryKeyPosition: 1 },
      { name: 'c', primaryKey: true }, { name: 'd' },
    ] }, { name: 'Other' },
  ]);
  assert.throws(() => selectObject(contract), /unique/);
  assert.throws(() => selectObject(contract, 'missing'), /Unknown/);
  for (const name of ['Orders', 'sales', 'orders_obj']) {
    assert.deepEqual(primaryKeys(selectObject(contract, name)).map(p => p.name), ['b', 'a', 'c']);
  }
  assert.equal(contract.schema![0].properties![0].name, 'a');
});

test('ID paths, nested shorthand and explicit external references resolve independently', () => {
  const remote = createContract([{ id: 'sales:customers', name: 'customers', properties: [
    { name: 'location', id: 'address', logicalType: 'object', properties: [{ name: 'city', id: 'town' }] },
  ] }]);
  const target = remote.schema![0].properties![0].properties![0];
  const ref = '/schema/sales:customers/properties/address/properties/town';
  assert.equal(resolveReference(remote, 'customers.location.city')?.property, target);
  assert.equal(resolveReference(remote, ref)?.property, target);
  assert.equal(resolveReference(remote, 'schema/customers/properties/location'), undefined);
  assert.equal(resolveReference(remote, 'schema/sales:customers')?.object, remote.schema![0]);
  const local = createContract([{ name: 'orders', properties: [
    { name: 'city', relationships: [{ to: 'remote.yaml#' + ref }] },
  ] }]);
  assert.equal(validateContract(local, { references: true })[0].code, 'reference');
  assert.deepEqual(validateContract(local, { references: true, external: { 'remote.yaml': remote } }), []);
});

test('semantic validation covers constraints beyond JSON Schema', () => {
  const issues = validateContract({ ...minimal, schema: [{
    name: 'orders', relationships: [{ from: ['orders.id'], to: ['customers.id', 'customers.region'] }],
    properties: [
      { name: 'id', physicalName: 'pk', primaryKey: true, primaryKeyPosition: 1 },
      { name: 'id2', physicalName: 'pk', primaryKey: true, primaryKeyPosition: 1 },
      { name: 'state', logicalType: 'string', enum: [{ value: 2 }, { value: 2, label: 'two' }] },
      { name: 'v', logicalType: 'vector' },
      { name: 'nested', logicalType: 'array', items: { logicalType: 'string', logicalTypeOptions: { pattern: '[' } } },
    ],
  }] });
  assert.deepEqual(new Set(issues.map(i => i.code)), new Set(['duplicate', 'arity', 'enumType', 'dimensions', 'pattern']));
  assert.throws(() => createContract([{ name: 'x', quality: [{ metric: 'rowCount' }] }]), /operator/);
  assert.throws(() => createContract([{ name: 'x', quality: [{ type: 'sql', mustBe: 1 }] }]), /query/);
  assert.throws(() => createContract([{ name: 'x', quality: [{ type: 'custom', engine: 'dbt' }] }]), /implementation/);
});
