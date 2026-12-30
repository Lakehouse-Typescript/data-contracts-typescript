import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContract, validateJsonRows, validateRows, type DataQuality } from '../src/index.ts';

test('typed, nested data maps errors to physical row paths', () => {
  const contract = createContract([{ name: 'orders', properties: [
    { name: 'tenant', primaryKey: true, logicalType: 'string' },
    { name: 'orderId', physicalName: 'id', primaryKey: true, logicalType: 'integer', logicalTypeOptions: { format: 'i64' } },
    { name: 'email', unique: true, logicalType: 'string', logicalTypeOptions: { format: 'email' } },
    { name: 'status', logicalType: 'string', enum: [{ value: 'paid' }] },
    { name: 'lines', logicalType: 'array', required: true, logicalTypeOptions: { minItems: 1, uniqueItems: true },
      items: { logicalType: 'object', required: true, properties: [
        { name: 'amount', logicalType: 'number', required: true, logicalTypeOptions: { exclusiveMinimum: 0, multipleOf: 0.01 } },
        { name: 'sku', logicalType: 'string', logicalTypeOptions: { minLength: 2, maxLength: 3, pattern: '^A' } },
      ] } },
    { name: 'flags', logicalType: 'map', map: { key: { logicalType: 'string' }, value: { logicalType: 'boolean' } } },
    { name: 'vector', logicalType: 'vector', logicalTypeOptions: { dimensions: 2, elementType: 'uint8' } },
  ] }]);
  const valid = { tenant: 'T', id: 9223372036854775807n, status: 'paid', email: 'x@example.org',
    lines: [{ amount: 0.29, sku: 'A1' }], flags: new Map([['yes', true]]), vector: [2, 3] };
  assert.deepEqual(validateRows(contract, [valid, { ...valid, tenant: 'U', email: null }], { closed: true }), []);
  const invalid = { ...valid, status: 'other', flags: { 'k/~': 1 }, extra: 3, vector: [256, 9],
    lines: [{ amount: 0, sku: 'B' }, { sku: 'B', amount: 0 }, null] };
  const errors = validateRows(contract, [valid, invalid], { closed: true });
  assert.deepEqual(new Set(errors.map(e => e.code)), new Set(['primaryKey', 'unique', 'enum', 'extra', 'uniqueItems', 'value', 'required']));
  for (const suffix of ['/lines/1/amount', '/lines/0/sku', '/lines/2', '/flags/k~1~0', '/vector', '/status', '/extra'])
    assert.ok(errors.some(e => e.path === '/rows/1' + suffix), suffix);
  assert.ok(validateRows(contract, [{ ...valid, id: 9223372036854775808n }]).length);
  assert.equal(validateRows(contract, [{ ...valid, lines: [] }])[0].code, 'items');
  assert.equal(validateRows(contract, [null])[0].code, 'required');
});

test('dates, times and timestamp limits use calendar validity and UTC offsets', () => {
  const contract = createContract([{ name: 'dates', properties: [
    { name: 'd', logicalType: 'date', logicalTypeOptions: { minimum: '2024-01-01' } },
    { name: 't', logicalType: 'time', logicalTypeOptions: { exclusiveMaximum: '12:00:00' } },
    { name: 'dt', logicalType: 'timestamp', logicalTypeOptions: { timezone: true, maximum: '2024-01-02T00:00:00Z' } },
  ] }]);
  assert.deepEqual(validateRows(contract, [{ d: '2024-02-29', t: '11:59:59', dt: '2024-01-02T01:00:00+01:00' }]), []);
  assert.equal(validateRows(contract, [{ d: '2025-02-29', t: '12:00:00', dt: '2024-01-02T00:00:00' }]).length, 3);
});

test('all library metrics handle percentages, nulls, tuple keys and multiple comparisons', () => {
  const contract = createContract([{ name: 'products', quality: [
    { metric: 'rowCount', mustBeGreaterOrEqualTo: 2, mustBeLessThan: 4 },
    { metric: 'duplicateValues', arguments: { properties: ['store', 'product'] }, mustBe: 0 },
  ], properties: [
    { name: 'store', logicalType: 'string' },
    { name: 'product', physicalName: 'sku', logicalType: 'string', quality: [
      { metric: 'duplicateValues', mustNotBe: 0 },
      { metric: 'invalidValues', arguments: { validValues: ['A1', 'B2'], pattern: '^[A-Z][0-9]$' }, mustBe: 0 },
    ] },
    { name: 'title', logicalType: 'string', quality: [
      { metric: 'nullValues', unit: 'percent', mustBeLessOrEqualTo: 50 },
      { metric: 'missingValues', arguments: { missingValues: [null, '', 'N/A'] }, mustBeBetween: [0, 2], severity: 'warning' },
    ] },
  ] }]);
  const rows = [{ store: 'west', sku: 'A1', title: null }, { store: 'east', sku: 'A1', title: 'Pen' }];
  assert.deepEqual(validateRows(contract, rows), []);
  const errors = validateRows(contract, [rows[0], rows[0], { sku: 'C3', title: 'N/A' }]);
  assert.equal(errors.length, 4);
  assert.ok(errors.some(e => e.message.includes('66.666')));
  assert.ok(errors.some(e => e.message.includes('invalidValues measured 1')));
  assert.ok(errors.some(e => e.message.includes('duplicateValues measured 1')));
  assert.ok(errors.some(e => e.severity === 'warning'));
  assert.equal(validateRows(contract, []).filter(e => e.path === '/schema/0/quality/0').length, 1);
});

test('intervals are open and comparison operators apply together', () => {
  const compare = (rule: DataQuality) => validateRows(createContract([
    { name: 'x', quality: [{ metric: 'rowCount', ...rule }] },
  ]), [{}]).length;
  assert.equal(compare({ mustBeBetween: [1, 3] }), 1);
  assert.equal(compare({ mustNotBeBetween: [0, 2] }), 1);
  assert.equal(compare({ mustNotBeBetween: [1, 3] }), 0);
  assert.equal(compare({ mustBeGreaterThan: 0, mustBeLessThan: 1 }), 1);
});

test('text stays descriptive, SQL and custom execution is explicit and observable', () => {
  const contract = createContract([{ name: 'items', quality: [
    { type: 'text', description: 'Daily deliveries' },
    { type: 'sql', query: 'SELECT count(*) FROM {object}', mustBe: 1 },
    { type: 'custom', engine: 'internal', implementation: { rule: 'new' } },
  ] }]);
  assert.deepEqual(validateRows(contract, [{}]).map(d => d.code), ['quality.skipped', 'quality.skipped']);
  assert.deepEqual(validateRows(contract, [{}], {
    evaluate: ({ rule, values }) => rule.type === 'sql' ? values.length : true,
  }), []);
  assert.equal(validateRows(contract, [{}], { evaluate: () => false }).length, 2);
  assert.equal(validateRows(contract, [{}], { evaluate: () => { throw new Error('offline'); } })[0].code, 'quality.evaluation');
});

test('SQL evaluators receive physical names and the original rule stays portable', () => {
  const query = 'SELECT COUNT(*) FROM {object} WHERE ${property} IS NULL';
  const contract = createContract([{ name: 'Orders', physicalName: 'orders_v1', properties: [
    { name: 'orderId', physicalName: 'id', logicalType: 'integer', quality: [{ type: 'sql', query, mustBe: 0 }] },
  ] }]);
  let sql;
  const result = validateRows(contract, [{ id: 1 }], { evaluate: context => {
    sql = context.query;
    return 0;
  } });
  assert.deepEqual(result, []);
  assert.equal(sql, 'SELECT COUNT(*) FROM orders_v1 WHERE id IS NULL');
  assert.equal(contract.schema![0].properties![0].quality![0].query, query);
});

test('JSON preserves nested i64 identities and the declared numeric representation', () => {
  const integer = { logicalType: 'integer' as const, logicalTypeOptions: { format: 'i64' } };
  const contract = createContract([{ name: 'events', properties: [
    { name: 'eventId', physicalName: 'id', ...integer, primaryKey: true },
    { name: 'measurement', logicalType: 'number' },
    { name: 'samples', logicalType: 'array', items: integer, logicalTypeOptions: { uniqueItems: true } },
    { name: 'labels', logicalType: 'map', map: { key: { logicalType: 'string' }, value: integer } },
    { name: 'nested', logicalType: 'object', properties: [{ name: 'ts', ...integer }] },
  ] }, { name: 'other' }]);
  const options = { object: 'events', closed: true };
  const pair = '[9007199254740992,9007199254740993]';
  const row = '{"id":9007199254740992,"samples":' + pair + ',"labels":{"a":-9223372036854775808},' +
    '"measurement":100000000000000000000,"nested":{"ts":9223372036854775807}}';
  assert.deepEqual(validateJsonRows(contract, '[' + row + ',{"id":9007199254740993}]', options), []);
  assert.deepEqual(validateJsonRows(contract, '[' + row + ',' + row + ']', options).map(d => [d.path, d.code]),
    [['/rows/1', 'primaryKey']]);
  const bad = '[{"id":9223372036854775808,"samples":[-9223372036854775809],"labels":{"a/~":9223372036854775808}}]';
  assert.deepEqual(validateJsonRows(contract, bad, options).map(d => d.path),
    ['/rows/0/id', '/rows/0/samples/0', '/rows/0/labels/a~1~0']);
  assert.throws(() => validateJsonRows(contract, '{}', options), /JSON array/);
  assert.throws(() => validateJsonRows(contract, '[', options), SyntaxError);
});

test('integer quality rules agree on bigint and number values across columnar and JSON inputs', () => {
  const contract = createContract([{ name: 'states', properties: [
    { name: 'state', logicalType: 'integer', enum: [{ value: 0 }, { value: 1 }], quality: [
      { metric: 'invalidValues', mustBe: 0 },
      { metric: 'missingValues', arguments: { missingValues: [0] }, mustBe: 1 },
    ] },
  ] }]);
  for (const rows of [[{ state: 0n }, { state: 1 }], [{ state: 0 }, { state: 1n }]])
    assert.deepEqual(validateRows(contract, rows), []);
  const invalid = validateRows(contract, [{ state: 0n }, { state: 2n }]);
  assert.deepEqual(invalid.map(d => d.code), ['enum', 'quality.failed']);
});

test('offset timestamps and times preserve microsecond and nanosecond range boundaries', () => {
  const contract = createContract([{ name: 'readings', properties: [
    { name: 'ts', logicalType: 'timestamp', logicalTypeOptions: {
      timezone: true, minimum: '2026-01-01T00:00:00.001001Z', maximum: '2026-01-01T00:00:00.001002Z',
    } },
    { name: 't', logicalType: 'time', logicalTypeOptions: {
      exclusiveMinimum: '11:30:00.000000001', exclusiveMaximum: '11:30:00.000000003',
    } },
  ] }]);
  assert.deepEqual(validateRows(contract, [
    { ts: '2026-01-01T01:00:00.001001000+01:00', t: '11:30:00.000000002' },
    { ts: '2025-12-31T19:00:00.001002-05:00', t: '11:30:00.0000000020' },
  ]), []);
  const invalid = validateRows(contract, [
    { ts: '2026-01-01T00:00:00.001002001Z', t: '11:30:00.0000000010' },
    { ts: '2026-01-01T00:00:00.001000999Z', t: '11:30:00.000000003' },
  ]);
  assert.deepEqual(invalid.map(d => d.path), ['/rows/0/ts', '/rows/1/ts', '/rows/0/t', '/rows/1/t']);
});
