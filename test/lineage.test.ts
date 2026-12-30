import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createContract, toOpenLineage, validateRows } from '../src/index.ts';

const namespace = 'dock-plans';
const version = '9007199254740993';

test('one validation pass supplies physical names, exact version and quality outcomes', () => {
  const data = createContract([{
    name: 'daily', physicalName: 'city.moves',
    quality: [
      { id: 'arrival-count', metric: 'rowCount', mustBe: 2 },
      { type: 'text', description: 'The service publishes a daily partition.' },
      { type: 'sql', query: 'SELECT count(*) FROM {object}', mustBe: 2 },
      { type: 'custom', engine: 'monitor', implementation: 'run' },
    ],
    properties: [
      { name: 'moveId', physicalName: 'move_id', physicalType: 'BIGINT', logicalType: 'integer',
        logicalTypeOptions: { format: 'i64' }, primaryKey: true, quality: [{ metric: 'duplicateValues', mustBe: 0 }] },
      { name: 'label', logicalType: 'string', quality: [
        { name: 'present', metric: 'nullValues', unit: 'percent', mustBeLessThan: 50, severity: 'warning' },
      ] },
    ],
  }]);
  const rows = [{ move_id: 9007199254740992n, label: '' }, { move_id: 9007199254740993n, label: null }];
  let calls = 0;
  const { input, diagnostics } = toOpenLineage(data, rows, {
    namespace, version, evaluate: ({ query }) => {
      calls++;
      if (query) {
        assert.equal(query, 'SELECT count(*) FROM city.moves');
        return 2;
      }
      return undefined;
    },
  });
  assert.equal(calls, 2);
  assert.deepEqual(diagnostics, validateRows(data, rows, { evaluate: ({ query }) => query ? 2 : undefined }));
  assert.equal(input.namespace, namespace);
  assert.equal(input.version, version);
  assert.equal(input.name, 'city.moves');
  assert.equal(input.rowCount, 2);
  assert.deepEqual(input.fields, [{ name: 'move_id', type: 'BIGINT' }, { name: 'label' }]);
  const checks = input.quality.assertions;
  assert.deepEqual(checks.map(c => [c.assertion, c.column, c.status, c.actual]), [
    ['schema', undefined, 'pass', '0'],
    ['duplicateValues', 'move_id', 'pass', '0'],
    ['nullValues', 'label', 'fail', '50%'],
    ['rowCount', undefined, 'pass', '2'],
    ['sql', undefined, 'pass', '2'],
    ['custom', undefined, 'skip', undefined],
  ]);
  assert.equal(checks[2].severity, 'warn');
  assert.equal(checks[2].name, 'present');
  assert.equal(checks[3].name, 'arrival-count');
  assert.equal(checks[2].expected, 'mustBeLessThan 50');
  for (const check of checks) {
    assert.equal(check.success, check.status === 'pass');
  }
  assert.doesNotMatch(JSON.stringify(input), /SELECT|monitor/);
});

test('structural errors and nested rule results stay separate and refer to a physical root column', () => {
  const data = createContract([{ name: 'other' }, { name: 'readings', properties: [
    { name: 'items', physicalName: 'line/items', logicalType: 'array', required: true,
      items: { logicalType: 'string', quality: [{ metric: 'nullValues', mustBe: 0 }] } },
  ] }]);
  const { input, diagnostics } = toOpenLineage(data, [{}, { 'line/items': ['in', null] }], { object: 'readings', namespace });
  assert.deepEqual(diagnostics.map(d => d.code), ['required', 'quality.failed']);
  assert.equal(Object.hasOwn(input, 'version'), false);
  const [structure, item] = input.quality.assertions;
  assert.equal(structure.status, 'fail');
  assert.equal(structure.actual, '1');
  assert.equal(item.column, 'line/items');
  assert.equal(item.name, '/schema/1/properties/0/items/quality/0');
  assert.equal(item.actual, '1');
  assert.throws(() => toOpenLineage(data, [], { namespace }), /unique schema object/);
});

test('empty input keeps a zero result and evaluation errors stay in local diagnostics', () => {
  const data = createContract([{ name: 'logs', quality: [
    { metric: 'rowCount', mustBeGreaterThan: 0 },
    { type: 'sql', query: 'SELECT 1', mustBe: 1 },
  ] }]);
  const { diagnostics, input } = toOpenLineage(data, [], { namespace, evaluate: () => { throw Error('private detail'); } });
  assert.match(diagnostics[1].message, /private detail/);
  assert.doesNotMatch(JSON.stringify(input), /private detail|SELECT/);
  assert.deepEqual(input.quality.assertions.map(a => [a.status, a.actual]), [['pass', '0'], ['fail', '0'], ['error', undefined]]);
  assert.throws(() => toOpenLineage(data, [], { namespace: ' ' }), /namespace/);
  assert.throws(() => toOpenLineage(data, [], { namespace, version: '' }), /version/);
});

test('the dataset and rule identity stay stable while an evaluator runs', () => {
  const contract = createContract([{
    name: 'Trips', physicalName: 'city.moves',
    properties: [{ name: 'station', physicalName: 'station_id', logicalType: 'string' }],
    quality: [{ type: 'custom', engine: 'monitor', implementation: { check: true },
      severity: 'warning', metric: 'rowCount', mustBe: 1 }],
  }]);
  const rows = [{ station_id: 'Mühle' }];
  const baseline = validateRows(contract, rows, { evaluate: () => false });
  assert.equal(baseline[0].message, 'rowCount measured false, expected mustBe 1');
  const { diagnostics, input } = toOpenLineage(contract, rows, { namespace, evaluate(context) {
    context.object.physicalName = 'changed';
    context.object.properties![0].physicalName = 'altered';
    context.rule.name = 'new name';
    return false;
  } });
  assert.deepEqual(diagnostics, baseline);
  assert.equal(input.name, 'city.moves');
  assert.equal(input.fields[0].name, 'station_id');
  assert.equal(input.quality.assertions[1].name, '/schema/0/quality/0');
  assert.equal(input.quality.assertions[1].expected, 'true');
});

test('OpenLineage validates names before calling evaluators', () => {
  let calls = 0;
  for (const [table, column] of [['', 'label'], ['city.moves', ' ']]) {
    const contract = createContract([{ name: 'trips', physicalName: table,
      quality: [{ type: 'sql', query: 'SELECT 1', mustBe: 1 }],
      properties: [{ name: 'label', physicalName: column, logicalType: 'string' }],
    }]);
    assert.throws(() => toOpenLineage(contract, [], { namespace, evaluate() { calls++; return 1; } }), /name/);
  }
  assert.equal(calls, 0);
});

test('case names stay unique across nested fields, display names and the schema assertion', () => {
  const contract = createContract([{ name: 'moves', quality: [
    { name: 'odcs.schema', metric: 'rowCount', mustBe: 1 },
    { id: 'count', metric: 'rowCount', mustBe: 1 },
    { name: 'count', metric: 'rowCount', mustBe: 2 },
    { name: '/schema/0/quality/0', metric: 'rowCount', mustBe: 3 },
  ], properties: [{
    name: 'dock', physicalName: 'network~/id', logicalType: 'object',
    properties: ['origin', 'destination'].map(name => ({
      name, logicalType: 'string', quality: [{ id: 'present', metric: 'nullValues', mustBe: 0 }],
    })),
  }] }]);
  const { input } = toOpenLineage(contract, [{ 'network~/id': { origin: 'east', destination: null } }], { namespace });
  const checks = input.quality.assertions;
  assert.equal(new Set(checks.map(c => JSON.stringify([c.column, c.name]))).size, 7);
  assert.deepEqual(checks.slice(1, 3).map(c => [c.name, c.success, c.params?.odcsRuleId]), [
    ['/schema/0/properties/0/properties/0/quality/0', true, 'present'],
    ['/schema/0/properties/0/properties/1/quality/0', false, 'present'],
  ]);
  assert.equal(checks[0].name, 'odcs.schema');
  assert.equal(checks[3].name, '/schema/0/quality/0#1');
  assert.equal(checks[4].name, 'count');
  assert.equal(checks[5].name, '/schema/0/quality/2');
});

test('evaluators share one isolated schema and keep boolean and numeric measurements distinct', () => {
  const contract = createContract([{ name: 'inventory', properties: [{
    name: 'units', logicalType: 'integer', quality: [
      { type: 'sql', query: 'SELECT 0', unit: 'percent', mustBe: false },
      { type: 'sql', query: 'SELECT 1', unit: 'percent', mustBe: 1 },
    ],
  }] }]);
  const owners = new Set<object>();
  const references: boolean[] = [];
  const { input } = toOpenLineage(contract, [{ units: 1 }], { namespace, evaluate({ object, field, rule }) {
    owners.add(object);
    references.push(object.properties?.[0] === field && !!field?.quality?.includes(rule));
    return rule.query === 'SELECT 0' ? false : 1;
  } });
  assert.equal(owners.size, 1);
  assert.deepEqual(references, [true, true]);
  assert.deepEqual(input.quality.assertions.map(item => item.actual), ['0', 'false', '1%']);
});

test('supplied verifications share the physical dataset and retain text evidence independently of ODCS', () => {
  const contract = createContract([{
    name: 'moves', physicalName: 'daily.moves',
    properties: [{ name: 'moveId', physicalName: 'move.id', logicalType: 'string' }],
    quality: [{ metric: 'rowCount', id: 'volume', mustBe: 1 }],
  }]);
  const check = {
    assertion: 'unique', name: 'keys', column: 'move.id', severity: 'warn',
    success: false, status: 'fail', actual: '9007199254740993', expected: '9007199254740992',
    description: 'Duplicate identifier',
  } as const;
  const supplied = [check, {
    assertion: 'sample', name: 'keys', status: 'skip', severity: 'error', success: false,
  }] as const;
  const { input, diagnostics } = toOpenLineage(contract, [{ 'move.id': 'east' }], {
    namespace, version, assertions: supplied,
  });
  assert.deepEqual(diagnostics, []);
  assert.equal(input.name, 'daily.moves');
  assert.equal(input.version, version);
  assert.deepEqual(input.quality.assertions.map(c => c.name), ['odcs.schema', 'volume', 'keys', 'keys']);
  assert.deepEqual(input.quality.assertions.slice(2), supplied);
  assert.notEqual(input.quality.assertions[2], check);
  input.quality.assertions[2].actual = 'changed';
  assert.equal(check.actual, '9007199254740993');
});

test('ambiguous or invalid evidence never escapes under the wrong column or test case', () => {
  const contract = createContract([{
    name: 'moves', properties: [{ name: 'moveId', physicalName: 'move.id', logicalType: 'string' }],
    quality: [{ metric: 'rowCount', id: 'volume', mustBe: 1 }],
  }]);
  const check = { assertion: 'size', name: 'rows', success: true, status: 'pass', severity: 'error' } as const;
  const run = (assertions: (typeof check)[]) => toOpenLineage(contract, [], { namespace, assertions });
  assert.throws(() => run([check, check]), /Duplicate quality case/);
  for (const name of ['odcs.schema', 'volume']) {
    assert.throws(() => toOpenLineage(contract, [], { namespace, assertions: [{ ...check, name }] }), /Duplicate quality case/);
  }
  for (const invalid of [
    { column: 'moveId' }, { success: false }, { name: '' }, { severity: 'medium' },
    { actual: 9007199254740992 }, { description: {} }, { status: 'unknown' },
  ]) {
    assert.throws(() => run([{ ...check, ...invalid } as typeof check]), TypeError);
  }
});
