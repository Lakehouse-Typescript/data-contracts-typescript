import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { fullFormats } from 'ajv-formats/dist/formats.js';
import { createContract, type SchemaProperty } from '../src/core.ts';
import {
  checkKafka, checkKafkaCompatibility, encodeKafkaMessage, fromKafka, registerKafka, toKafka,
} from '../src/kafka/index.ts';

function orders(...extra: SchemaProperty[]) {
  return createContract([{
    name: 'Order', physicalName: 'sales.orders-v1', physicalType: 'topic', description: 'Order events',
    properties: [
      { name: 'id', physicalName: 'order_id', primaryKey: true, primaryKeyPosition: 2, logicalType: 'integer' },
      { name: 'store', primaryKey: true, primaryKeyPosition: 1, logicalType: 'string' },
      ...extra,
    ],
  }]);
}

test('Kafka selects server and physical names, preserving compound key order', () => {
  const contract = orders();
  contract.servers = [
    { server: 'test', type: 'kafka', host: 'broker:9092', format: 'avro' },
    { server: 'prod', type: 'kafka', host: 'a:9092, b:9092', format: 'jsonschema' },
  ];
  assert.throws(() => toKafka(contract), /Select a Kafka server/);
  assert.throws(() => toKafka(contract, { server: 'qa' }), /Unknown Kafka server/);
  const artifact = toKafka(contract, { server: 'prod' });
  assert.deepEqual(artifact.brokers, ['a:9092', 'b:9092']);
  assert.equal(artifact.topic, 'sales.orders-v1');
  assert.equal(artifact.value.subject, 'sales.orders-v1-value');
  assert.equal(artifact.key?.subject, 'sales.orders-v1-key');
  assert.deepEqual(artifact.keyFields, ['store', 'order_id']);
  assert.deepEqual(JSON.parse(artifact.key!.schema).required, artifact.keyFields);
  assert.equal(artifact.value.schemaType, 'JSON');
  assert.equal(contract.schema![0].properties![0].name, 'id');
  assert.deepEqual(toKafka(fromKafka(artifact)), artifact);
});

test('Avro uses typed null defaults and distinguishes local from UTC timestamps', () => {
  const artifact = toKafka(orders(
    { name: 'qty', logicalType: 'integer', logicalTypeOptions: { format: 'u32' } },
    { name: 'amount', logicalType: 'number', physicalType: 'DECIMAL(12, 2)' },
    { name: 'ts', logicalType: 'timestamp', logicalTypeOptions: { timezone: false } },
    { name: 'utc', logicalType: 'timestamp', required: true },
    { name: 'date', logicalType: 'date', required: true },
    { name: 'uid', logicalType: 'string', logicalTypeOptions: { format: 'uuid' } },
    { name: 'counter', physicalType: 'BIGINT', required: true },
  ));
  assert.deepEqual(JSON.parse(artifact.value.schema).fields, [
    { name: 'order_id', type: 'int' }, { name: 'store', type: 'string' },
    { name: 'qty', type: ['null', 'long'], default: null },
    { name: 'amount', type: ['null', { type: 'bytes', logicalType: 'decimal', precision: 12, scale: 2 }], default: null },
    { name: 'ts', type: ['null', { type: 'long', logicalType: 'local-timestamp-micros' }], default: null },
    { name: 'utc', type: { type: 'long', logicalType: 'timestamp-micros' } },
    { name: 'date', type: { type: 'int', logicalType: 'date' } },
    { name: 'uid', type: ['null', { type: 'string', logicalType: 'uuid' }], default: null },
    { name: 'counter', type: 'long' },
  ]);
  assert.deepEqual(checkKafka(fromKafka(artifact), artifact), []);
});

test('JSON Schema enforces nested names, required fields, enum, scalar, map and vector constraints', () => {
  const contract = orders(
    { name: 'amount', required: true, logicalType: 'number', logicalTypeOptions: { minimum: 0, multipleOf: 0.5 } },
    { name: 'contact', logicalType: 'object', logicalTypeOptions: { required: ['email'] }, properties: [
      { name: 'email', physicalName: 'address', logicalType: 'string', logicalTypeOptions: { format: 'email' } },
    ] },
    { name: 'status', logicalType: 'string', enum: [{ value: 'new' }, { value: 'in progress' }] },
    { name: 'scores', logicalType: 'vector', logicalTypeOptions: { dimensions: 2, elementType: 'uint8' } },
    { name: 'map', logicalType: 'map', map: {
      key: { logicalType: 'string', logicalTypeOptions: { pattern: '^[a-z]+$' } },
      value: { logicalType: 'boolean', required: true },
    } },
  );
  const artifact = toKafka(contract, { format: 'json' });
  const schemaType: 'JSON' = artifact.value.schemaType;
  assert.equal(schemaType, 'JSON');
  const validate = new Ajv2020({ formats: fullFormats, strict: false }).compile(JSON.parse(artifact.value.schema));
  const base = { order_id: 2, store: 's', amount: 0.5 };
  assert.ok(validate(base));
  assert.ok(validate({ ...base, status: null, contact: { address: 'customer@example.com' }, scores: [0, 255], map: { a: true } }));
  for (const patch of [{ status: 'bad' }, { store: null }, { amount: -1 }, { amount: 1.25 },
    { scores: [1] }, { scores: [1, 256] }, { contact: {} }, { map: { '123': false } }, { other: 1 }]) {
    assert.equal(validate({ ...base, ...patch }), false, JSON.stringify(patch));
  }
  assert.deepEqual(checkKafka(fromKafka(artifact), artifact), []);
});

for (const format of ['json', 'avro'] as const) {
  test(`${format} round-trips complex fields and compares registry results`, () => {
    const contract = orders(
      { name: 'status', logicalType: 'string', enum: [{ value: 'ready' }, { value: 'done' }] },
      { name: 'level', logicalType: 'integer', enum: [{ value: 1 }, { value: 2 }] },
      { name: 'tags', logicalType: 'map', map: {
        key: { logicalType: 'string' }, value: { logicalType: 'array', items: {
          logicalType: 'object', properties: [{ name: 'flag', logicalType: 'boolean' }],
        } },
      } },
      { name: 'embedding', logicalType: 'vector', logicalTypeOptions: { dimensions: 128 } },
    );
    const artifact = toKafka(contract, { format });
    const parsed = fromKafka(JSON.stringify(artifact), { id: 'import', version: '2.1' });
    assert.equal(parsed.id, 'import');
    assert.equal(parsed.version, '2.1');
    assert.deepEqual(checkKafka(parsed, artifact), []);
    const registry = { ...artifact.value, id: 5, version: 2 };
    assert.deepEqual(checkKafka(contract, registry, { format }), []);
    assert.deepEqual(checkKafka(contract, JSON.parse(registry.schema), { format }), []);
    assert.equal(fromKafka(registry).schema![0].physicalName, artifact.topic);
    const drift = checkKafka(contract, { ...artifact, key: null, topic: 'old-topic' }, { format });
    assert.deepEqual(drift.map(d => d.path), ['/topic', '/key']);
    const changed = toKafka(orders({ name: 'extra', logicalType: 'string' }), { format });
    assert.ok(checkKafka(contract, changed, { format }).some(d => d.path.startsWith('/value/schema/')));
  });
}

test('rejects lossy schema projections and ambiguous native type unions', () => {
  assert.throws(() => toKafka(orders({ name: 'bad-name', logicalType: 'string' })), /Invalid Avro field/);
  assert.throws(() => toKafka(orders({ name: 'unknown' })), /logical type/);
  assert.throws(() => toKafka(orders({ name: 'n', logicalType: 'integer', logicalTypeOptions: { format: 'u64' } })), /u64/);
  assert.throws(() => toKafka(orders(), { topic: '..' }), /Invalid Kafka topic/);
  assert.throws(() => toKafka(orders({ name: 'items', logicalType: 'array' })), /item type/);
  assert.throws(() => fromKafka({ type: 'record', name: 'Order', fields: [{ name: 'x', type: ['string', 'int'] }] }), /concrete type/);
  assert.throws(() => fromKafka({ type: 'object', properties: { x: { $ref: '#/foo' } } }), /Unsupported JSON Schema keyword/);
  for (const format of ['avro', 'json'] as const) {
    assert.throws(() => toKafka(orders({ name: 'lookups', logicalType: 'map', map: {
      key: { logicalType: 'integer' }, value: { logicalType: 'string' },
    } }), { format }), /string keys/);
  }
});

test('registry helpers use the selected subjects and project keys from the row', async () => {
  const artifact = toKafka(orders());
  const subjects: string[] = [];
  const ids = await registerKafka({ async registerSchema(subject, request) {
    assert.deepEqual(Object.keys(request).sort(), ['schema', 'schemaType']);
    return { id: subjects.push(subject) };
  } }, artifact);
  assert.deepEqual(ids, { key: 1, value: 2 });
  assert.deepEqual(subjects, [artifact.key?.subject, artifact.value.subject]);
  const problems = await checkKafkaCompatibility({ async checkCompatibility(subject) {
    return { isCompatible: subject.endsWith('-key'), messages: ['missing field'] };
  } }, artifact);
  assert.equal(problems[0].message, 'missing field');
  assert.equal(problems[0].path, '/value');
  const serde = { async encode(_subject: string, _request: unknown, row: unknown) { return Buffer.from(JSON.stringify(row)); } };
  const row = { order_id: 1, store: 'ab' };
  const message = await encodeKafkaMessage(serde, artifact, row);
  assert.equal(message.key?.toString(), '{"store":"ab","order_id":1}');
  assert.equal(message.value?.toString(), JSON.stringify(row));
  await assert.rejects(encodeKafkaMessage(serde, artifact, { store: 'ab' }), /order_id/);
  const keyless = toKafka(createContract([{ name: 'keyless', properties: [{ name: 'id', logicalType: 'integer' }] }]));
  assert.equal((await encodeKafkaMessage(serde, keyless, { id: 1 })).key, null);
});

test('imports existing record names, namespaces, default values and field presence faithfully', () => {
  const avro = {
    subject: 'events-value', schema: JSON.stringify({
      type: 'record', name: 'Event', namespace: 'sales.v1', fields: [
        { name: 'id', type: 'long' }, { name: 'active', type: 'boolean', default: false },
        { name: 'note', type: ['string', 'null'] },
        { name: 'child', type: { type: 'record', name: 'Details', fields: [{ name: 'size', type: 'int' }] } },
      ],
    }),
  };
  const json = {
    subject: 'events-value', schemaType: 'JSON', schema: JSON.stringify({
      type: 'object', title: 'Event', required: ['id', 'note'], properties: {
        id: { type: 'integer' }, note: { type: ['null', 'string'] }, optional: { type: 'boolean' },
      },
    }),
  };
  for (const input of [avro, json]) {
    const contract = fromKafka(input);
    assert.equal(contract.schema![0].physicalName, 'events');
    assert.deepEqual(checkKafka(contract, input), []);
  }
  assert.throws(() => fromKafka({ type: 'object', properties: {}, oneOf: [{}] }), /oneOf/);
  assert.throws(() => fromKafka({ type: 'record', name: 'broken name', fields: [] }), /Avro name/);
  assert.throws(() => fromKafka({ type: 'object', properties: {}, additionalProperties: { type: 'string' } }), /Mixed JSON/);
});

test('nested required lists preserve presence separately from nullability', () => {
  const nested: SchemaProperty = {
    name: 'address', logicalType: 'object', required: true, logicalTypeOptions: { required: ['zip'] },
    properties: [{ name: 'zip', physicalName: 'postcode', logicalType: 'string' }],
  };
  const contract = orders(nested);
  const avro = JSON.parse(toKafka(contract).value.schema);
  assert.deepEqual(avro.fields.at(-1).type.fields, [{ name: 'postcode', type: ['null', 'string'] }]);
  const json = JSON.parse(toKafka(contract, { format: 'json' }).value.schema);
  assert.deepEqual(json.properties.address.required, ['postcode']);
  assert.deepEqual(json.properties.address.properties.postcode.type, ['string', 'null']);
  assert.throws(() => toKafka(orders({ ...nested, logicalTypeOptions: { required: ['unknown'] } })), /required/);
});

test('Kafka rejects keys that change value-field types and detects key projection drift', () => {
  const artifact = toKafka(orders());
  const key = JSON.parse(artifact.key!.schema);
  key.fields[1].type = 'long';
  const changed = { ...artifact, key: { ...artifact.key!, schema: JSON.stringify(key) } };
  assert.throws(() => fromKafka(changed), /key field order_id/);
  assert.deepEqual(checkKafka(orders(), { ...artifact, keyFields: ['order_id', 'store'] }).map(d => d.path),
    ['/keyFields/0', '/keyFields/1']);
});
